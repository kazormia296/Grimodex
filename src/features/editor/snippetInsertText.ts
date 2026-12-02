/**
 * 断片の保存された本文を、本文（中央のエディタ）へ入れる文字にする。
 *
 * 保存形式は 3 つ混在する（JSON の doc・平文・人が詳細欄で保存した HTML）。読み方は
 * `readStoredBody`（詳細欄・ごみ箱と同じ）。「読めない」の判定も詳細欄の `readDetailContent`
 * と同じ規則（`readCheckedStoredBody`。中央の schema で行い、起動時 graph に詳細欄の部品を
 * 入れない）で、詳細欄が開けない本文は挿入もしない。
 *
 * 文字は段落と hardBreak を "\n" で区切った行の並び（`textBetween("\n")` と同じ形）。
 * ruby は base、mention は @名。書式と ruby の annotation は落ちる。共有の
 * `extractPlainText`（空白を畳んだ 1 行）とは別で、複数段落を 1 行にしない。
 */
import type { JSONContent } from "@tiptap/core";
import {
  centralSchema,
  readCheckedStoredBody,
  storedBodyLeafText,
} from "@/features/editor/document/readStoredBody";
import {
  computeAttributedSegments,
  type AttributedSegment,
} from "@/features/snippets/snippetDiff";

type JsonNode = {
  type?: unknown;
  text?: unknown;
  attrs?: unknown;
  content?: unknown;
};

const isNode = (value: unknown): value is JsonNode =>
  typeof value === "object" && value !== null;

// schema に無い node の中身が、段落の文字なのか入れ物なのかを見分ける手がかり。
const INLINE_TYPES = new Set(["text", "hardBreak", "ruby", "mention"]);

/**
 * doc の JSON を、schema（nodeFromJSON）に頼らず、例外を出さずに文字にする。schema に無い
 * node／mark があっても、持っている文字は拾う。規則は `textBetween("\n", leaf)` と同じ：
 * 文字を持つ block（textblock）の前に、最初の 1 つを除いて "\n" を置く。
 */
export function docJsonText(doc: JSONContent): string {
  let text = "";
  let first = true;
  const walk = (node: unknown): void => {
    if (!isNode(node)) return;
    const type = typeof node.type === "string" ? node.type : "";
    if (type === "text") {
      if (typeof node.text === "string") text += node.text;
      return;
    }
    const children = Array.isArray(node.content)
      ? node.content.filter(isNode)
      : [];
    const known = centralSchema().nodes[type];
    const textblock = known
      ? known.isTextblock
      : children.some((child) => INLINE_TYPES.has(String(child.type)));
    if (textblock) {
      if (first) first = false;
      else text += "\n";
    }
    if (children.length === 0) {
      text += storedBodyLeafText(
        type,
        isNode(node.attrs) ? (node.attrs as Record<string, unknown>) : null,
      );
      return;
    }
    children.forEach(walk);
  };
  walk(doc);
  return text;
}

/** 挿入する文字。空の本文は ""。読めない本文は null。 */
export function snippetInsertText(
  raw: string | null | undefined,
): string | null {
  try {
    const read = readCheckedStoredBody(raw);
    if (!read.readable) return null;
    return read.content ? docJsonText(read.content) : "";
  } catch {
    return null;
  }
}

/** picker の preview と検索の文字。行を空白で結んだ 1 行。読めない本文は ""。 */
export function snippetOneLine(raw: string | null | undefined): string {
  return (snippetInsertText(raw) ?? "")
    .split("\n")
    .filter((line) => line !== "")
    .join(" ");
}

/**
 * 挿入する文字を、帰属ごとの segment にする。AI の断片で原本があれば、原本と現在を同じ読みの
 * 文字にしてから比べ、編集した所だけ human にする（原本が読めなければ比べず、全体を source）。
 * 読めない本文は "unreadable"、文字が 1 つも無ければ "empty"。
 */
export function snippetInsertSegments(
  content: string,
  source: AttributedSegment["source"],
  originalContent: string | null,
): AttributedSegment[] | "unreadable" | "empty" {
  const text = snippetInsertText(content);
  if (text === null) return "unreadable";
  if (text.replace(/\n/g, "") === "") return "empty";
  const original =
    source === "ai" && originalContent != null
      ? snippetInsertText(originalContent)
      : null;
  return original === null
    ? [{ text, source }]
    : computeAttributedSegments(original, text);
}
