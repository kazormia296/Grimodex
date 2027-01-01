import { Node, mergeAttributes, type RawCommands } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "prosemirror-model";

/**
 * Extract text from a ProseMirror document, including ruby base characters.
 * Unlike `doc.textContent`, atom ruby nodes are visited and their `base`
 * attribute is included in the output string.
 *
 * Block boundaries are emitted as "\n" so that adjacent paragraphs do not
 * collide in the codex matcher's char-class boundary check (otherwise
 * `<p>a</p><p>hoge</p>` becomes `"ahoge"` and the latin-latin neighbour
 * suppresses both matches). The CodexHighlightPlugin's flat→PM index
 * mapping must mirror this — see `mapMatchesToDecorations`.
 */
export function getDocText(doc: ProseMirrorNode): string {
  let text = "";
  let firstBlock = true;
  doc.descendants((node) => {
    if (node.type.name === "ruby") {
      text += (node.attrs.base as string) ?? "";
      return false;
    }
    if (node.isText) {
      text += node.text ?? "";
      return;
    }
    if (node.isBlock) {
      if (!firstBlock) text += "\n";
      firstBlock = false;
    }
  });
  return text;
}

/**
 * 範囲の平文。ルビは親文字（attrs.base）で表す。textBetween は既定ではルビの原子を
 * 空にするため、そのまま使うと親文字が消え、振り直しや断片の保存で本文が欠ける。
 */
export function textBetweenWithRubyBase(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): string {
  return doc.textBetween(from, to, undefined, (node) => {
    if (node.type.name === "ruby") return (node.attrs.base as string) ?? "";
    return node.type.spec.leafText?.(node) ?? "";
  });
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    ruby: {
      /** Insert a ruby (furigana) annotation. */
      setRuby: (base: string, annotation: string) => ReturnType;
    };
  }
}

export const RubyNode = Node.create({
  name: "ruby",
  group: "inline",
  inline: true,
  atom: true,

  addAttributes() {
    return {
      base: {
        default: "",
      },
      annotation: {
        default: "",
      },
    };
  },

  addCommands() {
    return {
      setRuby:
        (base: string, annotation: string) =>
        ({ chain, state }) => {
          // 範囲を振り直しても、選択の出どころの印（authorship）を残す。範囲の最初の文字の
          // 印を、PM の既定の継承と同じく使う。空の選択では印を継がない（従来どおり）。
          const { selection } = state;
          const inherited = selection.empty
            ? []
            : (selection.$from.marksAcross(selection.$to) ?? []);
          return chain()
            .insertContent({
              type: this.name,
              attrs: { base, annotation },
              marks: inherited.map((mark) => mark.toJSON()),
            })
            .run();
        },
    } as Partial<RawCommands>;
  },

  parseHTML() {
    return [
      {
        tag: "ruby[data-base]",
        getAttrs(node) {
          const el = node as HTMLElement;
          return {
            base: el.getAttribute("data-base"),
            annotation: el.getAttribute("data-annotation"),
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "ruby",
      mergeAttributes(HTMLAttributes, {
        "data-base": node.attrs.base,
        "data-annotation": node.attrs.annotation,
      }),
      node.attrs.base as string,
      ["rp", {}, "("],
      ["rt", {}, node.attrs.annotation as string],
      ["rp", {}, ")"],
    ];
  },

  /**
   * カスタム NodeView: display:inline-block の wrapper span でルビをラップする。
   *
   * ProseMirror はカスタム NodeView の DOM に contenteditable 属性を自動付与しない
   * (viewdesc.ts:708-709 は renderHTML 経由の DOM にのみ適用)。
   * wrapper を display:inline-block にすることで、ブラウザは画像と同様に
   * atom を原子的にスキップし、End/Home/矢印キーのナビゲーション問題を回避する。
   */
  addNodeView() {
    return ({ node }: { node: ProseMirrorNode }) => {
      const dom = document.createElement("span");
      dom.classList.add("ruby-atom");
      dom.contentEditable = "false";

      const ruby = document.createElement("ruby");
      ruby.setAttribute("data-base", node.attrs.base as string);
      ruby.setAttribute("data-annotation", node.attrs.annotation as string);

      const baseText = document.createTextNode(node.attrs.base as string);
      ruby.appendChild(baseText);

      const rp1 = document.createElement("rp");
      rp1.textContent = "(";
      ruby.appendChild(rp1);

      const rt = document.createElement("rt");
      rt.textContent = node.attrs.annotation as string;
      ruby.appendChild(rt);

      const rp2 = document.createElement("rp");
      rp2.textContent = ")";
      ruby.appendChild(rp2);

      dom.appendChild(ruby);

      return {
        dom,
        ignoreMutation: () => true,
        selectNode() {
          dom.classList.add("ProseMirror-selectednode");
        },
        deselectNode() {
          dom.classList.remove("ProseMirror-selectednode");
        },
        update(updatedNode: ProseMirrorNode) {
          if (updatedNode.type.name !== "ruby") return false;
          ruby.setAttribute("data-base", updatedNode.attrs.base as string);
          ruby.setAttribute(
            "data-annotation",
            updatedNode.attrs.annotation as string,
          );
          baseText.textContent = updatedNode.attrs.base as string;
          rt.textContent = updatedNode.attrs.annotation as string;
          return true;
        },
      };
    };
  },
});
