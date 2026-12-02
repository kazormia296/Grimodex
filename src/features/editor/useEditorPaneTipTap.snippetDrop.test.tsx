// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type { JSONContent } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { useEditorStore } from "./editorStore";
import { useEditorPaneTipTap } from "./useEditorPaneTipTap";

// 一覧から本文へ落とす経路の受け側（handleDrop）。送り側の dragstart は snippet.content を
// 生のまま payload に載せるので、3 つの保存形式の生の文字列がここに届く。

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/features/snippets/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/snippets/api")>()),
  incrementSnippetUsageCount: vi.fn(() => Promise.resolve()),
}));

const para = (text: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});
const body = (...lines: string[]): JSONContent => ({
  type: "doc",
  content: lines.map(para),
});

const ref = <T,>(current: T) => ({ current });

function mount(writable = true) {
  const editorWritableRef = ref(writable);
  const options = {
    documentSession: {
      // 保存の権限が無いので onUpdate は保存系へ進まない（drop の挿入だけを見る）
      mutationGate: { captureSave: () => null },
      setDirtyRef: ref(vi.fn()),
    },
    nodeId: "scene-1",
    contentType: "scene",
    groupIndex: 0,
    onFocus: vi.fn(),
    isFileBacked: false,
    editorRef: ref(null),
    editorContainerRef: ref(null),
    editorInstanceIdRef: ref("instance-1"),
    loadedDocumentKeyRef: ref(null),
    loadedTimelapseDescriptorRef: ref(null),
    saveSceneIdRef: ref("scene-1"),
    wasEmptyRef: ref(false),
    pendingCursorRestoreRef: ref(null),
    isVerticalModeNow: () => false,
    inputProjectionReadyRef: ref(true),
    editorWritableRef,
    isApplyingExternalUpdate: ref(false),
    isApplyingProgrammaticProjectionUpdate: ref(false),
    splitLineage: { edited: vi.fn() },
    schedule: vi.fn(),
    setMentionPopupState: vi.fn(),
    setMentionIndex: vi.fn(),
  } as unknown as Parameters<typeof useEditorPaneTipTap>[0];
  return renderHook(() => useEditorPaneTipTap(options));
}

function dropEvent(payload: object | null) {
  const event = new Event("drop", { cancelable: true }) as DragEvent;
  Object.assign(event, {
    clientX: 1,
    clientY: 1,
    dataTransfer: {
      getData: (type: string) =>
        type === "application/x-grimodex-snippet" && payload
          ? JSON.stringify(payload)
          : "",
    },
  });
  return event;
}

const dragstartPayload = (content: string, source: "ai" | "human" = "ai") => ({
  id: "s1",
  content,
  source,
  originalContent: null,
  sourceChatMessageId: "msg-1",
});

beforeEach(() => {
  useEditorStore.setState({ editor: null, lastInsertRange: null });
});
afterEach(() => {
  useEditorStore.getState().clearInsertRange();
});

async function setup(writable = true) {
  const { result, unmount } = mount(writable);
  await waitFor(() => expect(result.current).not.toBeNull());
  const editor = result.current!;
  editor.commands.setContent("<p>一</p><p>二</p>", { emitUpdate: false });
  // 本物の画面では EditorPane が、この editor を挿入先として登録する。
  useEditorStore.getState().setEditor(editor);
  return { editor, unmount };
}

function drop(
  editor: NonNullable<Awaited<ReturnType<typeof setup>>["editor"]>,
  event: DragEvent,
  pos: number,
) {
  const view = editor.view;
  vi.spyOn(view, "posAtCoords").mockReturnValue({ pos, inside: -1 });
  return view.someProp("handleDrop", (handle) =>
    handle(view, event, new Slice(Fragment.empty, 0, 0), false),
  );
}

const lines = (editor: { getJSON: () => JSONContent }) =>
  (editor.getJSON().content ?? []).map((block) =>
    (block.content ?? []).map((n) => n.text).join(""),
  );

const CONTENTS: Array<[string, string]> = [
  ["JSON", JSON.stringify(body("あ", "い"))],
  ["平文", "あ\nい"],
  ["HTML", serializeSnippet(centralSchema().nodeFromJSON(body("あ", "い")))],
];

describe("useEditorPaneTipTap の handleDrop（断片の drop）", () => {
  for (const [form, content] of CONTENTS) {
    it(`${form}: dragstart の payload の生の content が、落とした位置に文字として入る`, async () => {
      const { editor, unmount } = await setup();
      const event = dropEvent(dragstartPayload(content));

      const handled = drop(editor, event, 4);

      expect(handled).toBe(true);
      expect(event.defaultPrevented).toBe(true);
      expect(lines(editor)).toEqual(["一", "あ", "い二"]);
      const marks = ((editor.getJSON() as JSONContent).content ?? [])
        .flatMap((block) => block.content ?? [])
        .filter((n) => n.text === "あ" || n.text === "い")
        .map((n) => n.marks?.find((m) => m.type === "authorship")?.attrs);
      expect(marks).toEqual([
        expect.objectContaining({ source: "ai", chatMessageId: "msg-1" }),
        expect.objectContaining({ source: "ai", chatMessageId: "msg-1" }),
      ]);
      unmount();
    });
  }

  it("本文が書き込めない間は、落としても何も入らない", async () => {
    const { editor, unmount } = await setup(false);
    const event = dropEvent(dragstartPayload("あ"));

    drop(editor, event, 4);

    expect(event.defaultPrevented).toBe(true);
    expect(lines(editor)).toEqual(["一", "二"]);
    unmount();
  });

  it("断片の payload が無い drop（外部のファイルなど）は、この経路で扱わない", async () => {
    const { editor, unmount } = await setup();

    const handled = drop(editor, dropEvent(null), 4);

    expect(handled).toBeFalsy();
    expect(lines(editor)).toEqual(["一", "二"]);
    unmount();
  });
});
