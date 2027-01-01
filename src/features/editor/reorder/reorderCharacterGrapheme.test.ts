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

function pressAltShiftRight(): void {
  const event = new KeyboardEvent("keydown", {
    key: "ArrowRight",
    altKey: true,
    shiftKey: true,
  });
  editor.view.someProp("handleKeyDown", (fn) => fn(editor.view, event));
}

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
