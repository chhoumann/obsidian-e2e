import { randomUUID } from "node:crypto";

import {
  DevEvalAsyncError,
  DevEvalError,
  ObsidianCommandError,
  type DevEvalAsyncFailureReason,
} from "../core/errors";
import type { DevEvalErrorPayload, ExecOptions, ObsidianDevHandle } from "../core/types";
import { sleep } from "../core/wait";

interface EvalJsonSuccess {
  ok: true;
  value: unknown;
}

interface EvalJsonFailure {
  error: DevEvalErrorPayload;
  ok: false;
}

type EvalJsonEnvelope = EvalJsonFailure | EvalJsonSuccess;

interface UndefinedSentinel {
  __obsidianE2EType: "undefined";
}

/**
 * Per-call sentinel markers wrapped around the JSON envelope. The eval channel
 * is shared with whatever the plugin prints while the evaluated code runs, so
 * any plugin that logs during the exercised operation would otherwise corrupt
 * the response (`Unexpected token 'Q', "QuickAdd: "... is not valid JSON`).
 * A fresh nonce per call keeps a marker collision with logged output or with
 * the serialized value itself out of the failure space.
 */
export interface EvalJsonFrame {
  begin: string;
  end: string;
}

export function createEvalJsonFrame(): EvalJsonFrame {
  const nonce = randomUUID();

  return {
    begin: `<<obsidian-e2e:${nonce}:begin>>`,
    end: `<<obsidian-e2e:${nonce}:end>>`,
  };
}

// The serializer and the error payload are shared verbatim by the synchronous
// builder and the async kickoff builder so both produce the same
// {ok,value}|{ok:false,error} envelope, decoded by the single
// unwrapEvalJsonEnvelope path below.
const EVAL_JSON_SERIALIZER = [
  "const __obsidianE2ESerialize=(value,path='$')=>{",
  "if(value===null){return null;}",
  "if(value===undefined){return {__obsidianE2EType:'undefined'};}",
  "const valueType=typeof value;",
  "if(valueType==='string'||valueType==='boolean'){return value;}",
  "if(valueType==='number'){if(!Number.isFinite(value)){throw new Error(`Cannot serialize non-finite number at ${path}.`);}return value;}",
  "if(valueType==='bigint'||valueType==='function'||valueType==='symbol'){throw new Error(`Cannot serialize ${valueType} at ${path}.`);}",
  "if(Array.isArray(value)){return value.map((item,index)=>__obsidianE2ESerialize(item,`${path}[${index}]`));}",
  "const prototype=Object.getPrototypeOf(value);",
  "if(prototype!==Object.prototype&&prototype!==null){throw new Error(`Cannot serialize non-plain object at ${path}.`);}",
  // A null prototype keeps an own `__proto__` key as data instead of a prototype swap.
  "const next=Object.create(null);",
  "for(const [key,entry] of Object.entries(value)){next[key]=__obsidianE2ESerialize(entry,`${path}.${key}`);}",
  "return next;",
  "};",
].join("");

const EVAL_JSON_ERROR_PAYLOAD =
  "{message:error instanceof Error?error.message:String(error),name:error instanceof Error?error.name:'Error',stack:error instanceof Error?error.stack:undefined}";

const EVAL_JSON_FAILURE_BRANCH = `return __obsidianE2EFrame(JSON.stringify({ok:false,error:${EVAL_JSON_ERROR_PAYLOAD}}));`;

function buildFrameHelper(frame: EvalJsonFrame): string {
  return `const __obsidianE2EFrame=(payload)=>${JSON.stringify(frame.begin)}+payload+${JSON.stringify(frame.end)};`;
}

export async function runEvalJson<T>(
  dev: Pick<ObsidianDevHandle, "evalRaw">,
  code: string,
  execOptions: ExecOptions = {},
): Promise<T> {
  const frame = createEvalJsonFrame();

  return parseEvalJsonEnvelope<T>(
    await dev.evalRaw(buildEvalJsonCode(code, frame), execOptions),
    frame,
  );
}

