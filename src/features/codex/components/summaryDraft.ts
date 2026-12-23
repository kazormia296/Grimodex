import type { JSONContent } from "@tiptap/core";
import { summaryLF } from "@/../electron/shared/summaryDocument";

/** 正規形の文書か空文字。安全に編集できない保存値は生値のまま持つ。 */
export type SummaryDraft = string;

function parseSummaryDoc(value: string): JSONContent | null {
  try {
    const node = JSON.parse(
      value,
      (key, v: unknown, context?: { source?: string }) => {
        // 小数・指数表記が整数に丸められても、元の数値表記で判定する。
        if (
          key === "originalLength" &&
          typeof v === "number" &&
          context?.source !== String(v)
        )
          return false;
        return v;
      },
    );
    return node?.type === "doc" ? node : null;
  } catch {
    return null;
  }
}

const scalarText = (value: string) => value.replace(/\p{Cs}/gu, "�");
const paragraph = (content: JSONContent[]): JSONContent =>
  content.length ? { type: "paragraph", content } : { type: "paragraph" };

export function summaryDraftFromPlain(text: string): SummaryDraft {
  if (!text) return "";
  const content = summaryLF(scalarText(text))
    .split("\n")
    .map((line) => paragraph(line ? [{ type: "text", text: line }] : []));
  return JSON.stringify({ type: "doc", content });
}

const stringKeys = [
  "timestamp",
  "model",
  "chatMessageId",
  "traceId",
  "toolName",
  "toolVersion",
];
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validNode(node: JSONContent, type: string) {
  return (
    node?.type === type &&
    Object.keys(node).every(
      (k) =>
        ["type", "content", "marks", "attrs"].includes(k) ||
        (type === "text" && k === "text"),
    ) &&
    (node.attrs === undefined ||
      (object(node.attrs) && !Object.keys(node.attrs).length)) &&
    (node.content === undefined ||
      (Array.isArray(node.content) &&
        (type === "doc" || type === "paragraph" || !node.content.length))) &&
    (node.marks === undefined ||
      (Array.isArray(node.marks) &&
        node.marks.length <= (type === "text" ? 1 : 0)))
  );
}

function authorship(
  mark: NonNullable<JSONContent["marks"]>[number],
  editor: boolean,
) {
  const a = mark?.attrs;
  if (
    mark?.type !== "authorship" ||
    Object.keys(mark).some((k) => k !== "type" && k !== "attrs") ||
    !object(a) ||
    typeof a.source !== "string" ||
    !["human", "ai", "unknown"].includes(a.source) ||
    Object.keys(a).some(
      (k) =>
        !["source", ...stringKeys, "manualOverride", "originalLength"].includes(
          k,
        ) && !(editor && k === "summaryManual"),
    ) ||
    (a.manualOverride !== undefined && typeof a.manualOverride !== "boolean") ||
    (a.originalLength != null && !Number.isSafeInteger(a.originalLength))
  )
    return null;
  const attrs: Record<string, unknown> = { source: a.source };
  for (const key of stringKeys) {
    if (a[key] != null && typeof a[key] !== "string") return null;
    attrs[key] = a[key] == null ? null : scalarText(a[key]);
  }
  attrs.manualOverride =
    (editor ? a.summaryManual : undefined) ?? a.manualOverride ?? false;
  attrs.originalLength = a.originalLength ?? null;
  return [{ type: "authorship", attrs }];
}

function canonical(doc: JSONContent, editor = false): SummaryDraft | null {
  if (!validNode(doc, "doc")) return null;
  const content: JSONContent[] = [];
  for (const block of doc.content ?? []) {
    if (!validNode(block, "paragraph")) return null;
    const line: JSONContent[] = [];
    // 直前の CR と次の LF（段落境界や hardBreak も含む）は一つの改行。
    let cr = false;
    for (const node of block.content ?? []) {
      if (validNode(node, "hardBreak")) {
        if (!cr) line.push({ type: "hardBreak" });
        cr = false;
        continue;
      }
      if (!validNode(node, "text") || typeof node.text !== "string")
        return null;
      const marks = node.marks?.length
        ? authorship(node.marks[0], editor)
        : undefined;
      if (marks === null) return null;
      if (!node.text) continue;
      const value: string = cr ? node.text.replace(/^\n/, "") : node.text;
      cr = value.endsWith("\r");
      for (const [i, text] of summaryLF(value).split("\n").entries()) {
        if (i) line.push({ type: "hardBreak" });
        if (!text) continue;
        const last = line.at(-1);
        if (
          last?.type === "text" &&
          JSON.stringify(last.marks) === JSON.stringify(marks)
        )
          last.text += text;
        else {
          // 一文字に二つの異なる出典がかかる場合は編集しない。
          if (
            last?.text &&
            /[\ud800-\udbff]$/.test(last.text) &&
            /^[\udc00-\udfff]/.test(text)
          )
            return null;
          line.push({ type: "text", text, ...(marks && { marks }) });
        }
      }
    }
    for (const node of line) if (node.text) node.text = scalarText(node.text);
    if (cr && content.length + 1 < doc.content!.length) line.pop();
    content.push(paragraph(line));
  }
  if (content.length <= 1 && !content[0]?.content) return "";
  return JSON.stringify({ type: "doc", content });
}

export function summaryDraftFromStored(
  stored: string | null | undefined,
): SummaryDraft {
  if (!stored) return "";
  const doc = parseSummaryDoc(stored);
  return doc ? (canonical(doc) ?? stored) : summaryDraftFromPlain(stored);
}

export function isEditableSummaryDraft(draft: SummaryDraft): boolean {
  if (!draft) return true;
  const doc = parseSummaryDoc(draft);
  return doc !== null && canonical(doc) === draft;
}

export function summaryEditorDoc(draft: SummaryDraft): JSONContent {
  if (!draft) return { type: "doc", content: [paragraph([])] };
  const doc: JSONContent = JSON.parse(draft);
  for (const block of doc.content!)
    for (const node of block.content ?? []) {
      const attrs = node.marks?.[0]?.attrs;
      if (attrs) {
        attrs.summaryManual = attrs.manualOverride;
        attrs.manualOverride = false;
      }
    }
  return doc;
}

export function summaryDraftFromEditor(doc: JSONContent): SummaryDraft {
  const draft = canonical(doc, true);
  if (draft === null) throw new Error("Invalid summary document");
  return draft;
}
