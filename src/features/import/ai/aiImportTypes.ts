import type { PlotPhaseType } from "@/db/schema";

/** What the author (or the AI) says a file is. `auto` asks the AI. */
export const AI_IMPORT_ROLES = [
  "manuscript",
  "settings",
  "notes",
  "snippets",
  "mixed",
  "ignore",
] as const;
export type AiImportRole = (typeof AI_IMPORT_ROLES)[number];
export type AiImportRoleChoice = AiImportRole | "auto";

export type AiImportFormat = "text" | "markdown" | "html" | "json" | "table";
export type AiImportEncoding =
  | "utf-8"
  | "utf-16"
  | "shift_jis"
  | "windows-1252";

/**
 * One decoded file. `lines` is the author's text, never rewritten (one-line
 * JSON only gains line breaks between its tokens): every candidate refers to it by 1-based line numbers and the app copies the
 * characters itself.
 */
export interface AiImportFile {
  readonly key: string;
  readonly path: string;
  readonly format: AiImportFormat;
  readonly encoding: AiImportEncoding;
  readonly lines: readonly string[];
  readonly charCount: number;
}

export type AiImportSkipReason =
  | "unsupported"
  | "zip-with-others"
  | "unreadable"
  | "empty"
  | "too-large";

export interface AiImportSkippedFile {
  readonly path: string;
  readonly reason: AiImportSkipReason;
}

export interface AiImportSource {
  /** Common top folder or archive name, offered as the new project's title. */
  readonly suggestedTitle: string;
  readonly files: readonly AiImportFile[];
  readonly skipped: readonly AiImportSkippedFile[];
}

/** 1-based, inclusive. */
export interface AiImportLineRange {
  readonly fileKey: string;
  readonly startLine: number;
  readonly endLine: number;
}

export const AI_IMPORT_CODEX_TYPES = [
  "character",
  "location",
  "item",
  "lore",
] as const;
export type AiImportCodexType = (typeof AI_IMPORT_CODEX_TYPES)[number];

export interface AiImportScene {
  readonly id: string;
  readonly title: string;
  readonly range: AiImportLineRange;
  /** Set when line 1 of the range became the title, so the body starts after it. */
  readonly titleFromFirstLine: boolean;
  /** The app made the title up; the author's material has none. */
  readonly untitled?: boolean;
}

/** A folder holds scenes (chapter / file) or further folders (directories). */
export interface AiImportFolder {
  readonly id: string;
  readonly title: string;
  readonly untitled?: boolean;
  readonly children: readonly AiImportTreeItem[];
}

export type AiImportTreeItem =
  | ({ readonly kind: "folder" } & AiImportFolder)
  | ({ readonly kind: "scene" } & AiImportScene);

export interface AiImportCodexCandidate {
  readonly id: string;
  readonly type: AiImportCodexType;
  readonly name: string;
  readonly aliases: readonly string[];
  /** Written by the AI, so it is saved with an AI authorship mark. */
  readonly description: string;
  /** The author's own text for this entry, copied verbatim into the content. */
  readonly sources: readonly AiImportLineRange[];
  /** Where the entry was found. Shown to the author, not saved. */
  readonly evidence: readonly AiImportLineRange[];
}

export interface AiImportTextCandidate {
  readonly id: string;
  readonly title: string;
  readonly range: AiImportLineRange;
  /** The whole file, offered so that nothing unextracted disappears silently. */
  readonly wholeFile?: boolean;
}

export interface AiImportThreadStep {
  readonly phase: PlotPhaseType;
  /** The chapter or scene the material names, or "". */
  readonly place: string;
  readonly range: AiImportLineRange;
  /** The imported scene that name means, when it means exactly one. */
  readonly sceneId: string | null;
}

export interface AiImportThreadCandidate {
  readonly id: string;
  readonly name: string;
  /** The author's own text, saved as the description. */
  readonly sources: readonly AiImportLineRange[];
  readonly steps: readonly AiImportThreadStep[];
}

/** A passage the material quotes from the prose. */
export interface AiImportQuote {
  readonly text: string;
  /** The scene that has it, when the imported prose has it exactly once. */
  readonly sceneId: string | null;
}

export interface AiImportForeshadowCandidate {
  readonly id: string;
  readonly title: string;
  /** The author's own text, saved as the memo. */
  readonly sources: readonly AiImportLineRange[];
  readonly setup: AiImportQuote | null;
  readonly payoff: AiImportQuote | null;
}

export interface AiImportCandidates {
  readonly threads: readonly AiImportThreadCandidate[];
  readonly foreshadows: readonly AiImportForeshadowCandidate[];
  readonly tree: readonly AiImportTreeItem[];
  readonly codex: readonly AiImportCodexCandidate[];
  readonly notes: readonly AiImportTextCandidate[];
  readonly snippets: readonly AiImportTextCandidate[];
}
