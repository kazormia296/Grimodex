import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { aiAuthorshipAttrs } from "@/features/attribution/aiAuthorship";
import type { AuthorshipAttributes } from "@/features/attribution/AuthorshipMark";
import { readCheckedStoredBody } from "@/features/editor/document/readStoredBody";
import type { AiImportFormat } from "./aiImportTypes";

interface PmNode {
  type: string;
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  content?: PmNode[];
}

/** Who wrote an imported file is not known, so it is not counted as human. */
function unknownAttrs(): Partial<AuthorshipAttributes> {
  return {
    source: "unknown",
    timestamp: new Date().toISOString(),
    model: null,
    chatMessageId: null,
  };
}

function markText(node: PmNode, attrs: Partial<AuthorshipAttributes>): PmNode {
  if (node.type === "text") {
    return {
      ...node,
      marks: [...(node.marks ?? []), { type: "authorship", attrs }],
    };
  }
  return node.content
    ? { ...node, content: node.content.map((child) => markText(child, attrs)) }
    : node;
}

function trimBlankEdges(lines: readonly string[]): string[] {
  const rows = [...lines];
  while (rows.length > 0 && !rows[0]!.trim()) rows.shift();
  while (rows.length > 0 && !rows.at(-1)!.trim()) rows.pop();
  return rows;
}

/** One paragraph per line; a blank line stays as an empty paragraph. */
function plainDoc(lines: readonly string[]): PmNode {
  return {
    type: "doc",
    content: lines.map((line) =>
      line
        ? { type: "paragraph", content: [{ type: "text", text: line }] }
        : { type: "paragraph" },
    ),
  };
}

/** Tags that only format; everything else in angle brackets is kept as text. */
const FORMATTING_TAG =
  /<\/?(?:b|br|del|div|em|i|p|rp|rt|ruby|s|span|strong|sub|sup|u)\b[^<>]*>/giu;

function countLetters(text: string, counts: Map<string, number>, by: number) {
  for (const letter of text.match(/[\p{L}\p{N}]/gu) ?? []) {
    counts.set(letter, (counts.get(letter) ?? 0) + by);
  }
}

const LIST_NUMBER = /^[\s>]*(\d+)[.)]\s/u;

/** A list counts up by one, so any other numbering would be changed. */
function renumbers(rows: readonly string[]): boolean {
  let previous: number | null = null;
  for (const row of rows) {
    const number = LIST_NUMBER.exec(row)?.[1];
    if (number === undefined) {
      // Blank and indented rows can sit inside one list.
      if (/^\S/u.test(row)) previous = null;
      continue;
    }
    const value = Number(number);
    if (previous !== null && value !== previous + 1 && value !== 1) return true;
    previous = value;
  }
  return false;
}

/**
 * The formatted document, or null when Markdown would hide some of the
 * author's letters (a comment, a reference definition, an unknown tag) turn an
 * indented paragraph into code, or renumber a list. The text then stays exactly as written.
 */
function markdownDoc(rows: readonly string[]): PmNode | null {
  const source = rows.join("\n");
  const doc = markdownToPmJson(source) as unknown as PmNode;
  const counts = new Map<string, number>();
  const fenced = /^\s*(?:```|~~~)/mu.test(source);
  let indentedCode = false;
  const attrs = (values: Record<string, unknown> | undefined): void => {
    for (const value of Object.values(values ?? {})) {
      if (typeof value === "string") countLetters(value, counts, 1);
    }
  };
  const visit = (node: PmNode & { attrs?: Record<string, unknown> }): void => {
    if (node.type === "codeBlock" && !fenced) indentedCode = true;
    countLetters(node.text ?? "", counts, 1);
    attrs(node.attrs);
    node.marks?.forEach((mark) => attrs(mark.attrs));
    node.content?.forEach(visit);
  };
  visit(doc);
  if (indentedCode || renumbers(rows)) return null;
  const written = source
    .replace(FORMATTING_TAG, "")
    .replace(/&#?\w+;/gu, "")
    // List numbers are drawn by the list, not stored as text.
    .replace(/^[\s>]*\d+[.)]\s/gmu, "");
  countLetters(written, counts, -1);
  return [...counts.values()].some((count) => count < 0) ? null : doc;
}

/**
 * The author's characters as an editor document. Only blank lines at the two
 * edges are dropped. Markdown keeps its formatting through the same bridge as
 * the Markdown import. The `detail` editors (Codex, snippets) have no images or
 * open task boxes, and cannot open a body with one: there the text stays as
 * written.
 */
export function originalContent(
  lines: readonly string[],
  format: AiImportFormat,
  editor: "scene" | "detail" = "scene",
): string {
  const rows = trimBlankEdges(lines);
  if (rows.length === 0) return "{}";
  const stored = (doc: PmNode): string =>
    JSON.stringify(markText(doc, unknownAttrs()));
  const formatted = format === "markdown" && markdownDoc(rows);
  if (formatted) {
    const content = stored(formatted);
    if (editor === "scene" || readCheckedStoredBody(content).readable) {
      return content;
    }
  }
  return stored(plainDoc(rows));
}

/** A Codex summary in its stored form, marked as written by the AI. */
export function aiSummaryDoc(text: string, model: string | null): string {
  return JSON.stringify(
    markText(plainDoc(text.split("\n")), aiAuthorshipAttrs({ model })),
  );
}
