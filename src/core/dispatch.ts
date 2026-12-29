import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";

import { untilAborted } from "./deadline";
import { buildArgTokens, buildCommandArgv } from "./args";
import {
  ObsidianCommandDispatchError,
  ObsidianCommandError,
  ObsidianCommandTimeoutError,
  commandErrorMessage,
  isRecord,
  type ObsidianCommandDispatchFailureReason,
} from "./errors";
import { excerpt, runEvalJson } from "../dev/eval-json";
import type { CommandTransport, ExecOptions, ExecResult, ObsidianArg } from "./types";

/**
 * Recoverable command dispatch for `exec()` (#25).
 *
 * Every Obsidian CLI command travels client process -> unix socket -> app main
 * process -> `webContents.executeJavaScript("window.handleCli(argv)")` in the
 * renderer -> the resolved string crosses back over the same bridge -> socket
 * write. The bridge loses and delays messages in both directions under load
 * (observed live: a `plugin:reload` completed in-app in 11ms and its reply
 * never arrived; an eval request was delayed 13.7s while neighbors were
 * instant), and Obsidian's CLI server has no timeout or retry around it - a
 * lost reply hangs the client until our transport kills it.
 *
 * The protocol here keeps the happy path at a single CLI roundtrip while
 * making a lost reply recoverable and a lost request safely resendable:
 *
 * - A one-time shim wraps `window.handleCli` in the renderer. It passes every
 *   normal command through untouched and intercepts one synthetic verb,
 *   `__obsidian-e2e:dispatch payload=<json>`, whose payload carries the real
 *   command argv, a per-call nonce, and the shim generation (`installId`) the
 *   client verified.
 * - The shim records `{state:'pending'}` under the nonce before dispatching,
 *   stores the final reply on settle, and dedups: a second arrival of the same
 *   nonce joins the original run instead of re-dispatching. Payloads pinned to
 *   another generation are refused (`state:'stale'`) without dispatching.
 * - The client sends one dispatch attempt, whose reply arrives when the command
 *   settles. While it waits, it polls the registry with idempotent reads, so a
 *   lost reply is noticed. A read that cannot connect means that Obsidian is
 *   gone, which ends the wait. It resends the same nonce only when the registry
 *   proves the command never dispatched in the pinned generation.
 *
 * Together nonce dedup + generation pinning give at-most-once execution
 * unconditionally, and exactly-once whenever the renderer context survives -
 * the only case in which the command could have run at all.
 */
export const DISPATCH_COMMAND = "__obsidian-e2e:dispatch";

/** Reads a dispatch's state. Answered by the shim, never by Obsidian's dispatcher. */
const POLL_COMMAND = "__obsidian-e2e:poll";
const NONCE_PREFIX = "nonce=";

const DISPATCH_REGISTRY = "__obsidianE2EDispatch";
const DISPATCH_POLL_INTERVAL_MS = 100;
const DISPATCH_POLL_MAX_INTERVAL_MS = 1_000;
const DISPATCH_UNSUPPORTED_REPROBE_MS = 60_000;
const PAYLOAD_PREFIX = "payload=";

/**
 * CLI verbs whose success destroys or replaces the renderer context (the only
 * handlers that call `window.location.reload()` / `app.relaunch()`). Their
 * replies race their own effect by design, and the dispatch registry dies with
 * the context, so they always use the direct single-shot path.
 */
const NON_RECOVERABLE_COMMANDS = new Set(["dev:mobile", "plugins:restrict", "reload", "restart"]);

/**
 * The generic `command` verb reaches any palette command by id, including the
 * built-ins that destroy the renderer context. Plugin commands with reload
 * side effects cannot be enumerated here - route those through
 * `recoverable: false` explicitly.
 */
const NON_RECOVERABLE_COMMAND_IDS = new Set(["app:reload", "app:quit"]);

export function isNonRecoverableCommand(
  command: string,
  args: Record<string, ObsidianArg> = {},
): boolean {
  if (NON_RECOVERABLE_COMMANDS.has(command)) {
    return true;
  }

  return (
    command === "command" && typeof args.id === "string" && NON_RECOVERABLE_COMMAND_IDS.has(args.id)
  );
}

export function isNonRecoverableCommandArgv(commandArgv: readonly string[]): boolean {
  const [command, ...tokens] = commandArgv;
  if (!command) {
    return true;
  }

  if (NON_RECOVERABLE_COMMANDS.has(command)) {
    return true;
  }

  if (command !== "command") {
    return false;
  }

  return tokens.some(
    (token) => token.startsWith("id=") && NON_RECOVERABLE_COMMAND_IDS.has(token.slice(3)),
  );
}