export function buildEvalJsonCode(code: string, frame: EvalJsonFrame): string {
  return [
    "(()=>{",
    `const __obsidianE2ECode=${JSON.stringify(code)};`,
    buildFrameHelper(frame),
    EVAL_JSON_SERIALIZER,
    "try{",
    "return __obsidianE2EFrame(JSON.stringify({ok:true,value:__obsidianE2ESerialize((0,eval)(__obsidianE2ECode))}));",
    "}catch(error){",
    EVAL_JSON_FAILURE_BRANCH,
    "}",
    "})()",
  ].join("");
}

/**
 * In-app registry for the kickoff-and-poll `evalJsonAsync` protocol. The
 * `obsidian eval` CLI command holds a single socket request open for the whole
 * lifetime of an awaited promise, and its reply is the only carrier of the
 * result - a client-side timeout kill or a renderer reload mid-eval loses the
 * value forever even when the operation itself completed (#21). The protocol
 * below keeps every CLI command short instead: a kickoff command starts the
 * operation and records its eventual envelope under a per-operation nonce, and
 * idempotent poll reads retrieve it, so a lost reply is recoverable by reading
 * again.
 */
const ASYNC_EVAL_REGISTRY = "__obsidianE2EAsyncEvals";

const ASYNC_EVAL_POLL_INTERVAL_MS = 100;
interface AsyncEvalDoneEntry {
  envelope: EvalJsonEnvelope;
  state: "done";
}

interface AsyncEvalPendingEntry {
  state: "pending";
}

type AsyncEvalEntry = AsyncEvalDoneEntry | AsyncEvalPendingEntry;

/**
 * Kickoff command: registers `{state:'pending'}` under the nonce synchronously,
 * starts the awaited operation, and returns immediately. The completion handler
 * stores the same `{ok,value}|{ok:false,error}` envelope the synchronous
 * builder produces (serialization happens at completion time, so a
 * non-serializable resolution becomes a stored error envelope).
 */
export function buildEvalJsonAsyncKickoffCode(
  code: string,
  frame: EvalJsonFrame,
  nonce: string,
): string {
  // Indirect `eval` parses its argument as a script, where a top-level `await`
  // is a SyntaxError. Wrapping the caller's code as the expression body of an
  // async arrow makes `await` valid while still yielding the expression's value,
  // so both `await load()` and a plain promise-returning expression work.
  const asyncExpression = `(async()=>(${code}))()`;
  return [
    "(()=>{",
    `const __obsidianE2ECode=${JSON.stringify(asyncExpression)};`,
    buildFrameHelper(frame),
    EVAL_JSON_SERIALIZER,
    `const __obsidianE2ERegistry=globalThis.${ASYNC_EVAL_REGISTRY}??(globalThis.${ASYNC_EVAL_REGISTRY}=Object.create(null));`,
    `const __obsidianE2ENonce=${JSON.stringify(nonce)};`,
    "__obsidianE2ERegistry[__obsidianE2ENonce]={state:'pending'};",
    "(async()=>{",
    "try{return {ok:true,value:__obsidianE2ESerialize(await (0,eval)(__obsidianE2ECode))};}",
    `catch(error){return {ok:false,error:${EVAL_JSON_ERROR_PAYLOAD}};}`,
    "})().then((envelope)=>{__obsidianE2ERegistry[__obsidianE2ENonce]={state:'done',envelope};});",
    "return __obsidianE2EFrame(JSON.stringify({ok:true,value:'started'}));",
    "})()",
  ].join("");
}

/** Pure read; safe to repeat after any lost or failed reply. */
export function buildEvalJsonAsyncPollCode(nonce: string): string {
  return `globalThis.${ASYNC_EVAL_REGISTRY}?.[${JSON.stringify(nonce)}]??null`;
}

