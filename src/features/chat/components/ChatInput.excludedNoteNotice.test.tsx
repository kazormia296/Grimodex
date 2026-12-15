// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useChatStore } from "../chatStore";
import { ChatInput } from "./ChatInput";

const h = vi.hoisted(() => {
  const editor = {
    isDestroyed: false,
    // 未マウントの状態。入力欄は view の DOM を読まずに描ける。
    get view(): never {
      throw new Error("The editor view is not available");
    },
    on: vi.fn(),
    off: vi.fn(),
    setEditable: vi.fn(),
    getText: vi.fn(() => ""),
    storage: {},
    state: {
      doc: { descendants: vi.fn() },
    },
    commands: {
      clearContent: vi.fn(),
      focus: vi.fn(),
      setContent: vi.fn(),
    },
  };
  return { editor };
});

vi.mock("@tiptap/react", () => ({
  EditorContent: () => null,
  useEditor: () => h.editor,
  useEditorState: () => ({ hasText: false, text: "", hasMentions: false }),
}));

vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));

vi.mock("@/features/editor/CodexPopover", () => ({
  CodexPopover: () => null,
}));

vi.mock("../useChatModelCatalog", () => ({
  useChatModelCatalog: () => ({ sections: [], loading: false }),
}));

const NOTICE_TEST_ID = "excluded-scene-note-notice";

function node(
  id: string,
  nodeType: TreeNodeData["nodeType"],
  contextMode: string | null,
): TreeNodeData {
  return {
    id,
    projectId: "project-1",
    parentId: null,
    nodeType,
    title: id,
    synopsis: null,
    intent: null,
    sortOrder: "a0",
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    contextMode,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function openNode(nodes: TreeNodeData[], activeSceneId: string) {
  useTreeStore.setState({ nodes });
  useChatStore.setState({
    chatScope: "scene",
    activeSceneId,
    threadFocusOverride: null,
  });
}

describe("ChatInput の除外ノートの 1 行", () => {
  afterEach(() => {
    useTreeStore.setState({ nodes: [] });
    useChatStore.setState({
      chatScope: "scene",
      activeSceneId: "",
      threadFocusOverride: null,
    });
  });

  it("場面の範囲で開いているノートが除外なら、入力欄の上に 1 行を出す", () => {
    openNode([node("note-1", "note", "hidden")], "note-1");
    render(<ChatInput onSend={vi.fn()} />);
    expect(screen.getByTestId(NOTICE_TEST_ID).textContent).not.toBe("");
  });

  it.each(["mentioned", "always"] as const)(
    "contextMode が %s のノートは、場面の範囲で開いていても 1 行を出さない（対照）",
    (mode) => {
      openNode([node("note-1", "note", mode)], "note-1");
      render(<ChatInput onSend={vi.fn()} />);
      expect(screen.queryByTestId(NOTICE_TEST_ID)).toBeNull();
    },
  );
});
