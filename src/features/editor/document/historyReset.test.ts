// @vitest-environment happy-dom
// prosemirror-history の内部の meta に依存するので、その形が変わるとここが落ちる。
import { Editor, Extension } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  closeHistory,
  isHistoryTransaction,
  redoDepth,
  undoDepth,
} from "@tiptap/pm/history";
import { Plugin, type Transaction } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";
import { HISTORY_RESET_META, resetHistory } from "./historyReset";

let editor: Editor;
afterEach(() => editor.destroy());

const text = () => editor.state.doc.textContent;
const type = (input: string) => {
  editor.view.dispatch(closeHistory(editor.state.tr));
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, input);
};

/** 元に戻す側とやり直す側の両方に記録がある editor。 */
function editorWithHistory() {
  editor = new Editor({ extensions: [StarterKit], content: "<p>a</p>" });
  type("b");
  type("c");
  editor.commands.undo();
  expect(undoDepth(editor.state)).toBe(1);
  expect(redoDepth(editor.state)).toBe(1);
}

describe("resetHistory", () => {
  it("元に戻す・やり直しの記録を空にし、その後の打鍵は戻せる", () => {
    editorWithHistory();
    const seen: Transaction[] = [];
    editor.on("transaction", ({ transaction }) => seen.push(transaction));

    editor.commands.command(({ tr }) => resetHistory(tr));

    expect(text()).toBe("ab");
    expect(undoDepth(editor.state)).toBe(0);
    expect(redoDepth(editor.state)).toBe(0);
    expect(editor.commands.undo()).toBe(false);
    expect(editor.commands.redo()).toBe(false);
    expect(text()).toBe("ab");
    // ごみ箱の捕捉は history$ と印の両方を見て、undo と区別する。
    expect(seen[0]!.getMeta("history$")).toBeDefined();
    expect(isHistoryTransaction(seen[0]!)).toBe(true);
    expect(seen[0]!.getMeta(HISTORY_RESET_META)).toBe(true);

    type("d");
    expect(undoDepth(editor.state)).toBe(1);
    editor.commands.undo();
    expect(text()).toBe("ab");
    editor.commands.redo();
    expect(text()).toBe("abd");
  });

  it("本文の差し替えと同じ transaction で空にすると、差し替えは戻せない", () => {
    editorWithHistory();

    editor
      .chain()
      .command(({ tr }) => resetHistory(tr))
      .setContent("<p>peer</p>", { emitUpdate: false })
      .run();

    expect(text()).toBe("peer");
    expect(undoDepth(editor.state)).toBe(0);
    expect(redoDepth(editor.state)).toBe(0);
    expect(editor.commands.undo()).toBe(false);
    expect(text()).toBe("peer");
  });

  it("差し替えに plugin が step を追記しても、記録は空のまま", () => {
    const appending = Extension.create({
      name: "appendingForTest",
      addProseMirrorPlugins: () => [
        new Plugin({
          appendTransaction: (transactions, _old, state) =>
            transactions.some((tr) => tr.docChanged) &&
            !state.doc.textContent.endsWith("!")
              ? state.tr.insertText("!", state.doc.content.size - 1)
              : null,
        }),
      ],
    });
    editor = new Editor({
      extensions: [StarterKit, appending],
      content: "<p>a</p>",
    });
    type("b");
    expect(undoDepth(editor.state)).toBe(1);

    editor
      .chain()
      .setContent("<p>peer</p>", { emitUpdate: false })
      .command(({ tr }) => resetHistory(tr))
      .run();

    expect(text()).toBe("peer!");
    expect(undoDepth(editor.state)).toBe(0);
    expect(redoDepth(editor.state)).toBe(0);
    expect(editor.commands.undo()).toBe(false);
    expect(editor.commands.redo()).toBe(false);
    expect(text()).toBe("peer!");
  });
});