export interface DispatchState {
  installId: string | null;
  installPromise: Promise<string | null> | null;
  unsupportedAt: number | null;
  release?: string[];
}

export function createDispatchState(): DispatchState {
  return {
    installId: null,
    installPromise: null,
    unsupportedAt: null,
  };
}

export function isUnsupportedCached(state: DispatchState, now: number = Date.now()): boolean {
  return (
    state.unsupportedAt !== null && now - state.unsupportedAt < DISPATCH_UNSUPPORTED_REPROBE_MS
  );
}

export interface DispatchContext {
  bin: string;
  state: DispatchState;
  transport: CommandTransport;
  vault: string;
}

interface DispatchDoneEnvelope {
  installId: string;
  reply: string;
  state: "done";
}

interface DispatchStaleEnvelope {
  installId: string;
  state: "stale";
}

type DispatchEnvelope = DispatchDoneEnvelope | DispatchStaleEnvelope;

interface DispatchPollResult {
  installId: string;
  reply: string | null;
  state: "done" | "missing" | "pending";
}

/**
 * Installer for the in-app dispatch shim. Idempotent: a repeated install (e.g.
 * after its own reply was lost) returns the existing generation instead of
 * re-wrapping. `installId: null` reports an app without `window.handleCli`,
 * which the client treats as "recovery unsupported, use the direct path".
 */
export function buildDispatchShimCode(installId: string): string {
  return [
    "(()=>{",
    `const existing=globalThis.${DISPATCH_REGISTRY};`,
    // An app kept open across an upgrade can hold a shim that cannot answer polls,
    // keep eval output quiet, or hold a reply until the command settles. Wrap it.
    // A command it is still running finishes, and runs once, but the client that
    // sent it reports `context-reset` if it polls: this shim does not know the nonce.
    "if(existing?.holds){return {installId:existing.installId};}",
    "const appHandleCli=window.handleCli;",
    "if(typeof appHandleCli!=='function'){return {installId:null};}",
    // Obsidian's dispatcher starts by logging the command it received, and a
    // pending `eval` returns everything logged while it runs as part of its own
    // output. Swallow that one line. The original console.log is back before the
    // command's handler runs, because `eval` replaces and restores it too. A
    // wrapped shim that already does this must do it alone, for the same reason.
    "const handleCli=existing?.quiet?appHandleCli:(argv)=>{",
    "const log=console.log;",
    "const skipReceived=(...args)=>{console.log=log;if(args[0]!=='Received CLI command'){log.apply(console,args);}};",
    "console.log=skipReceived;",
    "try{return appHandleCli(argv);}finally{if(console.log===skipReceived){console.log=log;}}",
    "};",
    `const installId=${JSON.stringify(installId)};`,
    "const ops=new Map();",
    // TTL-based eviction: an entry is reclaimable only after the deadline its
    // own payload declared has passed, i.e. only once no caller
    // can still resend its nonce. Pending entries are never evicted.
    `const evictExpired=()=>{const now=Date.now();for(const [nonce,entry] of ops){if(entry.state==='done'&&entry.expiresAt<now){ops.delete(nonce);}}};`,
    "window.handleCli=(argv)=>{",
    `if(Array.isArray(argv)&&argv.length===2&&argv[0]===${JSON.stringify(POLL_COMMAND)}){const entry=ops.get(String(argv[1]).slice(${NONCE_PREFIX.length}));return Promise.resolve(JSON.stringify({installId,state:entry?.state??'missing',reply:entry?.reply??null}));}`,
    `if(!Array.isArray(argv)||argv.length!==2||argv[0]!==${JSON.stringify(DISPATCH_COMMAND)}||typeof argv[1]!=='string'||!argv[1].startsWith(${JSON.stringify(PAYLOAD_PREFIX)})){return handleCli(argv);}`,
    "let payload;",
    `try{payload=JSON.parse(argv[1].slice(${PAYLOAD_PREFIX.length}));}catch(error){return Promise.resolve(JSON.stringify({installId,state:'done',reply:'Error: obsidian-e2e dispatch payload was not valid JSON'}));}`,
    // Generation pinning: a payload pinned to a previous install (the window
    // reloaded between pinning and arrival) is refused without dispatching, so
    // a delayed duplicate can never execute against a registry that lost its
    // dedup memory.
    "if(payload.installId!==installId){return Promise.resolve(JSON.stringify({installId,state:'stale'}));}",
    "if(payload.expiresAt!=null && Date.now()>=payload.expiresAt){return Promise.resolve(JSON.stringify({installId,state:'stale'}));}",
    "for(const id of payload.release??[]){if(ops.get(id)?.state==='done')ops.delete(id);}",
    "const nonce=String(payload.nonce);",
    "let entry=ops.get(nonce);",
    "if(!entry){",
    "const now=Date.now();",
    "entry={state:'pending',reply:null,settled:null,expiresAt:payload.expiresAt??(now+(payload.ttlMs??Infinity))};",
    // Reply formatting mirrors Obsidian's main process exactly (a falsy
    // resolution writes nothing - `d && b(d)`; string throw -> "Error: " + s;
    // other throw -> String(err)), so the recovered output is byte-identical
    // to the direct CLI output.
    "entry.settled=Promise.resolve().then(()=>handleCli(payload.argv)).then((value)=>value?String(value):'',(error)=>typeof error==='string'?'Error: '+error:String(error)).then((reply)=>{entry.state='done';entry.reply=reply;return reply;});",
    "ops.set(nonce,entry);",
    "evictExpired();",
    "}",
    "return entry.settled.then((reply)=>JSON.stringify({installId,state:'done',reply}));",
    "};",
    `globalThis.${DISPATCH_REGISTRY}={installId,ops,polls:true,quiet:true,holds:true};`,
    "return {installId};",
    "})()",
  ].join("");
}

