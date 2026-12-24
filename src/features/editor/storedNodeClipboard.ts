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

// 直近の切り取り・コピーと、直近のドラッグの、上の node を含む範囲。
// この window の中だけで持つ。ドラッグは clipboard を変えないので分ける。
let copied: unknown = null;
let dragged: unknown = null;
let fromDrag = false;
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
  return body.innerHTML.trim();
}

/**
 * clipboard の HTML が覚えている範囲の書き出しと一致すれば、その範囲を返す。
 * 一致しない HTML は外から来たものとして扱う。HTML の中身は挿入に使わない。
 */
function ownSlice(html: string, view: EditorView): Slice | null {
  comparing = true;
  try {
    for (const json of [copied, dragged]) {
      if (!json) continue;
      try {
        const slice = Slice.fromJSON(view.state.schema, json);
        const written = view.serializeForClipboard(slice).dom.innerHTML;
        if (bodyHtml(written) === bodyHtml(html)) return slice;
      } catch {
        // この schema にない node を含む範囲は使わない。
      }
    }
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
    // 前の貼り付けの途中の値は、次の操作の入口で捨てる。
    const discard = () => {
      pending = null;
      return false;
    };
    const copyFrom = (drag: boolean) => () => {
      fromDrag = drag;
      return false;
    };
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            copy: copyFrom(false),
            cut: copyFrom(false),
            dragstart: copyFrom(true),
            paste: discard,
            drop: discard,
          },
          transformCopied(slice, view) {
            if (comparing) return slice;
            const json = hasStoredNode(slice) ? slice.toJSON() : null;
            if (fromDrag) dragged = json;
            else copied = json;
            // 書き出す形を、覚えた範囲を読み直した時の形にそろえる。
            return json ? Slice.fromJSON(view.state.schema, json) : slice;
          },
          transformPastedHTML(html, view) {
            pending = ownSlice(html, view);
            return html;
          },
          transformPasted(slice, _view, plain) {
            const own = plain ? null : pending;
            pending = null;
            return own ?? slice;
          },
        },
      }),
    ];
  },
});
