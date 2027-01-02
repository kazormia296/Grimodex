/**
 * 断片・年表の詳細・Codex の本文の既定の読み方（場面は使わない）。
 * 断片の編集・照合では、保存形でないタグ例を平文として扱う。
 *
 * - ProseMirror の doc の JSON はそのまま
 * - 保存済みの HTML（先頭が block の開きタグ）は中央の schema の HTML
 * - それ以外は平文。行ごとの段落にして、文字をそのまま持つ
 *
 * 文字列のまま editor に渡すと Markdown として読まれ、「[注]: …」の行が消えて
 * 単独の改行がまとまるので、空でない本文は必ず JSON にして返す。
 */
import { createDocument, getSchema, type JSONContent } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { getEditorExtensions } from "@/features/editor/extensions";
import { tiptapContentFromDb } from "@/lib/tiptapContent";
import type { EditorDocumentIdentity } from "./types";

/** schema の最上位に来る node の開きタグ。node を足したら試験が不足を知らせる。 */
const STORED_HTML_START =
  /^<(?:p|h[1-6]|blockquote|ul|ol|pre|table|div|hr)[ \t\r\n\f/>]/;

export const isStoredHtml = (text: string): boolean =>
  STORED_HTML_START.test(text);

/** 断片の編集・照合と書き出しでは、先頭が block でも保存形でないタグ例は平文にする。 */
export function isPlainSnippetWithBlockStart(raw: string): boolean {
  if (!isStoredHtml(raw)) return false;
  // 保存形は先頭の block が閉じ、末尾も block で終わる。hr は空要素。
  const tag = /^<(\w+)/.exec(raw)![1];
  if (tag !== "hr" && !raw.includes(`</${tag}>`)) return true;
  return !/(?:<\/(?:p|h[1-6]|blockquote|ul|ol|pre|table|div)>|<hr\b[^<>]*>)\s*$/.test(
    raw,
  );
}

let schema: Schema | null = null;
export const centralSchema = () =>
  (schema ??= getSchema(getEditorExtensions({ scene: false })));

/**
 * 本文の文字にした時の、leaf node の文字。断片の文字（ごみ箱・本文への挿入）が同じ読みを
 * 使う。hardBreak は行の区切り、ruby は base だけ（annotation は落ちる）、mention は @名。
 */
export function storedBodyLeafText(
  type: string,
  attrs: Record<string, unknown> | null | undefined,
): string {
  switch (type) {
    case "hardBreak":
      return "\n";
    case "ruby":
      return String(attrs?.base ?? "");
    case "mention":
      return `@${attrs?.label ?? attrs?.id}`;
    default:
      return "";
  }
}

export function plainTextDocument(text: string): JSONContent {
  return {
    type: "doc",
    content: text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) =>
        line
          ? { type: "paragraph", content: [{ type: "text", text: line }] }
          : { type: "paragraph" },
      ),
  };
}

/** "" は空の本文。 */
export function readStoredBody(
  raw: string | null | undefined,
  kind?: EditorDocumentIdentity["kind"],
): JSONContent | "" {
  const content = tiptapContentFromDb(raw);
  if (typeof content !== "string") {
    // 「{」で始まる JSON でも doc でなければ平文（AI の返事を保存した断片など）。
    return content.type === "doc"
      ? (content as JSONContent)
      : plainTextDocument(raw!);
  }
  if (!content) return "";
  if (
    !isStoredHtml(content) ||
    (kind === "snippet" && isPlainSnippetWithBlockStart(content))
  ) {
    return plainTextDocument(content);
  }
  // 保存形式は文字の空白と改行をそのまま持つ。詰めて読むと、開き直した時に半角の
  // 字下げや連続する空白が落ちる（段落の中の改行は hardBreak になる）。
  return createDocument(content, centralSchema(), {
    preserveWhitespace: true,
  }).toJSON() as JSONContent;
}

export type CheckedStoredBody =
  /** content の "" は空の本文。 */
  { readable: true; content: JSONContent | "" } | { readable: false };

/**
 * `readStoredBody` に「読めるか」の判定を足したもの。doc の JSON は中央の schema で確かめる
 * （TipTap は schema に合わない JSON を警告だけで空の文書にする）。判定は詳細欄の
 * `readDetailContent` と同じ：型が schema に無い・並びが不正なら読めない。中身の無い
 * doc は、これまでどおり空の本文として読める。doc でない文字列は `readStoredBody` の読み方。
 * 詳細欄の schema は中央と同じ node・mark・属性（試験が固定する）なので、詳細欄の部品を
 * 起動時 graph に入れずに、同じ結果になる。
 */
export function readCheckedStoredBody(
  raw: string | null | undefined,
): CheckedStoredBody {
  const content = tiptapContentFromDb(raw);
  if (typeof content === "string" || content.type !== "doc") {
    return { readable: true, content: readStoredBody(raw) };
  }
  try {
    const node = centralSchema().nodeFromJSON(content);
    if (node.type !== centralSchema().topNodeType) return { readable: false };
    if (node.childCount > 0) node.check();
    return { readable: true, content: content as JSONContent };
  } catch {
    return { readable: false };
  }
}
