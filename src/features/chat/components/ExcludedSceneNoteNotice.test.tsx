// @vitest-environment happy-dom
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import i18next, { changeUiLanguage } from "@/lib/i18n";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useChatStore } from "../chatStore";
import { ExcludedSceneNoteNotice } from "./ExcludedSceneNoteNotice";

const JA_TEXT =
  "このノートは「AI から除外」のため、内容は新しくは AI に送りません。それまでの会話に出た内容は、残って AI に渡ることがあります。";
const EN_TEXT =
  "This note is excluded from AI, so its content is not newly sent to the AI. Content that came up in earlier conversations may remain and still reach the AI.";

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

function openNode(
  nodes: TreeNodeData[],
  activeSceneId: string,
  chatScope: "scene" | "project" = "scene",
) {
  useTreeStore.setState({ nodes });
  useChatStore.setState({
    chatScope,
    activeSceneId,
    threadFocusOverride: null,
  });
}

describe("ExcludedSceneNoteNotice", () => {
  let previousLanguage = "en";

  beforeEach(async () => {
    previousLanguage = i18next.language || "en";
    await changeUiLanguage("ja");
  });

  afterEach(async () => {
    useTreeStore.setState({ nodes: [] });
    useChatStore.setState({
      chatScope: "scene",
      activeSceneId: "",
      threadFocusOverride: null,
    });
    await changeUiLanguage(previousLanguage);
  });

  it("場面の範囲で開いているノートが除外なら、入力欄の上に 1 行を出す", () => {
    openNode([node("note-1", "note", "hidden")], "note-1");
    render(<ExcludedSceneNoteNotice />);
    expect(screen.getByRole("status").textContent).toBe(JA_TEXT);
  });

  it.each(["mentioned", "always"] as const)(
    "contextMode が %s のノートは、場面の範囲で開いていても出さない",
    (mode) => {
      openNode([node("note-1", "note", mode)], "note-1");
      render(<ExcludedSceneNoteNotice />);
      expect(screen.queryByRole("status")).toBeNull();
    },
  );

  it("スレッドの範囲に入っている時は、除外のノートでも出さない", () => {
    openNode([node("note-1", "note", "hidden")], "note-1");
    useChatStore.setState({
      threadFocusOverride: { threadId: "thread-1", title: "航海の筋" },
    });
    render(<ExcludedSceneNoteNotice />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("除外を外すと消える", () => {
    openNode([node("note-1", "note", "hidden")], "note-1");
    render(<ExcludedSceneNoteNotice />);
    act(() => {
      useTreeStore.setState({
        nodes: [node("note-1", "note", "mentioned")],
      });
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("別の節を開くと消える", () => {
    openNode(
      [node("note-1", "note", "hidden"), node("scene-1", "scene", null)],
      "note-1",
    );
    render(<ExcludedSceneNoteNotice />);
    expect(screen.getByRole("status")).toBeTruthy();
    act(() => {
      useChatStore.setState({ activeSceneId: "scene-1" });
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("場面の範囲を変えると消える", () => {
    openNode([node("note-1", "note", "hidden")], "note-1");
    render(<ExcludedSceneNoteNotice />);
    act(() => {
      useChatStore.setState({ chatScope: "project" });
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("英語の文を出す", async () => {
    await changeUiLanguage("en");
    openNode([node("note-1", "note", "hidden")], "note-1");
    render(<ExcludedSceneNoteNotice />);
    expect(screen.getByRole("status").textContent).toBe(EN_TEXT);
  });
});
