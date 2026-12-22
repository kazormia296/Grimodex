// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { Step } from "@tiptap/pm/transform";
import StarterKit from "@tiptap/starter-kit";

import { dispatchAsOneUndoStep } from "./dispatchAsOneUndoStep";
import { TIMELAPSE_STEPS } from "./stagedProsePreview";

let editor: Editor;
afterEach(() => editor.destroy());

/** 「本文。」の後ろに、差分と同じく履歴の外で「追記。」を入れる。 */
function setup() {
  editor = new Editor({
    extensions: [StarterKit],
    content: "<p>本文。</p>",
  });
  editor.view.dispatch(
    editor.state.tr.insertText("追記。", 4).setMeta("addToHistory", false),
  );
}

function accept() {
  const bold = editor.schema.marks.bold.create();
  dispatchAsOneUndoStep(
    editor,
    editor.state.tr.delete(4, 7),
    editor.state.tr.addMark(4, 7, bold),
  );
}

const html = () => editor.getHTML();
const ACCEPTED = "<p>本文。<strong>追記。</strong></p>";

describe("dispatchAsOneUndoStep", () => {
  it("取り消し 1 回で差分の前に戻り、やり直せる", () => {
    setup();
    accept();
    expect(html()).toBe(ACCEPTED);
    editor.commands.undo();
    expect(html()).toBe("<p>本文。</p>");
    editor.commands.redo();
    expect(html()).toBe(ACCEPTED);
  });

  it("購読者には、戻しただけの本文が届かない", () => {
    setup();
    const seen: string[] = [];
    editor.on("transaction", () => seen.push(editor.state.doc.textContent));
    editor.on("selectionUpdate", () => seen.push(editor.state.doc.textContent));
    accept();
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["本文。追記。"]));
  });

  it("試し当ての後に確定が拒まれても、差分の状態から確定する", () => {
    setup();
    let planned = 0;
    editor.registerPlugin(
      new Plugin({
        // 試し当ては通し、実際に当てる時だけ拒む。
        filterTransaction: (tr) =>
          tr.getMeta("programmaticInsert") !== true || ++planned === 1,
      }),
    );
    accept();
    expect(planned).toBe(2);
    expect(html()).toBe(ACCEPTED);
  });

  it("plugin が確定に足した変更も、時間記録の steps に入る", () => {
    setup();
    editor.registerPlugin(
      new Plugin({
        // 確定の印が付いた時だけ、末尾に「*」を足す。
        appendTransaction: (_transactions, _old, state) =>
          state.doc.rangeHasMark(
            0,
            state.doc.content.size,
            state.schema.marks.bold,
          ) && !state.doc.textContent.endsWith("*")
            ? state.tr.insertText("*", state.doc.content.size - 1)
            : null,
      }),
    );
    let recorded: Step[] = [];
    editor.on("transaction", ({ transaction }) => {
      recorded = recorded.concat(
        (transaction.getMeta(TIMELAPSE_STEPS) as Step[] | undefined) ?? [],
      );
    });
    // 差分の挿入は生成の時に記録済みなので、そこからの再生になる。
    const before = editor.state.doc;
    accept();
    expect(editor.state.doc.textContent).toBe("本文。追記。*");
    const replayed = recorded.reduce(
      (doc, step) => step.apply(doc).doc!,
      before,
    );
    expect(replayed.toJSON()).toEqual(editor.state.doc.toJSON());
  });

  it.each([
    [
      "戻しを拒む",
      new Plugin({
        filterTransaction: (tr) => tr.getMeta("preventUpdate") !== true,
      }),
    ],
    [
      "当て直しを拒む",
      new Plugin({
        filterTransaction: (tr) => tr.getMeta("programmaticInsert") !== true,
      }),
    ],
    [
      "戻しに追記する",
      new Plugin({
        appendTransaction: (transactions, _old, state) =>
          transactions.some((tr) => tr.getMeta("preventUpdate") === true)
            ? state.tr.insertText("*", 1)
            : null,
      }),
    ],
  ])("%s plugin があっても、文を失わずに確定する", (_name, plugin) => {
    setup();
    editor.registerPlugin(plugin);
    accept();
    expect(html()).toBe(ACCEPTED);
  });
});
