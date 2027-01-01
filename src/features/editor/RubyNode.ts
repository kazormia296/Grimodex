import { Node, mergeAttributes, type RawCommands } from "@tiptap/core";
import type { Mark, Node as ProseMirrorNode } from "prosemirror-model";
import type { AuthorshipAttributes } from "@/features/attribution/AuthorshipMark";
import { mergeAuthorship } from "@/features/attribution/mergedAuthorship";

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
  return doc.textBetween(from, to, undefined, rubyLeafText);
}

/** 葉のインライン（ルビ・改行など）が平文に出す字。ルビは親文字、改行などは空。 */
function rubyLeafText(node: ProseMirrorNode): string {
  if (node.type.name === "ruby") return (node.attrs.base as string) ?? "";
  return node.type.spec.leafText?.(node) ?? "";
}

/**
 * 振り直す範囲の出どころの印（authorship）。範囲の字（ルビを含み、改行は含まない）の印を mergeAuthorship の
 * 規則（AI が一つでもあれば AI、次に不明、どちらも無ければ人）でまとめ、その印を返す。
 * 新しい親文字が範囲の平文と同じ時だけ返す。親文字の書き換え・印が一つも無い範囲は null。
 */
export function inheritedAuthorshipInRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  base: string,
): Mark | null {
  const authorshipType = doc.type.schema.marks["authorship"];
  if (!authorshipType || from >= to) return null;
  if (textBetweenWithRubyBase(doc, from, to) !== base) return null;
  const marks: (Mark | null)[] = [];
  doc.nodesBetween(from, to, (node) => {
    if (!node.isInline) return true;
    // 平文に字を出さないインライン（改行など）の印は数えない。その印は振り直しの出どころではない。
    if (!node.isText && rubyLeafText(node) === "") return false;
    marks.push(node.marks.find((m) => m.type === authorshipType) ?? null);
    return false;
  });
  // mergeAuthorship は入力の印の属性オブジェクトをそのまま返すので、同じ参照の印を返す。
  const chosen = mergeAuthorship(
    marks.map((m) => (m ? (m.attrs as AuthorshipAttributes) : null)),
  );
  if (!chosen) return null;
  return marks.find((m) => m !== null && m.attrs === chosen) ?? null;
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
        ({ chain, state, tr }) => {
          // 範囲の文字の出どころを mergeAuthorship の規則でまとめ、振り直しても残す。その置換は、
          // AiEditedPlugin が継いだ印を「人の編集」として外さないよう programmaticInsert を立てる
          // （typoFix と同じ扱い）。親文字の書き換えでは継がない。
          const { selection, doc } = state;
          const inherited = selection.empty
            ? null
            : inheritedAuthorshipInRange(
                doc,
                selection.from,
                selection.to,
                base,
              );
          if (inherited) tr.setMeta("programmaticInsert", true);
          return chain()
            .insertContent({
              type: this.name,
              attrs: { base, annotation },
              marks: inherited ? [inherited.toJSON()] : [],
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
