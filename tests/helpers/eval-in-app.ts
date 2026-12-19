/** An `app` whose plugin config debouncers have no save pending and no write in flight. */
export const IDLE_PLUGIN_CONFIG_APP = {
  internalPlugins: { requestSaveConfig: { run: () => undefined } },
  plugins: { requestSaveConfig: { run: () => undefined } },
  vault: { adapter: { exists: async (): Promise<boolean> => true }, configDir: ".obsidian" },
};

/** Whether `code` belongs to the `evalJsonAsync` kickoff/poll/cleanup protocol. */
export function isAsyncEvalCode(code: string): boolean {
  return code.includes("__obsidianE2EAsyncEvals");
}

/**
 * Run generated eval code for real against a stand-in `app`, as Obsidian's CLI
 * does in the renderer, and return its `=> value` reply. Like the renderer's
 * global, `app` stays installed afterwards so async continuations can use it.
 */
export function evalInApp(code: string, app: unknown): string {
  (globalThis as { app?: unknown }).app = app;
  return `=> ${String((0, eval)(code))}`;
}
