// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

const {
  mockUpdateForeshadow,
  mockListForeshadowsWithLabels,
  mockUnsetPayoffMarks,
  mockSaveSceneContent,
  editorRef,
} = vi.hoisted(() => {
  const editorRef: { current: import("@tiptap/core").Editor | null } = {
    current: null,
  };

  return {
    mockUpdateForeshadow: vi.fn(),
    mockListForeshadowsWithLabels: vi.fn().mockResolvedValue({
      items: [],
      sceneInfoBySceneId: {},
    }),
    mockUnsetPayoffMarks: vi.fn(),
    mockSaveSceneContent: vi.fn().mockResolvedValue({ contentVersion: 1 }),
    editorRef,
  };
});

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    updateForeshadow: mockUpdateForeshadow,
    listForeshadowsWithLabels: mockListForeshadowsWithLabels,
    listSetups: vi.fn().mockResolvedValue([]),
    auditChapter: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("./saveAnchors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./saveAnchors")>();
  return {
    ...actual,
    unsetForeshadowPayoffMarksByForeshadowIds:
      mockUnsetPayoffMarks.mockImplementation(
        actual.unsetForeshadowPayoffMarksByForeshadowIds,
      ),
  };
});

vi.mock("@/features/tree/api", () => ({
  saveSceneContent: mockSaveSceneContent,
  loadSceneFull: vi.fn().mockResolvedValue({
    projectId: "p-1",
    version: 0,
    unplacedBeatsDoc: "[]",
  }),
  loadSceneContent: vi.fn().mockResolvedValue(null),
  loadSceneContents: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock("@/features/editor/editorStore", () => ({
  useEditorStore: {
    getState: () => ({ editor: editorRef.current }),
  },
}));

vi.mock("@/features/tree/store", () => ({
  useSceneStore: {
    getState: () => ({
      activeSceneId: "scene-1",
      nodes: [],
    }),
  },
}));

vi.mock("@/db/client", () => ({ db: {} }));
vi.mock("@/db/schema", () => ({
  foreshadowSetups: {},
  foreshadows: {},
}));
vi.mock("drizzle-orm", () => ({
  inArray: vi.fn(),
  eq: vi.fn(),
  and: vi.fn(),
  desc: vi.fn(),
  max: vi.fn(),
}));

vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleSceneIndex: vi.fn(),
}));
import { scheduleSceneIndex } from "@/features/semantic-search/scheduler";
import { useForeshadowStore } from "./foreshadowStore";
import { createBodyTestEditor } from "./foreshadowBody.testSupport";
import { onSceneVersionHandoff } from "@/features/editor/sceneVersionHandoff";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";

function makeForeshadowRow(version = 0) {
  return {
    id: "f-1",
    projectId: "p-1",
    title: "old title",
    intent: null,
    notes: null,
    payoffSceneId: "scene-1",
    payoffFromPos: 1,
    payoffToPos: 3,
    payoffConfirmed: false,
    abandoned: false,
    secret: false,
    loadBearing: null,
    version,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
}

describe("ForeshadowStore.update", () => {
  let unsubscribe: () => void;
  let destroy: () => void;
  afterEach(() => {
    unsubscribe();
    destroy();
    editorRef.current = null;
  });

  beforeEach(() => {
    useGlobalHistoryStore.getState().clear();
    mockUpdateForeshadow.mockClear();
    mockListForeshadowsWithLabels.mockClear();
    mockUnsetPayoffMarks.mockClear();
    mockSaveSceneContent.mockClear();
    vi.mocked(scheduleSceneIndex).mockClear();
    publishCurrentProjectId("p-1");
    mockUpdateForeshadow.mockImplementation(async (_id, patch) =>
      attachNativeMutationMetadata(
        { ...makeForeshadowRow(1), ...patch },
        {
          maintenanceTransactionId: "foreshadow-test-maintenance-1",
          undoJournalId: "foreshadow-test-journal-1",
        },
      ),
    );
    const editor = createBodyTestEditor();
    editor
      .chain()
      .setTextSelection({ from: 1, to: 3 })
      .setMark("foreshadowPayoff", { foreshadowId: "f-1", baseVersion: 0 })
      .run();
    editorRef.current = editor;
    unsubscribe = onSceneVersionHandoff(
      "scene-1",
      () => {},
      () => (editorRef.current ? { editor, version: 0, dirty: false } : null),
    );
    destroy = () => editor.destroy();
    useForeshadowStore.setState({
      items: [
        { ...makeForeshadowRow(), label: "seeded", setupCount: 0 } as const,
      ],
      setupsByForeshadowId: {},
    });
  });

  it("updateForeshadow を呼び、load（listForeshadowsWithLabels）を実行する", async () => {
    await useForeshadowStore
      .getState()
      .update("f-1", { title: "新タイトル" }, "p-1");

    expect(mockUpdateForeshadow).toHaveBeenCalledWith(
      "f-1",
      { title: "新タイトル" },
      0,
      "p-1",
    );
    expect(mockListForeshadowsWithLabels).toHaveBeenCalledWith("p-1");
    expect(mockUnsetPayoffMarks).not.toHaveBeenCalled();
  });

  it("更新の undo は変更した項目だけを元の値に戻す", async () => {
    await useForeshadowStore
      .getState()
      .update(
        "f-1",
        { title: "新タイトル", intent: "意図", payoffConfirmed: true },
        "p-1",
      );

    await useGlobalHistoryStore.getState().undo();

    expect(mockUpdateForeshadow).toHaveBeenNthCalledWith(
      2,
      "f-1",
      { title: "old title", intent: null, payoffConfirmed: false },
      1,
      "p-1",
      {
        origin: "undo",
        originalTransactionId: "foreshadow-test-maintenance-1",
        undoJournalId: "foreshadow-test-journal-1",
      },
    );
  });

  it("伏線の印だけを消しても、保存後に同じ場面を一度予約する", async () => {
    await useForeshadowStore
      .getState()
      .update("f-1", { payoffSceneId: null }, "p-1");
    expect(vi.mocked(scheduleSceneIndex).mock.calls).toEqual([["scene-1"]]);
    expect(mockSaveSceneContent).toHaveBeenCalledBefore(scheduleSceneIndex);
  });

  it("payoffSceneId=null のとき mark sweep と saveSceneContent を呼ぶ", async () => {
    await useForeshadowStore
      .getState()
      .update("f-1", { payoffSceneId: null }, "p-1");

    expect(mockUnsetPayoffMarks).toHaveBeenCalledWith(expect.any(Function), [
      "f-1",
    ]);
    expect(mockSaveSceneContent).toHaveBeenCalledWith(
      "scene-1",
      expect.objectContaining({
        content: expect.not.stringContaining("foreshadowPayoff"),
        baseVersion: 0,
      }),
    );
    expect(JSON.stringify(editorRef.current!.getJSON())).toContain(
      "foreshadowPayoff",
    );
  });

  it("エディタが無いとき sweep と saveSceneContent をスキップする", async () => {
    editorRef.current = null;

    await useForeshadowStore
      .getState()
      .update("f-1", { payoffSceneId: null }, "p-1");

    expect(mockUnsetPayoffMarks).not.toHaveBeenCalled();
    expect(mockSaveSceneContent).not.toHaveBeenCalled();
    expect(mockUpdateForeshadow).toHaveBeenCalledOnce();
  });
});
