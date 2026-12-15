import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import type { NoteDocument, NoteFrontmatter, NoteInput } from "../core/types";

export function parseNoteDocument(raw: string): NoteDocument {
  const normalizedRaw = normalizeLineEndings(raw);
  const parsed = parseFrontmatterBlock(normalizedRaw);

  if (!parsed) {
    return {
      body: normalizedRaw,
      frontmatter: null,
      raw: normalizedRaw,
    };
  }

  const parsedFrontmatter = parseYaml(parsed.frontmatterRaw);

  if (
    parsedFrontmatter !== null &&
    (typeof parsedFrontmatter !== "object" || Array.isArray(parsedFrontmatter))
  ) {
    throw new Error("Expected note frontmatter to be a YAML mapping object.");
  }

  return {
    body: parsed.body,
    frontmatter: (parsedFrontmatter ?? {}) as NoteFrontmatter,
    raw: normalizedRaw,
  };
}

export function stringifyNoteDocument(input: NoteInput): string {
  const normalizedBody = normalizeLineEndings(input.body ?? "");

  if (!input.frontmatter) {
    return normalizedBody;
  }

  // YAML supplies the final newline. Trimming it can change a block scalar.
  return `---\n${stringifyYaml(input.frontmatter)}---\n${normalizedBody}`;
}

export function createNoteDocument(input: NoteInput): NoteDocument {
  const body = normalizeLineEndings(input.body ?? "");

  if (input.frontmatter === undefined || input.frontmatter === null) {
    return {
      body,
      frontmatter: null,
      raw: stringifyNoteDocument({ body }),
    };
  }

  const frontmatter = cloneFrontmatter(input.frontmatter);

  return {
    body,
    frontmatter,
    raw: stringifyNoteDocument({
      body,
      frontmatter,
    }),
  };
}

interface ParsedFrontmatterBlock {
  body: string;
  frontmatterRaw: string;
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/gu, "\n");
}

function cloneFrontmatter<TFrontmatter extends NoteFrontmatter>(
  frontmatter: TFrontmatter,
): TFrontmatter {
  return JSON.parse(JSON.stringify(frontmatter)) as TFrontmatter;
}

function parseFrontmatterBlock(raw: string): ParsedFrontmatterBlock | null {
  const openingMatch = raw.match(/^---[ \t]*\n/u);

  if (!openingMatch) {
    return null;
  }

  const openLength = openingMatch[0].length;
  const closingMatcher = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/gmu;
  closingMatcher.lastIndex = openLength;
  const closingMatch = closingMatcher.exec(raw);

  if (!closingMatch) {
    return null;
  }

  return {
    body: raw.slice(closingMatcher.lastIndex),
    frontmatterRaw: raw.slice(openLength, closingMatch.index),
  };
}
