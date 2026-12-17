export type TeardownFn = () => Promise<void> | void;

export interface TeardownStepOptions {
  label?: string;
  onError?: (error: unknown) => void;
}

export interface TeardownRunOptions {
  /** Message used when multiple errors are combined into an `AggregateError`. */
  aggregateMessage?: string;
  /**
   * An earlier failure (for example from a test body, setup step, or failure
   * artifact capture) that must be preserved alongside any teardown failures.
   * Wrapped in an object so rejecting with `undefined` is preserved verbatim.
   */
  priorError?: { error: unknown };
}

interface RegisteredTeardownStep {
  fn: TeardownFn;
  label?: string;
  onError?: (error: unknown) => void;
}

/**
 * Centralized LIFO teardown coordinator. Every registered step runs even when
 * earlier steps throw, and all errors (including any prior test/setup error)
 * are preserved and aggregated rather than swallowed.
 */
export class TeardownStack {
  private readonly steps: RegisteredTeardownStep[] = [];

  add(fn: TeardownFn, options: TeardownStepOptions = {}): void {
    this.steps.push({
      fn,
      label: options.label,
      onError: options.onError,
    });
  }

  get size(): number {
    return this.steps.length;
  }

  async run(options: TeardownRunOptions = {}): Promise<void> {
    const errors: unknown[] = [];

    if (options.priorError) {
      errors.push(options.priorError.error);
    }

    while (this.steps.length > 0) {
      const step = this.steps.pop()!;

      try {
        await step.fn();
      } catch (error) {
        step.onError?.(error);
        errors.push(error);
      }
    }

    if (errors.length === 1) {
      throw errors[0];
    }

    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        options.aggregateMessage ?? "One or more teardown steps failed.",
      );
    }
  }
}
