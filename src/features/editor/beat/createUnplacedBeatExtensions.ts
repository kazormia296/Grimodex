import StarterKit from "@tiptap/starter-kit";
import { Extension, Node, type Extensions } from "@tiptap/core";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import type { CodexMentionPopupState } from "@/features/codex/CodexMentionExtension";
import { createCodexMentionExtension } from "@/features/codex/CodexMentionExtension";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";
import { CodexSemanticLinkMark } from "@/features/editor/CodexSemanticLinkMark";
import { CommentMark } from "@/features/editor/CommentMark";
import { EmphasisDotsMark } from "@/features/editor/EmphasisDotsMark";
import { LintDisableMark } from "@/features/editor/LintDisableMark";
import { RubyNode } from "@/features/editor/RubyNode";
import { TcyMark } from "@/features/editor/TcyMark";
import { ForeshadowPasteRule } from "@/features/foreshadow/marks/foreshadowPasteRule";
import { ForeshadowPayoffMark } from "@/features/foreshadow/marks/ForeshadowPayoffMark";
import { ForeshadowSetupMark } from "@/features/foreshadow/marks/ForeshadowSetupMark";
import { AnnotationMark } from "@/features/post-effect/AnnotationMark";
import { BracketInstructionDecoration } from "./BracketInstructionDecoration";

/** 打った文が直前の ai／unknown の印を引き継がないようにする（本文のエディタと同じ処理）。 */
const UnplacedBeatAttribution = Extension.create({
  name: "unplacedBeatAttribution",
  addProseMirrorPlugins: () => [createAiEditedPlugin()],
});

/**
 * 欄の文書は段落 1 つだけ。置き場が持つのは先頭の段落の中身だけなので、2 つ目の段落や
 * 箇条書きを作れると、その分は保存されない。
 */
const SingleParagraphDocument = Node.create({
  name: "doc",
  topNode: true,
  content: "paragraph",
});

/** 貼り付けやドロップの段落を、改行でつないだ inline の並びにする。 */
function toSingleLine(slice: Slice, hardBreak: () => PMNode): Slice {
  const inline: PMNode[] = [];
  let lines = 0;
  const visit = (node: PMNode) => {
    if (node.isInline) {
      inline.push(node);
      return;
    }
    if (node.isTextblock && lines++ > 0) inline.push(hardBreak());
    node.forEach(visit);
  };
  slice.content.forEach(visit);
  return new Slice(Fragment.from(inline), 0, 0);
}

const SingleParagraphInput = Extension.create({
  name: "unplacedBeatSingleParagraph",
  // @ の候補が開いている間の Enter が先に効くように、後ろに置く。
  priority: 50,
  addKeyboardShortcuts() {
    return {
      // 段落は分けられないので、Enter は欄の中の改行（Shift+Enter と同じ）。
      Enter: () => {
        this.editor.commands.setHardBreak();
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          transformPasted: (slice, view) =>
            toSingleLine(slice, () =>
              view.state.schema.nodes.hardBreak.create(),
            ),
        },
      }),
    ];
  },
});

/**
 * Unplaced beat の小型 TipTap editor 用の拡張セット。
 * beat の中身は inline node だけなので、block を作る拡張は入れない。行頭の `- ` や `> ` は
 * 文字のまま残る。
 *
 * 本文から戻したビートは本文の inline の node と印を持つ。欄の schema に無い型が 1 つでもあると、
 * 欄は中身を何も表示せず、打つと中身が置き換わる。本文に inline の型を足したらここにも足す
 * （createUnplacedBeatExtensions.test.ts が本文の schema と比べる）。印の順は本文に合わせる。
 */
export function createUnplacedBeatExtensions(
  setMentionPopup: (state: CodexMentionPopupState | null) => void,
): Extensions {
  return [
    SingleParagraphDocument,
    StarterKit.configure({
      document: false,
      blockquote: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      listKeymap: false,
      heading: false,
      codeBlock: false,
      horizontalRule: false,
      trailingNode: false,
    }),
    SingleParagraphInput,
    // 改行の時に出どころの印を次の行へ持ち越さない。持ち越すと、打った文が AI の文になる。
    AuthorshipMark.extend({ keepOnSplit: false }),
    // 欄に傍点の操作は足さない（表示と保持だけ）。
    EmphasisDotsMark.extend({ addKeyboardShortcuts: () => ({}) }),
    CodexSemanticLinkMark,
    TcyMark,
    RubyNode,
    LintDisableMark,
    CommentMark,
    ForeshadowSetupMark,
    ForeshadowPayoffMark,
    ForeshadowPasteRule,
    AnnotationMark,
    UnplacedBeatAttribution,
    createCodexMentionExtension(setMentionPopup),
    BracketInstructionDecoration,
  ];
}
