import { AsyncLocalStorage } from "node:async_hooks";
/** A single cancellation scope shared by all steps of an operation. */
export function deadlineSignal(timeoutMs?: number, signal?: AbortSignal): AbortSignal {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs))
    return signal ?? new AbortController().signal;
  const timer = AbortSignal.timeout(Math.max(0, Math.ceil(timeoutMs)));
  return signal ? AbortSignal.any([signal, timer]) : timer;
}

export async function untilAborted<T>(step: Promise<T>, signal: AbortSignal): Promise<T> {
  let reject!: (reason: unknown) => void;
  const promise = new Promise<never>((_, fail) => {
    reject = fail;
  });
  const abort = () => reject(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([step, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Hook and wait callbacks invoke the ordinary client API, including methods
// with no options argument. Scope their child commands to the enclosing work.
const scopes = new AsyncLocalStorage<{ deadline: number; signal: AbortSignal }>();

export function withDeadline<T>(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  run: () => T,
): T {
  if (!Number.isFinite(timeoutMs) && !signal) return run();
  return scopes.run(
    { deadline: Date.now() + (timeoutMs ?? Infinity), signal: deadlineSignal(timeoutMs, signal) },
    run,
  );
}

export function remainingOptions<T extends { timeoutMs?: number; signal?: AbortSignal }>(
  options: T,
): T {
  const scope = scopes.getStore();
  if (!scope) return options;
  const remaining = Math.max(0, scope.deadline - Date.now());
  return {
    ...options,
    timeoutMs: Number.isFinite(remaining)
      ? Math.min(options.timeoutMs ?? Infinity, remaining)
      : options.timeoutMs,
    signal: options.signal ? AbortSignal.any([options.signal, scope.signal]) : scope.signal,
  };
}
