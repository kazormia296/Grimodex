import { escapeReservedTags } from "@/features/chat/context/promptLayer";

export const GENERIC_IMPORT_PROMPT_VERSION = "generic-import-prompt@2";
export const GENERIC_IMPORT_RESPONSE_VERSION = "generic-import-response@1";

/**
 * Boundary for text read from an imported file. It is used only by the import
 * prompts, so it is not part of the chat system prompt's data-layer registry.
 */
export const IMPORT_MATERIAL_TAG = "import_material" as const;

const FORGED_TAG_RE = new RegExp(
  `<(?=\\s*/?\\s*${IMPORT_MATERIAL_TAG})`,
  "giu",
);

export function wrapImportMaterial(text: string): string {
  const escaped = escapeReservedTags(text).replace(FORGED_TAG_RE, "<\\");
  return `<${IMPORT_MATERIAL_TAG}>\n${escaped}\n</${IMPORT_MATERIAL_TAG}>`;
}

/** A file name is untrusted too: keep it on one line. */
export function importMaterialLabel(path: string): string {
  return JSON.stringify(path);
}

export interface ImportRoleClassifyParams {
  readonly files: readonly {
    readonly key: string;
    readonly path: string;
    readonly lineCount: number;
    readonly head: string;
    readonly tail: string;
  }[];
}

export interface ImportPartitionParams {
  readonly path: string;
  readonly lineCount: number;
  /** `line` is the number the reply must use. */
  readonly candidates: readonly {
    readonly line: number;
    readonly text: string;
    readonly next: string;
  }[];
}

export interface ImportExtractParams {
  readonly path: string;
  readonly role: "manuscript" | "settings" | "notes" | "snippets" | "mixed";
  readonly startLine: number;
  readonly lines: readonly string[];
  readonly knownNames: readonly string[];
}

/** Each excerpt line is marked, so it cannot pass for another file's header. */
function quoteSample(text: string): string {
  return text
    .split("\n")
    .map((line) => `| ${line}`)
    .join("\n");
}

export function renderImportSamples(params: ImportRoleClassifyParams): string {
  return params.files
    .map(
      (file) =>
        `[${file.key}] path=${importMaterialLabel(file.path)} lines=${file.lineCount}\n${quoteSample(file.head)}${
          file.tail ? `\n…\n${quoteSample(file.tail)}` : ""
        }`,
    )
    .join("\n\n");
}

export function renderImportCandidates(params: ImportPartitionParams): string {
  return [
    `path=${importMaterialLabel(params.path)} lines=${params.lineCount}`,
    ...params.candidates.map(
      ({ line, text, next }) => `${line}| ${text}${next ? ` ⏎ ${next}` : ""}`,
    ),
  ].join("\n");
}

export function renderImportLines(params: ImportExtractParams): string {
  return [
    `path=${importMaterialLabel(params.path)}`,
    ...params.lines.map(
      (line, index) => `${params.startLine + index}| ${line}`,
    ),
  ].join("\n");
}
