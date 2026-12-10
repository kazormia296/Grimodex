import { getSchema } from "@tiptap/core";
import type { Node, Schema } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import {
  isSummaryDocument,
  summaryDocFromPlain,
  summaryPlain,
} from "@/../electron/shared/summaryDocument";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";

export const phaseSummaryExtensions = [
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    dropcursor: false,
    gapcursor: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    underline: false,
    trailingNode: false,
  }),
  AuthorshipMark,
];

let schema: Schema | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 既定の属性は足されてよいが、読み込みで元の文字や属性が落ちたら編集しない。
function retainsInput(input: unknown, output: unknown): boolean {
  if (input === output) return true;
  if (Array.isArray(input)) {
    return (
      Array.isArray(output) &&
      input.length === output.length &&
      input.every((value, index) => retainsInput(value, output[index]))
    );
  }
  if (!isRecord(input) || !isRecord(output)) return false;
  return Object.entries(input).every(([key, value]) => {
    if (Object.hasOwn(output, key)) return retainsInput(value, output[key]);
    return (
      typeof input.type === "string" &&
      (key === "content" || key === "marks") &&
      Array.isArray(value) &&
      value.length === 0
    );
  });
}

export function readPhaseSummary(raw: string): Node | null {
  try {
    const json: unknown = JSON.parse(
      isSummaryDocument(raw) ? raw : summaryDocFromPlain(raw),
    );
    schema ??= getSchema(phaseSummaryExtensions);
    const doc = schema.nodeFromJSON(json);
    doc.check();
    return retainsInput(json, doc.toJSON()) ? doc : null;
  } catch {
    return null;
  }
}

export function samePhaseSummary(a: string | null, b: string | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const left = readPhaseSummary(a);
  const right = readPhaseSummary(b);
  if (!left || !right) return false;
  const hasMark = (doc: Node) =>
    doc.rangeHasMark(0, doc.content.size, doc.type.schema.marks.authorship);
  return hasMark(left) || hasMark(right)
    ? left.eq(right)
    : summaryPlain(a) === summaryPlain(b);
}

export function trimPhaseSummary(raw: string): string | null {
  const doc = readPhaseSummary(raw);
  if (!doc) return null;
  let from: number | undefined;
  let to = 0;
  // 最初と最後の非空白文字で切る。内側の段落・改行・mark は触らない。
  doc.descendants((node, pos) => {
    const text = node.text;
    if (!text?.trim()) return;
    from ??= pos + text.length - text.trimStart().length;
    to = pos + text.trimEnd().length;
  });
  return from === undefined ? "" : JSON.stringify(doc.cut(from, to).toJSON());
}
