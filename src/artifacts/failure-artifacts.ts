import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ObsidianClient, PluginHandle } from "../core/types";
import { NAME_MAX, sanitizePathSegment } from "../core/path-slug";
import { parseNoteDocument } from "../note/document";
import { createVaultApi } from "../vault/vault";

export const DEFAULT_FAILURE_ARTIFACTS_DIR = ".obsidian-e2e-artifacts";

export interface FailureArtifactOptions {
  activeFile?: boolean;
  activeNote?: boolean;
  consoleMessages?: boolean;
  dom?: boolean;
  editorText?: boolean;
  notices?: boolean;
  parsedFrontmatter?: boolean;
  runtimeErrors?: boolean;
  screenshot?: boolean;
  tabs?: boolean;
  workspace?: boolean;
}

export interface FailureArtifactTask {
  id: string;
  name: string;
}

export interface FailureArtifactConfig {
  artifactsDir: string;
  capture: Required<FailureArtifactOptions>;
  enabled: boolean;
}

export interface FailureArtifactRegistrationOptions {
  artifactsDir?: string;
  captureOnFailure?: boolean | FailureArtifactOptions;
}

export interface CaptureFailureArtifactsOptions extends FailureArtifactRegistrationOptions {
  plugin?: PluginHandle;
}

const DEFAULT_FAILURE_ARTIFACT_CAPTURE: Required<FailureArtifactOptions> = {
  activeFile: true,
  activeNote: true,
  consoleMessages: true,
  dom: true,
  editorText: true,
  notices: true,
  parsedFrontmatter: true,
  runtimeErrors: true,
  screenshot: true,
  tabs: true,
  workspace: true,
};

// The whole body, so modals (`.modal-container`) and notices
// (`.notice-container`) are included next to `.workspace`. Input values other
// than passwords are copied into attributes, scripts and SVG paths are dropped,
// and every tag starts a line, so the file stays small and greppable.
const DOM_SNAPSHOT_CODE = `(() => {
  const body = document.body.cloneNode(true);
  const fields = 'input:not([type="password"]), textarea';
  const live = document.body.querySelectorAll(fields);
  body.querySelectorAll(fields).forEach((el, i) => el.setAttribute("value", live[i].value));
  body.querySelectorAll("script, style").forEach((el) => el.remove());
  body.querySelectorAll("svg").forEach((el) => el.replaceChildren());
  return body.outerHTML.replaceAll("><", ">\\n<");
})()`;

const VISIBLE_NOTICES_CODE = `[...document.querySelectorAll(".notice-container > .notice")].map((el) => (el.querySelector(".notice-message") ?? el).textContent)`;

export function getFailureArtifactConfig(
  options: FailureArtifactRegistrationOptions,
): FailureArtifactConfig {
  if (!options.captureOnFailure) {
    return {
      artifactsDir: path.resolve(options.artifactsDir ?? DEFAULT_FAILURE_ARTIFACTS_DIR),
      capture: { ...DEFAULT_FAILURE_ARTIFACT_CAPTURE },
      enabled: false,
    };
  }

  const overrides = options.captureOnFailure === true ? {} : options.captureOnFailure;

  return {
    artifactsDir: path.resolve(options.artifactsDir ?? DEFAULT_FAILURE_ARTIFACTS_DIR),
    capture: { ...DEFAULT_FAILURE_ARTIFACT_CAPTURE, ...overrides },
    enabled: true,
  };
}

export function getFailureArtifactDirectory(
  artifactsDir: string,
  task: FailureArtifactTask,
): string {
  const id = task.id.split("_").at(-1) || "test";
  const suffix =
    Buffer.byteLength(`test-${id}`) > NAME_MAX || /[\\/]/.test(id)
      ? createHash("sha256").update(id).digest("hex")
      : id;
  return path.join(
    artifactsDir,
    `${sanitizePathSegment(task.name, { maxLength: NAME_MAX - Buffer.byteLength(`-${suffix}`) })}-${suffix}`,
  );
}

