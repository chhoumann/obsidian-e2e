/** An `app` whose plugin config debouncers have no save pending. */
export const IDLE_PLUGIN_CONFIG_APP = {
  internalPlugins: { requestSaveConfig: { run: () => undefined } },
  plugins: { requestSaveConfig: { run: () => undefined } },
};

/** Whether `code` belongs to the `evalJsonAsync` kickoff/poll/cleanup protocol. */
export function isAsyncEvalCode(code: string): boolean {
  return code.includes("__obsidianE2EAsyncEvals");
}

/**
 * Run generated eval code for real against a stand-in `app`, as Obsidian's CLI
 * does in the renderer, and return its `=> value` reply.
 */
export function evalInApp(code: string, app: unknown): string {
  const globals = globalThis as { app?: unknown };
  const previous = globals.app;
  globals.app = app;
  try {
    return `=> ${String((0, eval)(code))}`;
  } finally {
    globals.app = previous;
  }
}
