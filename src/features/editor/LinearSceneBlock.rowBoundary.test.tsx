// @vitest-environment happy-dom
import { act, render, waitFor } from "@testing-library/react";
import type { Editor, EditorOptions } from "@tiptap/core";
import { describe, expect, it, vi } from "vitest";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { useProjectStore } from "@/features/project/projectStore";

const { load, persist, editors } = vi.hoisted(() => ({
  load: vi.fn(),
  persist: vi.fn().mockResolvedValue({ contentVersion: 2, foreshadowRows: [] }),
  editors: [] as Editor[],
}));

vi.mock("@tiptap/react", async (original) => {
  const { Editor } = await import("@tiptap/core");
  const { useEffect, useState } = await import("react");
  return {
    ...(await original<typeof import("@tiptap/react")>()),
    useEditor: (options: Partial<EditorOptions>) => {
      const [editor] = useState(() => new Editor(options));
      useEffect(() => {
        editors.push(editor);
        return () => editor.destroy();
      }, [editor]);
      return editor;
    },
    EditorContent: () => null,
  };
});
vi.mock("@/features/tree/api", () => ({
  loadSceneFull: load,
  savePlacedBeatPreviewOnly: vi.fn(),
}));
vi.mock("./persistSceneBody", () => ({ persistSceneBody: persist }));
vi.mock("@/features/attribution/api", () => ({
  loadAuthorshipSpans: async () => [],
}));
vi.mock("./useCodexHighlight", () => ({ useCodexHighlight: vi.fn() }));
vi.mock("./useCharacterFade", () => ({ useCharacterFade: vi.fn() }));
vi.mock("@/features/attribution/useAttribution", () => ({
  useAttribution: vi.fn(),
}));
vi.mock("@/features/license/useLicenseEditableSync", () => ({
  useLicenseEditableSync: (editor: Editor | null, blocked: boolean) => {
    editor?.setEditable(!blocked, false);
    return blocked;
  },
}));
vi.mock("./ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: () => null,
}));
vi.mock("./tabStore", () => ({
  useTabStore: { getState: () => ({ setTabDirty: vi.fn() }) },
}));
vi.mock("./inlineAi/inlineAiApi", () => ({ generateInlineAi: vi.fn() }));
vi.mock("./inlineAi/InlineAIToolbar", () => ({ InlineAIToolbar: () => null }));
vi.mock("./inlineAi/InlineAIPalette", () => ({ InlineAIPalette: () => null }));

const intact = JSON.stringify([
  {
    id: "b",
    beatType: "free",
    collapsed: false,
    pov: null,
    content: [{ type: "text", text: "残すビート" }],
  },
]);

describe("リニアの本文だけを編集", () => {
  it.each([
    ["正常", intact],
    ["正常な空配列", "[]"],
    ["配列でない", "{}"],
    ["末尾の ] が欠けた", intact.slice(0, -1)],
  ])("%s未配置列をそのまま渡す", async (_, unplacedBeatsDoc) => {
    useProjectStore.setState({ currentProjectId: "p" });
    useUnplacedBeatsStore.getState().resetForProject();
    persist.mockClear();
    load.mockResolvedValue({
      content: JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "本文" }] },
        ],
      }),
      projectId: "p",
      version: 1,
      unplacedBeatsDoc,
    });
    const view = render(
      <LinearSceneBlock
        sceneId="s"
        isMounted
        isActive
        placeholderHeight={300}
        onFocus={vi.fn()}
        onHeightChange={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(editors.at(-1)?.getText()).toBe("本文");
      expect(editors.at(-1)?.isEditable).toBe(true);
    });
    act(() => {
      editors.at(-1)!.commands.insertContentAt(1, "追記");
    });
    expect(editors.at(-1)?.getText()).toContain("追記");
    view.unmount();
    await waitFor(() => expect(persist).toHaveBeenCalled());
    const options = persist.mock.calls[0]![2];
    expect(options.sceneBodyBaseline.unplacedBeatsDoc).toBe(unplacedBeatsDoc);
    expect(options.unplacedBeatsDoc).toBe(unplacedBeatsDoc);
  });
});