export function buildEvalJsonAsyncCleanupCode(nonce: string): string {
  return `(()=>{const registry=globalThis.${ASYNC_EVAL_REGISTRY};if(registry){delete registry[${JSON.stringify(nonce)}];}return true;})()`;
}

export async function runEvalJsonAsync<T>(
  dev: Pick<ObsidianDevHandle, "evalRaw">,
  code: string,
  execOptions: ExecOptions = {},
): Promise<T> {
  const timeoutMs = execOptions.timeoutMs ?? Infinity;
  const deadline = Date.now() + timeoutMs;
  const nonce = randomUUID();

  // Spread the resolved options so cwd/env flow into every internal command;
  // allowNonZeroExit is forced off so CLI failures classify as failures, and
  // timeoutMs becomes the per-command budget clamped to the overall deadline.
  const commandOptions = (): ExecOptions => ({
    ...execOptions,
    allowNonZeroExit: false,
    timeoutMs: Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : undefined,
  });
  // Poll and cleanup reads are already this protocol's own recovery mechanism
  // (idempotent, retried); stacking exec()'s recoverable dispatch under them
  // would only double the machinery and churn its registry. The kickoff keeps
  // the recoverable default: exec() resends it only when the registry proves
  // it never ran, so the exactly-once guarantee is preserved - and a lost
  // kickoff reply now recovers instead of counting as ambiguous.
  const directCommandOptions = (): ExecOptions => ({
    ...commandOptions(),
    recoverable: false,
  });
  const pause = async (intervalMs = ASYNC_EVAL_POLL_INTERVAL_MS) => {
    await sleep(Math.max(0, Math.min(intervalMs, deadline - Date.now())), execOptions.signal);
  };
  const fail = (reason: DevEvalAsyncFailureReason, message: string, causeError?: unknown) =>
    new DevEvalAsyncError(`${message} (nonce ${nonce})`, reason, nonce, causeError);

  // Kickoff phase: sent exactly once, ever. There is no structural delivery
  // acknowledgement other than the framed reply itself, so any failure here
  // leaves delivery unknown and the idempotent poll phase below doubles as the
  // probe. Never resending is what makes exactly-once execution literal.
  let confirmed = false;
  let pendingPolls = 0;
  let lastError: unknown;

  execOptions.signal?.throwIfAborted();
  const kickoffFrame = createEvalJsonFrame();
  try {
    parseEvalJsonEnvelope<string>(
      await dev.evalRaw(buildEvalJsonAsyncKickoffCode(code, kickoffFrame, nonce), commandOptions()),
      kickoffFrame,
    );
    confirmed = true;
  } catch (error) {
    lastError = error;
  }

  // Poll phase: idempotent reads until the envelope appears or the deadline
  // names the precise terminal state.
  while (Date.now() < deadline) {
    execOptions.signal?.throwIfAborted();
    let entry: AsyncEvalEntry | null;
    try {
      entry = await runEvalJson<AsyncEvalEntry | null>(
        dev,
        buildEvalJsonAsyncPollCode(nonce),
        directCommandOptions(),
      );
    } catch (error) {
      // The read ran in-app and threw, so repeating it cannot succeed.
      if (error instanceof DevEvalError) throw error;
      // The CLI only fails when nothing accepts its connection.
      if (error instanceof ObsidianCommandError) {
        throw fail(
          "app-exited",
          "Obsidian exited or lost its display before the evalJsonAsync operation returned a result; it may or may not have finished",
          error,
        );
      }
      lastError = error;
      await pause();
      continue;
    }

    if (entry === null) {
      if (confirmed) {
        throw fail(
          "context-reset",
          "The Obsidian eval context was reset (e.g. an app or vault reload) while the evalJsonAsync operation was running; its result was discarded with the previous context",
        );
      }
      // Kickoff reply was lost and the operation has not (yet) appeared: the
      // kickoff may still be in transit, so keep probing until the deadline.
    } else {
      confirmed = true;
      if (entry.state === "done") {
        try {
          await runEvalJson<boolean>(
            dev,
            buildEvalJsonAsyncCleanupCode(nonce),
            directCommandOptions(),
          );
        } catch {
          // Best-effort: a leaked entry is one small object in the renderer.
        }
        return unwrapEvalJsonEnvelope<T>(entry.envelope);
      }
      // Most operations finish within milliseconds, so start with short waits.
      // Failed commands keep the full interval: Obsidian may be struggling.
      await pause(Math.min(ASYNC_EVAL_POLL_INTERVAL_MS, 2 ** pendingPolls++));
      continue;
    }

    await pause();
  }

  if (confirmed) {
    throw fail(
      "still-pending",
      `The evalJsonAsync operation is still pending in Obsidian after ${timeoutMs}ms; the awaited promise has not settled. It may still complete in-app`,
    );
  }

  throw fail(
    "ambiguous-delivery",
    `The evalJsonAsync kickoff command failed or its reply was lost, and no in-app record of the operation appeared within ${timeoutMs}ms; it may or may not have started. The kickoff was not resent, so the code cannot have run twice`,
    lastError,
  );
}

