import type { JSONContent } from "@tiptap/core";
import { currentCodexMentionResolver } from "@/features/codex/mentionNameResolver";
import {
  isStoredHtml,
  readStoredBody,
} from "@/features/editor/document/readStoredBody";
import { tiptapContentFromDb } from "@/lib/prosemirror";

/** 表示名は CodexMentionExtension と同じ順で引くが、名前の代わりに ID は出さない。 */
function createMentionText() {
  let resolve: ReturnType<typeof currentCodexMentionResolver> | undefined;
  return (attrs: Record<string, unknown> = {}) => {
    const { id, label, kind } = attrs;
    let name = typeof label === "string" ? label : "";
    if ((kind ?? "codex") === "codex" && typeof id === "string" && id) {
      resolve ??= currentCodexMentionResolver();
      name = resolve(id, name);
    }
    return name.trim() && name !== id ? `@${name}` : "";
  };
}

const inline = new Set(["text", "hardBreak", "ruby", "mention"]);

/** コピー・地図 JSON では、表示と違い、開きタグだけの平文を HTML として補完しない。 */
export function exportStoredSnippetText(raw: string): string {
  if (isStoredHtml(raw)) {
    // エディタの保存形は先頭の block が閉じ、末尾も block で終わる。hr は空要素。
    const tag = /^<(\w+)/.exec(raw)![1];
    if (tag !== "hr" && !raw.includes(`</${tag}>`)) return raw;
    if (
      !/(?:<\/(?:p|h[1-6]|blockquote|ul|ol|pre|table|div)>|<hr\b[^<>]*>)\s*$/.test(
        raw,
      )
    ) {
      return raw;
    }
  }
  return exportPlainText(raw);
}

/** 断片の本文を平文にする（コピー・札・ドラッグ・地図）。平文は改行コードも変えず、保存 HTML と doc だけを変換する。 */
export function exportPlainText(raw: string, liveDoc?: JSONContent): string {
  const doc =
    liveDoc ??
    (isStoredHtml(raw) ? readStoredBody(raw) : tiptapContentFromDb(raw));
  if (typeof doc === "string") return doc;
  if (doc.type !== "doc") return raw;

  const mention = createMentionText();
  const parts: string[] = [];
  const stack: JSONContent[] = [doc];
  let firstBlock = true;
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node.type !== "string" || !node.type) return raw;
    const { type, attrs, text, content } = node;
    if (type === "text") {
      if (typeof text !== "string" || content !== undefined) return raw;
      parts.push(text);
      continue;
    }
    if (text !== undefined) return raw;
    if (content !== undefined && !Array.isArray(content)) return raw;
    if (type === "hardBreak") parts.push("\n");
    else if (type === "ruby" && typeof attrs?.base === "string")
      parts.push(attrs.base);
    else if (type === "mention") parts.push(mention(attrs ?? {}));

    // 表や引用などの入れ物ではなく、文字を持つ block の間だけを区切る。
    const children = content ?? [];
    if (
      type === "paragraph" ||
      type === "heading" ||
      type === "codeBlock" ||
      children.some((child) => inline.has(child?.type ?? ""))
    ) {
      if (!firstBlock) parts.push("\n");
      firstBlock = false;
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return parts.join("").replace(/^[\r\n]+|[\r\n]+$/g, "");
}