export async function captureFailureArtifacts(
  task: FailureArtifactTask,
  obsidian: ObsidianClient,
  options: CaptureFailureArtifactsOptions,
): Promise<string | undefined> {
  const config = getFailureArtifactConfig(options);

  if (!config.enabled) {
    return undefined;
  }

  const artifactDirectory = getFailureArtifactDirectory(config.artifactsDir, task);
  await mkdir(artifactDirectory, { recursive: true });
  const activeFile = readArtifactInput(() => readActiveFilePath(obsidian));
  const activeNote = readArtifactInput(async () => {
    const activeFilePath = await unwrapArtifactInput(activeFile);

    return activeFilePath ? readActiveNoteSnapshot(obsidian, activeFilePath) : null;
  });
  const diagnostics = await obsidian.dev.diagnostics().catch(() => null);

  await Promise.all([
    captureJsonArtifact(
      artifactDirectory,
      "active-file.json",
      config.capture.activeFile,
      async () => ({
        activeFile: await unwrapArtifactInput(activeFile),
      }),
    ),
    captureTextArtifact(
      artifactDirectory,
      "active-note.md",
      config.capture.activeNote,
      async () => (await unwrapArtifactInput(activeNote))?.raw ?? "",
    ),
    captureJsonArtifact(
      artifactDirectory,
      "active-note-frontmatter.json",
      config.capture.parsedFrontmatter,
      async () => ({
        frontmatter: (await unwrapArtifactInput(activeNote))?.frontmatter ?? null,
      }),
    ),
    captureTextArtifact(artifactDirectory, "dom.txt", config.capture.dom, () =>
      obsidian.dev.evalJson<string>(DOM_SNAPSHOT_CODE),
    ),
    captureJsonArtifact(artifactDirectory, "editor.json", config.capture.editorText, async () => ({
      text: await obsidian.dev.editorText(),
    })),
    captureJsonArtifact(
      artifactDirectory,
      "console-messages.json",
      config.capture.consoleMessages,
      async () => diagnostics?.consoleMessages ?? [],
    ),
    captureJsonArtifact(
      artifactDirectory,
      "runtime-errors.json",
      config.capture.runtimeErrors,
      async () => diagnostics?.runtimeErrors ?? [],
    ),
    captureJsonArtifact(artifactDirectory, "notices.json", config.capture.notices, async () => ({
      visible: await obsidian.dev.evalJson<string[]>(VISIBLE_NOTICES_CODE),
      raised: diagnostics?.notices ?? [],
    })),
    captureScreenshotArtifact(artifactDirectory, config.capture.screenshot, obsidian),
    captureJsonArtifact(artifactDirectory, "tabs.json", config.capture.tabs, () => obsidian.tabs()),
    captureJsonArtifact(artifactDirectory, "workspace.json", config.capture.workspace, () =>
      obsidian.workspace(),
    ),
    options.plugin
      ? captureJsonArtifact(artifactDirectory, `${options.plugin.id}-data.json`, true, () =>
          options.plugin!.data().read(),
        )
      : Promise.resolve(),
  ]);

  return artifactDirectory;
}

export async function capturePluginFailureArtifacts(
  task: FailureArtifactTask,
  plugin: PluginHandle,
  options: FailureArtifactRegistrationOptions,
): Promise<string | undefined> {
  const config = getFailureArtifactConfig(options);

  if (!config.enabled) {
    return undefined;
  }

  const artifactDirectory = getFailureArtifactDirectory(config.artifactsDir, task);
  await mkdir(artifactDirectory, { recursive: true });
  await captureJsonArtifact(artifactDirectory, `${plugin.id}-data.json`, true, () =>
    plugin.data().read(),
  );

  return artifactDirectory;
}

async function captureJsonArtifact(
  artifactDirectory: string,
  filename: string,
  enabled: boolean,
  readValue: () => Promise<unknown>,
): Promise<void> {
  if (!enabled) {
    return;
  }

  try {
    const value = await readValue();
    await writeFile(
      path.join(artifactDirectory, filename),
      `${JSON.stringify(value, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    await writeFile(
      path.join(artifactDirectory, `${filename}.error.txt`),
      formatArtifactError(error),
      "utf8",
    );
  }
}

async function captureScreenshotArtifact(
  artifactDirectory: string,
  enabled: boolean,
  obsidian: ObsidianClient,
): Promise<void> {
  if (!enabled) {
    return;
  }

  const screenshotPath = path.join(artifactDirectory, "screenshot.png");

  try {
    await obsidian.dev.screenshot(screenshotPath);
  } catch (error) {
    await writeFile(
      path.join(artifactDirectory, "screenshot.error.txt"),
      formatArtifactError(error),
      "utf8",
    );
  }
}

async function captureTextArtifact(
  artifactDirectory: string,
  filename: string,
  enabled: boolean,
  readValue: () => Promise<string>,
): Promise<void> {
  if (!enabled) {
    return;
  }

  try {
    await writeFile(path.join(artifactDirectory, filename), await readValue(), "utf8");
  } catch (error) {
    await writeFile(
      path.join(artifactDirectory, `${filename}.error.txt`),
      formatArtifactError(error),
      "utf8",
    );
  }
}

function formatArtifactError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}\n` : `${String(error)}\n`;
}

async function readActiveFilePath(obsidian: ObsidianClient): Promise<string | null> {
  return obsidian.dev.activeFilePath();
}

async function readActiveNoteSnapshot(obsidian: ObsidianClient, activeFile: string) {
  const vault = createVaultApi({ obsidian });
  const raw = await vault.read(activeFile);

  return parseNoteDocument(raw);
}

interface ArtifactInputResult<T> {
  promise: Promise<{ error: unknown; ok: false } | { ok: true; value: T }>;
}

function readArtifactInput<T>(readValue: () => Promise<T>): ArtifactInputResult<T> {
  return {
    promise: readValue().then(
      (value) => ({ ok: true, value }) as const,
      (error) => ({ error, ok: false }) as const,
    ),
  };
}

async function unwrapArtifactInput<T>(result: ArtifactInputResult<T>): Promise<T> {
  const value = await result.promise;

  if (!value.ok) {
    throw value.error;
  }

  return value.value;
}
