// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { expect, it, onTestFinished, vi } from "vitest";
import { SceneBeatNode } from "../SceneBeatNode";
import { createInlineAIDiffPlugin } from "../inlineAi/InlineAIDiffPlugin";
import { useInlineAiStore } from "../inlineAi/inlineAiStore";
import { unplaceBeat } from "./beatOperations";
import { useUnplacedBeatsStore } from "./unplacedBeatsStore";

vi.mock("../inlineAi/inlineAiPeerGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inlineAi/inlineAiPeerGuard")>()),
  isEditorBusyWithInlineAi: () => false,
}));

it("フィルターだけが削除を拒んだ時も、未配置に加えない", () => {
  const editor = new Editor({
    extensions: [StarterKit, SceneBeatNode],
    content: {
      type: "doc",
      content: [
        { type: "sceneBeat", attrs: { id: "placed" } },
        { type: "paragraph" },
      ],
    },
  });
  onTestFinished(() => {
    useInlineAiStore.getState().reset();
    useUnplacedBeatsStore.getState().clearScene("scene");
    editor.destroy();
  });
  editor.registerPlugin(createInlineAIDiffPlugin(editor));
  useInlineAiStore.setState({ status: "diffShown", activeEditor: editor });
  const before = editor.state.doc;
  const dispatch = vi.spyOn(editor.view, "dispatch");
  expect.soft(unplaceBeat(editor, "placed", "scene")).toBe(false);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(editor.state.doc).toBe(before);
  expect(useUnplacedBeatsStore.getState().getBeats("scene")).toEqual([]);
});
