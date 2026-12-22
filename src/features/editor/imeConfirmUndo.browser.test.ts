// 日本語の変換を確定した後の「元に戻す」が、直前の打鍵と確定した語を戻して元の文書へ
// 帰ること。実 Chromium の CDP（`Input.imeSetComposition`）で変換を起こす。
// **実 IME ではない**（実 IME は実アプリで確かめる）。
// 共有本体の試験（削除）が基準にしていた、画面 1 つの動きを単独の試験として残したもの。
import { afterEach, describe, expect, it } from "vitest";
import { cdp } from "vitest/browser";
import { Editor } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";

const ORIGINAL = ["前の段落。", "次の段落。"];
/** 1 段落目の「前の」の後ろ。 */
const CURSOR = 3;

const editors: Editor[] = [];
const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function create(): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: getEditorExtensions(),
    content: ORIGINAL.map((line) => `<p>${line}</p>`).join(""),
  });
  editor.registerPlugin(createAiEditedPlugin());
  editors.push(editor);
  return editor;
}

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = "";
});

type Send = (method: string, params: object) => Promise<unknown>;
const send: Send = (method, params) =>
  (cdp() as unknown as { send: Send }).send(method, params);
const compose = (text: string) =>
  send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
const commit = (text: string) => send("Input.insertText", { text });
const lines = (editor: Editor) =>
  editor.state.doc.content.content.map((node) => node.textContent);

describe("変換して確定した後の元に戻す", () => {
  it.each([
    ["直前の打鍵と間を空ける", 700],
    ["直前の打鍵と続ける", 0],
  ])("%s", async (_name, pause) => {
    const editor = create();
    editor.view.dispatch(editor.state.tr.insertText("ab", CURSOR));
    await wait(pause);

    editor.commands.focus();
    editor.commands.setTextSelection(CURSOR);
    await frame();
    await compose("に");
    await frame();
    expect(editor.view.composing).toBe(true);
    for (const text of ["にほ", "にほん", "日本"]) {
      await compose(text);
      await frame();
    }
    await commit("日本");
    await frame();
    await wait(500);

    const states = [lines(editor)];
    for (let i = 0; i < 4; i++) {
      editor.commands.undo();
      await frame();
      states.push(lines(editor));
    }
    // 確定した語が入っていて、元に戻すが効き、最後は元の文書に帰る。
    expect(states[0]!.join("/")).toContain("日本");
    expect(states[1]).not.toEqual(states[0]);
    expect(states.at(-1)).toEqual(ORIGINAL);
  });
});
