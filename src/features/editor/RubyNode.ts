import { Node, mergeAttributes, type RawCommands } from "@tiptap/core";
import type { Mark, Node as ProseMirrorNode } from "prosemirror-model";
import type { AuthorshipAttributes } from "@/features/attribution/AuthorshipMark";
import { mergeAuthorship } from "@/features/attribution/mergedAuthorship";
import {
  rubyAuthorshipRuns,
  type AuthorshipRun,
} from "@/features/attribution/rubyAuthorshipRuns";
import { sameAuthorship } from "@/../electron/shared/rubyAuthorship";
import { closeHistory } from "@tiptap/pm/history";
import type { Transaction } from "@tiptap/pm/state";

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

/** 範囲の字の、文字ごとの印（同じ印が続く区間の並び）。中のルビは、親文字の印で表す。 */
function authorshipRunsInRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): AuthorshipRun[] {
  const runs: AuthorshipRun[] = [];
  const push = ({ length, attrs }: AuthorshipRun) => {
    const last = runs.at(-1);
    if (last && sameAuthorship(asRecord(last.attrs), asRecord(attrs))) {
      last.length += length;
    } else if (length > 0) {
      runs.push({ length, attrs });
    }
  };
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isInline) return true;
    if (node.type.name === "ruby") {
      rubyAuthorshipRuns(node).forEach(push);
      return false;
    }
    const mark = node.marks.find((m) => m.type.name === "authorship");
    push({
      length: node.isText
        ? Math.min(to, pos + node.nodeSize) - Math.max(from, pos)
        : rubyLeafText(node).length,
      attrs: mark ? (mark.attrs as AuthorshipAttributes) : null,
    });
    return false;
  });
  return runs;
}

function asRecord(
  attrs: AuthorshipAttributes | null,
): Record<string, unknown> | null {
  return attrs as unknown as Record<string, unknown> | null;
}

/** ルビに移さない書式。縦中横と等幅は、親文字とふりがなの組み方と両立しない。 */
const MARKS_NOT_ON_RUBY = new Set(["authorship", "tcy", "code"]);

/** 範囲の字の全部に付いている、作者の印以外の印（太字、コメント、伏線など）。 */
function marksCommonToRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): readonly Mark[] {
  let common: readonly Mark[] | null = null;
  doc.nodesBetween(from, to, (node) => {
    if (!node.isInline) return true;
    if (!node.isText && rubyLeafText(node) === "") return false;
    const marks = node.marks.filter((m) => !MARKS_NOT_ON_RUBY.has(m.type.name));
    common = common ? common.filter((m) => m.isInSet(marks)) : marks;
    return false;
  });
  return common ?? [];
}

/**
 * 範囲の字を親文字にしたルビのノード。範囲の平文が base と違う時は null。
 *
 * ノードが持てる作者の印は 1 つなので、mergeAuthorship の規則でまとめた印を付ける。文字ごとの
 * 印が混ざる時は、元の印を baseAuthorship に控える。ルビを外す時（unsetRuby）と、文字数・
 * 帰属の集計は、この控えで文字ごとの出どころに戻す。
 */
export function rubyNodeForRange(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  base: string,
  annotation: string,
): ProseMirrorNode | null {
  const { nodes, marks: markTypes } = doc.type.schema;
  if (!nodes.ruby || !base || from >= to) return null;
  if (textBetweenWithRubyBase(doc, from, to) !== base) return null;
  const runs = authorshipRunsInRange(doc, from, to);
  const merged = mergeAuthorship(runs.map((run) => run.attrs));
  let marks = marksCommonToRange(doc, from, to);
  if (merged && markTypes.authorship) {
    marks = markTypes.authorship.create({ ...merged }).addToSet(marks);
  }
  return nodes.ruby.create(
    { base, annotation, baseAuthorship: runs.length > 1 ? runs : null },
    null,
    marks,
  );
}

/** ルビを外した後の文字。文字ごとの印の控えがあれば、元の印に分けて戻す。 */
function textForRuby(node: ProseMirrorNode): ProseMirrorNode[] {
  const { schema } = node.type;
  const base = String(node.attrs.base ?? "");
  const others = node.marks.filter((m) => m.type.name !== "authorship");
  let offset = 0;
  return rubyAuthorshipRuns(node).map(({ length, attrs }) => {
    const text = base.slice(offset, offset + length);
    offset += length;
    const authorship = attrs
      ? schema.marks.authorship?.create({ ...attrs })
      : undefined;
    return schema.text(text, authorship ? authorship.addToSet(others) : others);
  });
}

/**
 * 範囲にあるルビを、親文字だけの文字に戻す。戻したルビの数を返す。
 * AiEditedPlugin が、戻した字を「人の編集」として AI の印を外さないよう programmaticInsert を立てる。
 */
export function unsetRubyInRange(
  tr: Transaction,
  from: number,
  to: number,
): number {
  const found: { node: ProseMirrorNode; pos: number }[] = [];
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (node.type.name === "ruby") found.push({ node, pos });
    return !node.isInline;
  });
  for (const { node, pos } of found.reverse()) {
    const text = textForRuby(node);
    if (text.length > 0) tr.replaceWith(pos, pos + node.nodeSize, text);
    else tr.delete(pos, pos + node.nodeSize);
  }
  if (found.length > 0) {
    tr.setMeta("programmaticInsert", true);
    closeHistory(tr);
  }
  return found.length;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    ruby: {
      /** Insert a ruby (furigana) annotation. */
      setRuby: (base: string, annotation: string) => ReturnType;
      /** ルビを外し、親文字だけを残す。範囲を省くと、今の選択範囲のルビを外す。 */
      unsetRuby: (range?: { from: number; to: number }) => ReturnType;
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
      // 親文字の中で作者の印が混ざる時だけ持つ、文字ごとの元の印（rubyNodeForRange）。
      // 使えるかは readRubyAuthorship が読むたびに確かめる。
      baseAuthorship: {
        default: null,
        parseHTML: (element) => {
          const raw = element.getAttribute("data-base-authorship");
          if (!raw) return null;
          try {
            const parsed: unknown = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : null;
          } catch {
            return null;
          }
        },
        renderHTML: (attributes) =>
          attributes.baseAuthorship
            ? {
                "data-base-authorship": JSON.stringify(
                  attributes.baseAuthorship,
                ),
              }
            : {},
      },
    };
  },

  addCommands() {
    return {
      setRuby:
        (base: string, annotation: string) =>
        ({ chain, state, tr }) => {
          // 範囲の文字の印を継ぐ（rubyNodeForRange）。その置換は、AiEditedPlugin が継いだ印を
          // 「人の編集」として外さないよう programmaticInsert を立てる（typoFix と同じ扱い）。
          // 親文字の書き換えでは継がない。
          const { from, to } = state.selection;
          const node = rubyNodeForRange(state.doc, from, to, base, annotation);
          if (node?.marks.some((m) => m.type.name === "authorship")) {
            tr.setMeta("programmaticInsert", true);
          }
          return chain()
            .insertContent(
              node?.toJSON() ?? {
                type: this.name,
                attrs: { base, annotation },
              },
            )
            .run();
        },
      unsetRuby:
        (range?: { from: number; to: number }) =>
        ({ state, tr, dispatch }) => {
          const { from, to } = range ?? state.selection;
          let found = false;
          tr.doc.nodesBetween(from, to, (node) => {
            if (node.type.name === "ruby") found = true;
            return !found;
          });
          if (!found) return false;
          if (dispatch) unsetRubyInRange(tr, from, to);
          return true;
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
