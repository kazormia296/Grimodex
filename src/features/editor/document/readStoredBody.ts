/**
 * 断片・年表の詳細・Codex の本文の読み方。中央・詳細欄・小さい欄で同じにする
 * （場面は使わない）。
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
import { tiptapContentFromDb } from "@/lib/prosemirror";

/** schema の最上位に来る node の開きタグ。node を足したら試験が不足を知らせる。 */
const STORED_HTML_START =
  /^<(?:p|h[1-6]|blockquote|ul|ol|pre|table|div|hr)[ \t\r\n\f/>]/;

export const isStoredHtml = (text: string): boolean =>
  STORED_HTML_START.test(text);

let schema: Schema | null = null;
export const centralSchema = () =>
  (schema ??= getSchema(getEditorExtensions()));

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

function plainTextDocument(text: string): JSONContent {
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
): JSONContent | "" {
  const content = tiptapContentFromDb(raw);
  if (typeof content !== "string") {
    // 「{」で始まる JSON でも doc でなければ平文（AI の返事を保存した断片など）。
    return content.type === "doc"
      ? (content as JSONContent)
      : plainTextDocument(raw!);
  }
  if (!content) return "";
  if (!isStoredHtml(content)) return plainTextDocument(content);
  // 保存形式は文字の空白と改行をそのまま持つ。詰めて読むと、開き直した時に半角の
  // 字下げや連続する空白が落ちる（段落の中の改行は hardBreak になる）。
  return createDocument(content, centralSchema(), {
    preserveWhitespace: true,
  }).toJSON() as JSONContent;
}
