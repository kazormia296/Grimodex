import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { aiAuthorshipAttrs } from "@/features/attribution/aiAuthorship";
import type { AuthorshipAttributes } from "@/features/attribution/AuthorshipMark";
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

/**
 * The author's characters as an editor document. Only blank lines at the two
 * edges are dropped. Markdown keeps its formatting through the same bridge as
 * the Markdown import.
 */
export function originalContent(
  lines: readonly string[],
  format: AiImportFormat,
): string {
  const rows = trimBlankEdges(lines);
  if (rows.length === 0) return "{}";
  const doc =
    format === "markdown"
      ? (markdownToPmJson(rows.join("\n")) as unknown as PmNode)
      : plainDoc(rows);
  return JSON.stringify(markText(doc, unknownAttrs()));
}

/** A Codex summary in its stored form, marked as written by the AI. */
export function aiSummaryDoc(text: string, model: string | null): string {
  return JSON.stringify(
    markText(plainDoc(text.split("\n")), aiAuthorshipAttrs({ model })),
  );
}
