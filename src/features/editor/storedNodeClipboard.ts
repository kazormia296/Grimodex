import { Extension } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { Slice } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

// 保存済みの場面の JSON 用。打鍵、HTML/Markdown の貼り付け、挿入操作は増やさない。
export const storedNode = {
  parseHTML: () => [],
  addInputRules: () => [],
  addCommands: () => ({}),
  addStorage: () => ({ markdown: { parse: {} } }),
};
/** 本文の inline の画像。未配置ビートの欄も同じ型を使う。 */
export const StoredImage = Image.extend(storedNode).configure({
  inline: true,
  allowBase64: true,
});

// HTML から読まない node。切り取り・コピーは、覚えている内容をそのまま貼る。
const STORED_NODES = new Set(["taskList", "taskItem", "image"]);

/** 直近に切り取り・コピーした、上の node を含む範囲。この window の中だけで持つ。 */
let copied: unknown = null;
let comparing = false;

function hasStoredNode(slice: Slice): boolean {
  let found = false;
  slice.content.descendants((node) => {
    found ||= STORED_NODES.has(node.type.name);
    return !found;
  });
  return found;
}

/** OS の clipboard が足す meta と comment を除いた本文の HTML。 */
function bodyHtml(html: string): string {
  const { body } = new DOMParser().parseFromString(html, "text/html");
  const comments = document.createTreeWalker(body, NodeFilter.SHOW_COMMENT);
  const found: Node[] = [];
  while (comments.nextNode()) found.push(comments.currentNode);
  for (const comment of found) comment.parentNode?.removeChild(comment);
  return body.innerHTML;
}

/**
 * clipboard の HTML が覚えている範囲の書き出しと一致すれば、その範囲を返す。
 * 一致しない HTML は外から来たものとして扱う。HTML の中身は挿入に使わない。
 */
function ownSlice(html: string, view: EditorView): Slice | null {
  if (!copied) return null;
  comparing = true;
  try {
    const slice = Slice.fromJSON(view.state.schema, copied);
    const written = view.serializeForClipboard(slice).dom.innerHTML;
    return bodyHtml(written) === bodyHtml(html) ? slice : null;
  } catch {
    return null;
  } finally {
    comparing = false;
  }
}

export const StoredNodeClipboard = Extension.create({
  name: "storedNodeClipboard",
  // 他の貼り付けの変換（伏線の印を外すなど）より先に置き換える。
  priority: 1000,
  addProseMirrorPlugins() {
    let pending: Slice | null = null;
    return [
      new Plugin({
        props: {
          transformCopied(slice) {
            if (!comparing)
              copied = hasStoredNode(slice) ? slice.toJSON() : null;
            return slice;
          },
          transformPastedHTML(html, view) {
            pending = ownSlice(html, view);
            return html;
          },
          transformPasted(slice) {
            const own = pending;
            pending = null;
            return own ?? slice;
          },
        },
      }),
    ];
  },
});
