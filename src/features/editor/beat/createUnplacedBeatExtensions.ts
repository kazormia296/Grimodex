import StarterKit from "@tiptap/starter-kit";
import { Extension, Node, type Extensions } from "@tiptap/core";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import type { CodexMentionPopupState } from "@/features/codex/CodexMentionExtension";
import { createCodexMentionExtension } from "@/features/codex/CodexMentionExtension";
import { BracketInstructionDecoration } from "./BracketInstructionDecoration";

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
 * Unplaced beat の小型 TipTap editor 用の最小拡張セット。
 * beat の中身は inline node だけなので、block を作る拡張は入れない。行頭の `- ` や `> ` は
 * 文字のまま残る。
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
    createCodexMentionExtension(setMentionPopup),
    BracketInstructionDecoration,
  ];
}