/**
 * The shim answers with one line of JSON. The CLI can print lines of its own
 * around it, such as its notice that the Obsidian installer is out of date.
 */
function findShimReply<T>(
  stdout: string,
  parse: (reply: Record<string, unknown>, installId: string) => T | null,
): T | null {
  for (const line of stdout.split("\n")) {
    let reply: unknown;
    try {
      reply = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(reply) && typeof reply.installId === "string") {
      const parsed = parse(reply, reply.installId);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/** Parse a poll's stdout; `null` means the shim is gone. Throws on any other reply. */
function parseDispatchPoll(stdout: string): DispatchPollResult | null {
  const result = findShimReply<DispatchPollResult>(stdout, ({ reply, state }, installId) =>
    (typeof reply === "string" || reply === null) &&
    (state === "done" || state === "missing" || state === "pending")
      ? { installId, reply, state }
      : null,
  );
  if (result === null && !stdout.includes(`"${POLL_COMMAND}" not found`)) {
    throw new Error(`Unrecognized dispatch poll reply: ${excerpt(stdout)}`);
  }
  return result;
}

function buildDispatchArgvPayload(
  installId: string,
  nonce: string,
  commandArgv: readonly string[],
  expiresAt: number,
  release: string[],
): string {
  return JSON.stringify({
    argv: [...commandArgv],
    installId,
    nonce,
    expiresAt,
    release,
  });
}

export function dispatchPollDelayMs(completedPolls: number): number {
  if (completedPolls <= 0) {
    return 0;
  }

  return Math.min(
    DISPATCH_POLL_MAX_INTERVAL_MS,
    DISPATCH_POLL_INTERVAL_MS * 2 ** (completedPolls - 1),
  );
}

/**
 * Whether a served non-envelope reply is Obsidian's own "command not found"
 * answer for the dispatch verb - the one reply that proves the shim is gone
 * AND the inner command was never parsed, making a resend safe. Any other
 * non-envelope reply (e.g. a frame-disposal error delivered by the main
 * process) leaves the dispatch's fate unknown.
 */
function isDispatchVerbNotFound(stdout: string): boolean {
  return stdout.includes(`"${DISPATCH_COMMAND}" not found`);
}

/** Parse a dispatch attempt's stdout; `null` means it is not a shim envelope. */
export function parseDispatchEnvelope(stdout: string): DispatchEnvelope | null {
  return findShimReply<DispatchEnvelope>(stdout, ({ reply, state }, installId) => {
    if (state === "stale") return { installId, state };
    if (state === "done" && typeof reply === "string") return { installId, reply, state };
    return null;
  });
}

const INSTALL_DEADLINE = Symbol("install-deadline");

async function raceAgainstDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
): Promise<T | typeof INSTALL_DEADLINE> {
  if (!Number.isFinite(deadlineMs)) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof INSTALL_DEADLINE>((resolve) => {
        timer = setTimeout(() => resolve(INSTALL_DEADLINE), Math.max(0, deadlineMs));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reconstruct the ExecResult the direct CLI path would have produced from a
 * stored reply. The CLI client exits 0 whenever the server serves a reply -
 * including "Error: ..." replies - and appends a newline to non-empty output
 * when the reply lacks one; an empty reply writes nothing (verified live
 * against Obsidian 1.13.4 and its decompiled main process).
 */
function synthesizeExecResult(bin: string, argv: string[], reply: string): ExecResult {
  return {
    argv,
    command: bin,
    exitCode: 0,
    stderr: "",
    stdout: reply === "" ? "" : reply.endsWith("\n") ? reply : `${reply}\n`,
  };
}

export async function runRecoverableExec(
  ctx: DispatchContext,
  command: string,
  args: Record<string, ObsidianArg>,
  execOptions: ExecOptions,
): Promise<ExecResult> {
  return runRecoverableArgv(ctx, [command, ...buildArgTokens(args)], execOptions);
}

export async function runRecoverableArgv(
  ctx: DispatchContext,
  commandArgv: readonly string[],
  execOptions: ExecOptions,
): Promise<ExecResult> {
  const timeoutMs = execOptions.timeoutMs ?? Infinity;
  const deadline = Date.now() + timeoutMs;
  const command = commandArgv[0] ?? "";
  const directArgv = [`vault=${ctx.vault}`, ...commandArgv];
  const remaining = () => deadline - Date.now();
  const budget = () => (Number.isFinite(deadline) ? Math.max(0, remaining()) : undefined);
  const { signal } = execOptions;
  signal?.throwIfAborted();
  const pause = async (ms: number) => {
    await delay(Math.max(0, Math.min(ms, remaining())), undefined, { signal });
  };
  const internalOptions = (): ExecOptions => ({
    ...execOptions,
    allowNonZeroExit: false,
    timeoutMs: budget(),
  });

  // Direct evals used by install. They bypass exec() on purpose: routing them
  // through the recoverable path would recurse.
  const directDev = {
    evalRaw: async (code: string, evalOptions: ExecOptions = {}) => {
      const result = await ctx.transport({
        ...evalOptions,
        argv: buildCommandArgv(ctx.vault, "eval", { code }),
        bin: ctx.bin,
      });
      return result.stdout.trimEnd();
    },
  };

  const nonce = randomUUID();
  const fail = (
    reason: ObsidianCommandDispatchFailureReason,
    message: string,
    causeError?: unknown,
  ) =>
    new ObsidianCommandDispatchError(
      `${message} (command "${command}", nonce ${nonce})${
        causeError instanceof Error
          ? `. Last error: ${excerpt(commandErrorMessage(causeError))}`
          : ""
      }`,
      reason,
      nonce,
      directArgv,
      causeError,
    );

  /** Pure read; safe to repeat after any lost or failed reply. */
  const poll = async (options: ExecOptions): Promise<DispatchPollResult | null> => {
    try {
      const result = await ctx.transport({
        ...options,
        argv: [`vault=${ctx.vault}`, POLL_COMMAND, `${NONCE_PREFIX}${nonce}`],
        bin: ctx.bin,
      });
      return parseDispatchPoll(result.stdout);
    } catch (error) {
      // The CLI exits with 0 even when a connection ends without a reply. It
      // only fails when nothing accepts one, and Obsidian accepted the dispatch.
      if (error instanceof ObsidianCommandError) {
        throw fail(
          "app-exited",
          "Obsidian exited or lost its display while the command was in flight; the command may or may not have finished",
          error,
        );
      }
      throw error;
    }
  };

  let lastError: unknown;

  const ensureShim = async (): Promise<string | null> => {
    const { state } = ctx;
    while (true) {
      if (isUnsupportedCached(state)) {
        return null;
      }

      if (!state.installPromise) {
        const candidate = randomUUID();
        state.installPromise = runEvalJson<{ installId: string | null } | null>(
          directDev,
          buildDispatchShimCode(candidate),
          internalOptions(),
        ).then((value) =>
          // Anything but the shim's own {installId: string} answer means the
          // app cannot host the protocol; degrade to the direct path.
          typeof value?.installId === "string" ? value.installId : null,
        );
      }

      // The install promise is shared across callers, so a caller with a
      // short deadline must not inherit another caller's install budget: race
      // it against this call's own remaining time. Timing out the race leaves
      // the shared install untouched for other callers and is provably safe
      // for this one - nothing was dispatched for its nonce.
      let raced: string | typeof INSTALL_DEADLINE | null;
      try {
        const install = raceAgainstDeadline(state.installPromise, remaining());
        raced = await (signal ? untilAborted(install, signal) : install);
      } catch (error) {
        state.installPromise = null;
        // Only a lost install reply is worth retrying. Hard failures (connect
        // refused on a cold app, nonzero exits, garbage replies) are the same
        // persistent conditions the direct path surfaces immediately, and
        // callers like waitFor probes rely on that fast failure.
        if (!(error instanceof ObsidianCommandTimeoutError)) {
          throw error;
        }
        lastError = error;
        if (remaining() <= 0) {
          throw fail(
            "undelivered",
            `The dispatch shim could not be installed within ${timeoutMs}ms; the command was never dispatched and did not run`,
            lastError,
          );
        }
        await pause(DISPATCH_POLL_INTERVAL_MS);
        continue;
      }

      if (raced === INSTALL_DEADLINE) {
        throw fail(
          "undelivered",
          `The dispatch shim install did not complete within this call's ${timeoutMs}ms deadline; the command was never dispatched and did not run`,
          lastError,
        );
      }

      if (raced === null) {
        state.installPromise = null;
        state.unsupportedAt = Date.now();
        return null;
      }

      state.installId = raced;
      state.unsupportedAt = null;
      return raced;
    }
  };

  const invalidateShim = (installId: string) => {
    if (ctx.state.installId === installId) {
      ctx.state.installId = null;
      ctx.state.installPromise = null;
    }
  };

  const initialInstallId = await ensureShim();

  if (initialInstallId === null) {
    // App without window.handleCli: recovery is unsupported, preserve the
    // exact legacy single-shot behavior.
    return ctx.transport({
      ...execOptions,
      argv: directArgv,
      bin: ctx.bin,
      timeoutMs: budget(),
    });
  }

  let installId = initialInstallId;
  let confirmedRunning = false;
  let shouldSend = true;
  // Attempts whose fate is unknown (timed out). While any exist, entering a
  // new shim generation is not provably safe: the attempt may have executed
  // just before the context reset that created the generation.
  let unknownFateAttempts = 0;

  const contextReset = (installIdAtFailure: string, causeError?: unknown) => {
    invalidateShim(installIdAtFailure);
    return fail(
      "context-reset",
      "The Obsidian renderer context was reset (e.g. an app or vault reload) while the command was in flight; whether it executed before the reset is unknowable",
      causeError,
    );
  };

  // Unbounded calls have no expiry. Release acknowledged entries on the
  // next send only when no delayed duplicate can still arrive.
  const complete = (reply: string) => {
    if (!Number.isFinite(deadline) && !unknownFateAttempts) (ctx.state.release ??= []).push(nonce);
    return synthesizeExecResult(ctx.bin, directArgv, reply);
  };
  // The CLI can keep its socket open after losing a reply. Observe the
  // registry concurrently and retire the redundant client once either
  // channel answers. A command still running is no answer: its reply is the
  // first to know when it settles. Only the registry can authorize another send.
  const sendOrObserve = async (payload: string) => {
    const stop = new AbortController();
    const scope = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const observe = async () => {
      for (let polls = 1; ; polls++) {
        await delay(Math.max(0, Math.min(dispatchPollDelayMs(polls), remaining())), undefined, {
          signal: scope,
        });
        if (remaining() <= 0) return { observed: undefined };
        try {
          const observed = await poll({ ...internalOptions(), signal: scope });
          if (observed?.state !== "pending" || observed.installId !== installId) {
            return { observed };
          }
          confirmedRunning = true;
        } catch (error) {
          if (scope.aborted || error instanceof ObsidianCommandDispatchError) throw error;
          lastError = error;
        }
      }
    };
    try {
      const send = ctx
        .transport({
          ...execOptions,
          signal: scope,
          allowNonZeroExit: false,
          argv: buildCommandArgv(ctx.vault, DISPATCH_COMMAND, { payload }),
          bin: ctx.bin,
          timeoutMs: budget(),
        })
        .then((attempt) => ({ attempt }));
      return await Promise.race([send, observe()]);
    } finally {
      stop.abort();
    }
  };
  let completedPolls = 0;

  while (remaining() > 0) {
    let observed: DispatchPollResult | null | undefined;
    if (shouldSend) {
      shouldSend = false;
      signal?.throwIfAborted();
      const payload = buildDispatchArgvPayload(
        installId,
        nonce,
        commandArgv,
        deadline,
        ctx.state.release?.splice(0) ?? [],
      );
      try {
        const result = await sendOrObserve(payload);
        if ("observed" in result) {
          observed = result.observed;
          unknownFateAttempts++;
        } else {
          const { attempt } = result;
          const envelope = parseDispatchEnvelope(attempt.stdout);

          if (envelope === null && !isDispatchVerbNotFound(attempt.stdout)) {
            // A served reply that is neither a shim envelope nor Obsidian's
            // not-found answer for the dispatch verb. The known producer is a
            // renderer teardown mid-request (Obsidian's main process converts
            // the executeJavaScript rejection into a delivered string like
            // "Error: Render frame was disposed..."), in which case the
            // dispatch may have executed before the context died - resending
            // would risk a double run. Treat the fate as unknown and let the
            // polls classify the context.
            unknownFateAttempts += 1;
            lastError = new Error(`Unrecognized dispatch reply: ${excerpt(attempt.stdout)}`);
          } else if (envelope === null || envelope.state === "stale") {
            // Obsidian's parser answered "command not found" (the shim is gone
            // and the inner command was never parsed) or the live shim refused
            // a payload pinned to a previous generation. Either way THIS
            // attempt provably did not run. Re-pinning and resending is safe
            // only while no earlier attempt has unknown fate.
            if (unknownFateAttempts > 0) {
              throw contextReset(installId);
            }
            invalidateShim(installId);
            if (remaining() <= 0) {
              shouldSend = true;
              break;
            }
            const reinstalledId = await ensureShim();
            if (reinstalledId === null) {
              throw fail(
                "undelivered",
                "The dispatch shim disappeared and could not be reinstalled; the command was never dispatched and did not run",
                lastError,
              );
            }
            installId = reinstalledId;
            completedPolls = 0;
            shouldSend = true;
            await pause(DISPATCH_POLL_INTERVAL_MS);
            continue;
          }

          if (envelope !== null && envelope.state === "done") {
            return complete(envelope.reply);
          }
        }
      } catch (error) {
        if (error instanceof ObsidianCommandDispatchError) {
          throw error;
        }
        if (error instanceof ObsidianCommandTimeoutError) {
          unknownFateAttempts += 1;
          lastError = error;
        } else if (error instanceof ObsidianCommandError && execOptions.allowNonZeroExit) {
          // A nonzero exit means the socket failed before a reply was served;
          // callers that opted into nonzero exits get the outcome, reported
          // against their own command rather than the dispatch internals.
          return {
            argv: directArgv,
            command: ctx.bin,
            exitCode: error.result.exitCode,
            stderr: error.result.stderr,
            stdout: error.result.stdout,
          };
        } else {
          throw error;
        }
      }
    }

    if (remaining() <= 0 && observed === undefined) break;
    try {
      const entry = observed !== undefined ? observed : await poll(internalOptions());

      if (entry === null || entry.installId !== installId) {
        throw contextReset(installId);
      }

      if (entry.state === "done" && entry.reply !== null) {
        return complete(entry.reply);
      }

      if (entry.state === "pending") {
        confirmedRunning = true;
      } else if (entry.state === "missing" && !confirmedRunning) {
        // Same generation and no registry entry: the attempt provably never
        // dispatched (a delayed duplicate that fires later is dedup'd by the
        // nonce). Resend.
        completedPolls = 0;
        shouldSend = true;
        await pause(DISPATCH_POLL_INTERVAL_MS);
        continue;
      }
    } catch (error) {
      if (error instanceof ObsidianCommandDispatchError) {
        throw error;
      }
      lastError = error;
    }

    const pollDelayMs = dispatchPollDelayMs(++completedPolls);
    await pause(pollDelayMs);
  }

  signal?.throwIfAborted();
  if (shouldSend && !unknownFateAttempts)
    throw fail(
      "undelivered",
      "The deadline elapsed before delivery. The command did not execute",
      lastError,
    );
  if (confirmedRunning) {
    throw fail(
      "still-pending",
      `The command is still running in Obsidian after ${timeoutMs}ms; its handler has not settled. It may still complete in-app`,
      lastError,
    );
  }

  throw fail(
    "ambiguous-delivery",
    `No dispatch attempt was acknowledged within ${timeoutMs}ms and no in-app record of the command appeared; it may or may not have started. Resends only happen when the registry proves the nonce never ran, so the command cannot have run twice`,
    lastError,
  );
}
