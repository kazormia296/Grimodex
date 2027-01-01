// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { afterEach, expect, it } from "vitest";
import { getEditorExtensions } from "../extensions";
import { deriveSceneBodySnapshot } from "../sceneBodySnapshot";
import { useReorderModifierStore } from "./reorderModifierStore";
import { __resetReorderInteractionForTest } from "./ReorderInteractionExtension";

let editor: Editor;
afterEach(() => {
  editor?.destroy();
  useReorderModifierStore.setState({ mode: "none", granularity: "sentence" });
  __resetReorderInteractionForTest();
});

function pressAltShift(key: "ArrowLeft" | "ArrowRight"): void {
  const event = new KeyboardEvent("keydown", {
    key,
    altKey: true,
    shiftKey: true,
  });
  editor.view.someProp("handleKeyDown", (fn) => fn(editor.view, event));
}
const pressAltShiftRight = (): void => pressAltShift("ArrowRight");
const pressAltShiftLeft = (): void => pressAltShift("ArrowLeft");

it.each(["𠮷", "か\u3099", "葛\u{E0100}"])(
  "文字単位で「甲」を %s と入れ替えても、隣の書記素を割らない",
  (next) => {
    editor = new Editor({
      extensions: getEditorExtensions(),
      content: `<p>甲${next}乙</p>`,
    });
    editor.commands.setTextSelection({ from: 1, to: 2 });
    editor.commands.setReorderGranularity("character");
    pressAltShiftRight();
    const { contentJson } = deriveSceneBodySnapshot(editor.state.doc, []);
    expect(editor.state.doc.textContent, contentJson).toBe(`${next}甲乙`);
  },
);

it("選択の端が書記素の途中にあるときは、文字を割らずに入れ替えない", () => {
  editor = new Editor({
    extensions: getEditorExtensions(),
    content: "<p>甲か\u3099乙</p>",
  });
  // 「か」だけを選ぶ（後ろの濁点は書記素として「か」に付いている）。
  editor.commands.setTextSelection({ from: 2, to: 3 });
  editor.commands.setReorderGranularity("character");
  pressAltShiftRight();
  const { contentJson } = deriveSceneBodySnapshot(editor.state.doc, []);
  expect(editor.state.doc.textContent, contentJson).toBe("甲か\u3099乙");
});

it("段落末で文字を入れ替えたら、キャレットは書記素の途中に落ちない", () => {
  editor = new Editor({
    extensions: getEditorExtensions(),
    content: "<p>甲𠮷乙</p>",
  });
  // 段落末（「乙」の後）にキャレットを置き、「乙」を左へ動かす。
  editor.commands.setTextSelection(5);
  editor.commands.setReorderGranularity("character");
  pressAltShiftLeft();
  const { contentJson } = deriveSceneBodySnapshot(editor.state.doc, []);
  expect(editor.state.doc.textContent, contentJson).toBe("甲乙𠮷");
  // 「乙」の後、つまり「𠮷」の前（PM の位置 3）にキャレットがある。
  expect(editor.state.selection.from, contentJson).toBe(3);
});