export function parseDevEvalOutput<T>(raw: string): T {
  const normalized = extractEvalResult(raw);

  try {
    return JSON.parse(normalized) as T;
  } catch {
    return normalized as T;
  }
}

export function parseEvalJsonEnvelope<T>(raw: string, frame?: EvalJsonFrame): T {
  const payload = frame ? extractFramedPayload(raw, frame) : extractEvalResult(raw);
  const envelope = JSON.parse(payload) as EvalJsonEnvelope;

  return unwrapEvalJsonEnvelope<T>(envelope);
}

function unwrapEvalJsonEnvelope<T>(envelope: EvalJsonEnvelope): T {
  if (!envelope.ok) {
    throw new DevEvalError(`Failed to evaluate Obsidian code: ${envelope.error.message}`, {
      ...envelope.error,
    });
  }

  return decodeEvalJsonValue(envelope.value) as T;
}

function extractFramedPayload(raw: string, frame: EvalJsonFrame): string {
  // The envelope is one line of JSON right after the begin marker. A logged copy
  // of the command also holds both markers, but as code on a line of its own.
  // Last end: the serialized value may contain the marker text.
  const beginIndex = raw.indexOf(`${frame.begin}{"ok":`);
  const line =
    beginIndex === -1 ? "" : raw.slice(beginIndex + frame.begin.length).split("\n", 1)[0]!;
  const endIndex = line.lastIndexOf(frame.end);

  if (endIndex === -1) {
    throw new Error(
      `Obsidian eval output did not contain the framed JSON result envelope. Raw output: ${excerpt(raw)}`,
    );
  }

  return line.slice(0, endIndex);
}

/**
 * Obsidian prints what was logged while the code ran, then `=> <value>`. The log
 * can include its own line for each CLI command it received in the meantime.
 */
function extractEvalResult(raw: string): string {
  const result = /^=>(?: |$)/mu.exec(raw);
  if (result) {
    return raw.slice(result.index + result[0].length);
  }

  const output = raw
    .split("\n")
    .filter((line) => !line.startsWith("Received CLI command "))
    .join("\n");
  if (output.trim() === "") {
    throw new Error(
      `Obsidian eval output did not contain a result: the code returned undefined, or the reply was cut off. The code may have run and was not sent again. Raw output: ${excerpt(raw)}`,
    );
  }
  return output;
}

export function excerpt(raw: string): string {
  return raw.length > 2_000 ? `${raw.slice(0, 2_000)}… (${raw.length} chars)` : raw;
}

function decodeEvalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => decodeEvalJsonValue(entry));
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  if (isUndefinedSentinel(value)) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, decodeEvalJsonValue(entry)]),
  );
}

function isUndefinedSentinel(value: object): value is UndefinedSentinel {
  return "__obsidianE2EType" in value && value.__obsidianE2EType === "undefined";
}
