// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "./AuthorshipMark";
import { createAiEditedPlugin } from "./AiEditedPlugin";

/** AI／不明の文の末尾を開いたエディタ。 */
function createEditor(source: "ai" | "unknown"): Editor {
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark],
    content: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "前の文",
              marks: [{ type: "authorship", attrs: { source } }],
            },
          ],
        },
      ],
    },
  });
  editor.registerPlugin(createAiEditedPlugin());
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  return editor;
}

function sources(editor: Editor): Array<[string, string | null]> {
  const runs: Array<[string, string | null]> = [];
  editor.state.doc.descendants((node) => {
    if (!node.isText) return;
    const mark = node.marks.find((m) => m.type.name === "authorship");
    runs.push([node.text ?? "", mark ? (mark.attrs.source as string) : null]);
  });
  return runs;
}

const typeDirectly = async (editor: Editor) => {
  editor.view.dispatch(editor.state.tr.insertText("打鍵"));
};

const typeWithIme = async (editor: Editor) => {
  const { from } = editor.state.selection;
  const compose = (text: string, to: number) =>
    editor.view.dispatch(
      editor.state.tr.insertText(text, from, to).setMeta("composition", 1),
    );
  editor.view.dom.dispatchEvent(new Event("compositionstart"));
  compose("だ", from);
  compose("打鍵", from + 1);
  editor.view.dom.dispatchEvent(new Event("compositionend"));
  await vi.runAllTimersAsync();
};

afterEach(() => {
  vi.useRealTimers();
});

describe.each(["ai", "unknown"] as const)(
  "%s の文の後で改行して打った文",
  (source) => {
    describe.each(["Enter", "Shift-Enter"])("%s", (key) => {
      it.each([
        ["直接の入力", typeDirectly],
        ["変換入力", typeWithIme],
      ])("%sは、その印を持たない", async (_name, type) => {
        vi.useFakeTimers();
        const editor = createEditor(source);

        // `commands.keyboardShortcut` は持ち越す印を捨てるので、キーの事象を送る。
        editor.view.dom.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            shiftKey: key === "Shift-Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(editor.state.doc.childCount).toBe(key === "Enter" ? 2 : 1);
        expect(editor.state.selection.from).toBeGreaterThan(
          "前の文".length + 1,
        );
        await type(editor);

        expect(sources(editor)).toEqual([
          ["前の文", source],
          ["打鍵", null],
        ]);
        editor.destroy();
      });
    });
  },
);
