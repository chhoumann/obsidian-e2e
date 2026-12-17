import { WaitForTimeoutError } from "./errors";
import type { WaitForOptions } from "./types";

const DEFAULT_INTERVAL_MS = 100;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface WaitAttemptContext {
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

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForValue<T>(
  fn: (
    context: WaitAttemptContext,
  ) => Promise<T | false | null | undefined> | T | false | null | undefined,
  options: WaitForValueOptions = {},
): Promise<T> {
  const intervalMs = Math.max(0, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const catchErrors = options.catchErrors ?? true;
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const deadline = now() + timeoutMs;

  let lastError: unknown;

  do {
    const remainingMs = Math.max(0, deadline - now());

    try {
      const result = await fn({ remainingMs });
      if (result !== false && result !== null && result !== undefined) {
        return result;
      }
    } catch (error) {
      if (!catchErrors) {
        throw error;
      }
      lastError = error;
    }

    const remainingAfter = deadline - now();
    if (remainingAfter <= 0) {
      break;
    }

    if (intervalMs > 0) {
      await wait(Math.min(intervalMs, remainingAfter));
    }
  } while (now() < deadline);

  const label = options.message ?? "condition";
  throw new WaitForTimeoutError(`Timed out waiting for ${label} after ${timeoutMs}ms.`, lastError);
}
