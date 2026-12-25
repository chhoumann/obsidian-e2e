import { WaitForTimeoutError } from "./errors";
import type { WaitForOptions } from "./types";

import { deadlineSignal, untilAborted, remainingOptions, withDeadline } from "./deadline";
/** Most attempts start an Obsidian CLI process, so an unpaced wait keeps the app busy. */
const DEFAULT_INTERVAL_MS = 100;

export interface WaitAttemptContext {
  readonly signal: AbortSignal;
  readonly remainingMs: number;
}

export interface WaitForValueOptions extends WaitForOptions {
  /**
   * Whether errors thrown by `fn` are caught and retried until the deadline.
   * Defaults to `true`. Set to `false` when unexpected errors must abort immediately.
   */
  catchErrors?: boolean;
  /** Clock function (defaults to `Date.now`). */
  now?: () => number;
  /** Sleep function (defaults to `sleep`). */
  sleep?: (ms: number) => Promise<void>;
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function waitForValue<T>(
  fn: (
    context: WaitAttemptContext,
  ) => Promise<T | false | null | undefined> | T | false | null | undefined,
  options: WaitForValueOptions = {},
): Promise<T> {
  options = remainingOptions(options);
  const intervalMs = Math.max(0, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  const timeoutMs = Math.max(0, options.timeoutMs ?? Infinity);
  const catchErrors = options.catchErrors ?? true;
  const now = options.now ?? Date.now;

  const deadline = now() + timeoutMs;
  const signal = deadlineSignal(
    options.now && options.now !== Date.now ? undefined : timeoutMs,
    options.signal,
  );

  let lastError: unknown;

  do {
    const remainingMs = Math.max(0, deadline - now());

    try {
      options.signal?.throwIfAborted();
      const result = await untilAborted(
        Promise.resolve(
          withDeadline(Number.isFinite(remainingMs) ? remainingMs : undefined, signal, () =>
            fn({ remainingMs, signal }),
          ),
        ),
        signal,
      );
      if (result !== false && result !== null && result !== undefined) {
        return result;
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      if (signal.aborted) break;
      if (!catchErrors) {
        throw error;
      }
      lastError = error;
    }

    const remainingAfter = deadline - now();
    if (remainingAfter <= 0) {
      break;
    }

    const delay = Math.min(intervalMs, remainingAfter);
    try {
      if (options.sleep) await untilAborted(options.sleep(delay), signal);
      else await sleep(delay, signal);
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!signal.aborted) throw error;
      break;
    }
  } while (now() < deadline);

  const label = options.message ?? "condition";
  throw new WaitForTimeoutError(`Timed out waiting for ${label} after ${timeoutMs}ms.`, lastError);
}
