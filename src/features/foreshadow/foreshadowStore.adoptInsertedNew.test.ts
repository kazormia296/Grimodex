// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockCreateForeshadowSetup,
  mockDeleteSetup,
  readScene,
  writeBody,
  invokeMock,
  mockSaveForeshadowAnchors,
  mockSaveSceneContent,
  mockCreateRevision,
  mockLoadSetups,
  editorRef,
} = vi.hoisted(() => {
  const editorRef: { current: import("@tiptap/core").Editor | null } = {
    current: null,
  };
  return {
    mockCreateForeshadowSetup: vi.fn(),
    mockDeleteSetup: vi.fn(),
    readScene: vi.fn(),
    writeBody: vi.fn(),
    invokeMock: vi.fn(),
    mockSaveForeshadowAnchors: vi.fn().mockResolvedValue([]),
    mockSaveSceneContent: vi.fn().mockResolvedValue({ contentVersion: 1 }),
    mockCreateRevision: vi.fn().mockResolvedValue(null),
    mockLoadSetups: vi.fn().mockResolvedValue(undefined),
    editorRef,
  };
});

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    createForeshadowSetup: mockCreateForeshadowSetup,
    deleteSetup: mockDeleteSetup,
    listForeshadows: vi.fn().mockResolvedValue([]),
    listSetups: vi.fn().mockResolvedValue([]),
    auditChapter: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("./saveAnchors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./saveAnchors")>()),
  saveForeshadowAnchors: mockSaveForeshadowAnchors,
}));

vi.mock("@/features/tree/api", () => ({
  saveSceneContent: mockSaveSceneContent,
  loadSceneFull: readScene,
  loadSceneContent: vi.fn().mockResolvedValue(null),
  loadSceneContents: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: invokeMock,
}));
vi.mock("@/lib/shell", async (original) => ({
  ...(await original<typeof import("@/lib/shell")>()),
  isElectron: () => true,
}));
vi.mock("@/features/timelapse/rebaseline", () => ({
  rebaselineScenesAtTail: vi.fn(),
}));
vi.mock("@/lib/editorAnalysisScheduler", async (original) => ({
  ...(await original<object>()),
  scheduleEditorAnalysisTask: vi.fn(),
}));
vi.mock("@/features/semantic-search/sceneIndexAfterSave", () => ({
  scheduleCommittedSceneIndex: vi.fn(),
}));
vi.mock("@/features/revision/api", () => ({
  createRevision: mockCreateRevision,
}));

vi.mock("@/features/editor/editorStore", () => ({
  useEditorStore: {
    getState: () => ({ editor: editorRef.current }),
  },
}));

vi.mock("@/features/tree/store", () => ({
  useSceneStore: {
    getState: () => ({
      activeSceneId: "scene-ai",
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

import { useForeshadowStore } from "./foreshadowStore";
import { createBodyTestEditor } from "./foreshadowBody.testSupport";
import { onSceneVersionHandoff } from "@/features/editor/sceneVersionHandoff";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

const history = () => useGlobalHistoryStore.getState();
let unsubscribe: () => void;
beforeEach(() => {
  publishCurrentProjectId("p-1");
  const editor = createBodyTestEditor();
  editorRef.current = editor;
  history().clear();
  let version = 0;
  readScene.mockReset().mockImplementation(async () => ({
    projectId: "p-1",
    content: JSON.stringify(editor.getJSON()),
    unplacedBeatsDoc: "[]",
    version,
  }));
  writeBody.mockReset().mockImplementation(async () => ({
    contentVersion: version + 1,
    foreshadowRows: [],
    dbTransactionCount: 1,
  }));
  mockSaveSceneContent.mockImplementation(() => writeBody());
  invokeMock.mockReset().mockImplementation(async (command) => {
    if (command === "save_scene_body_bundle") return writeBody();
  });
  mockDeleteSetup.mockReset().mockResolvedValue(makeForeshadowItem(2));
  unsubscribe = onSceneVersionHandoff(
    "scene-ai",
    ({ to, contentJson }) => {
      version = to;
      editor.commands.setContent(JSON.parse(contentJson!));
    },
    () => ({ editor, version, dirty: false }),
  );
});
afterEach(() => {
  unsubscribe();
  editorRef.current?.destroy();
  editorRef.current = null;
});

function makeForeshadowItem(version = 0) {
  return {
    id: "f-1",
    projectId: "p-1",
    title: "test foreshadow",
    intent: null,
    notes: null,
    payoffSceneId: null,
    payoffFromPos: null,
    payoffToPos: null,
    payoffConfirmed: false,
    abandoned: false,
    secret: false,
    loadBearing: null,
    version,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    label: "planned" as const,
    setupCount: 0,
  };
}

const INSERTED_NEW_CANDIDATE = {
  sceneId: "scene-ai",
  kind: "inserted_new" as const,
  suggestedText: "井戸の底に何かが沈んでいた。",
  rationale: "後の展開への伏線",
  predictedStrength: "subtle" as const,
  existingExcerpt: undefined,
  fromPosHint: undefined,
  toPosHint: undefined,
  suggestedInsertionPoint: "段落の末尾",
};

describe("adoptInsertedNewSetup", () => {
  beforeEach(() => {
    mockCreateForeshadowSetup.mockClear();
    mockSaveForeshadowAnchors.mockClear();
    mockSaveSceneContent.mockClear();
    mockCreateRevision.mockClear();
    mockLoadSetups.mockClear();
    mockCreateForeshadowSetup.mockResolvedValue({
      setup: { id: "setup-ai-1" },
      foreshadow: makeForeshadowItem(1),
    });

    useForeshadowStore.setState({
      items: [makeForeshadowItem()],
      proposeResults: {
        "f-1": [INSERTED_NEW_CANDIDATE],
      },
      setupsByForeshadowId: {},
    });
  });

  it.each(["undo", "redo"] as const)(
    "%s の本文の書込みで版が衝突したら、その段だけを外し前の段を残す",
    async (direction) => {
      history().push({
        kind: "snippets",
        label: "前の段",
        undo: async () => {},
        redo: async () => {},
      });
      await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);
      expect(history().past).toHaveLength(2);
      if (direction === "redo") {
        await history().undo();
        expect(history().future).toHaveLength(1);
      }
      writeBody.mockRejectedValueOnce(
        new Error(
          "scene content conflict or scene not found in project: scene-ai",
        ),
      );
      await expect(history()[direction]()).resolves.toBeUndefined();
      expect(writeBody).toHaveBeenCalledTimes(direction === "undo" ? 2 : 3);
      expect(history().past.map(({ label }) => label)).toEqual(["前の段"]);
      expect(history().future).toEqual([]);
    },
  );

  it("createForeshadowSetup を AI メタデータ付きで呼ぶ", async () => {
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    expect(mockCreateForeshadowSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        foreshadowId: "f-1",
        sceneId: "scene-ai",
        kind: "inserted_new",
        attribution: "ai",
        aiRationale: "後の展開への伏線",
        strength: "subtle",
      }),
      0,
    );
  });

  it("saveForeshadowAnchors を呼んでシーンを保存する", async () => {
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    expect(mockSaveForeshadowAnchors).toHaveBeenCalledWith(
      "scene-ai",
      expect.anything(),
    );
    expect(mockSaveSceneContent).toHaveBeenCalledWith(
      "scene-ai",
      expect.objectContaining({ content: expect.any(String), baseVersion: 0 }),
    );
  });

  it("saveSceneContent が createRevision より先に呼ばれる", async () => {
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    const saveOrder = mockSaveSceneContent.mock.invocationCallOrder[0];
    const revisionOrder = mockCreateRevision.mock.invocationCallOrder[0];
    expect(saveOrder).toBeLessThan(revisionOrder);
  });

  it("createRevision を 1 回だけ呼ぶ", async () => {
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    expect(mockCreateRevision).toHaveBeenCalledTimes(1);
    expect(mockCreateRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: "scene",
        entityId: "scene-ai",
        snapshotType: "auto",
      }),
    );
  });

  it("挿入テキストを source='ai' の authorship mark でタグ付けする", async () => {
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    const [{ content }] = mockSaveSceneContent.mock.calls.map(
      ([, payload]) => payload,
    );
    const doc = editorRef.current!.schema.nodeFromJSON(JSON.parse(content));
    const inserted = doc.firstChild!.firstChild!;
    expect(inserted.text).toBe(INSERTED_NEW_CANDIDATE.suggestedText);
    expect(
      inserted.marks.map((mark) => [mark.type.name, { ...mark.attrs }]),
    ).toEqual(
      expect.arrayContaining([
        [
          "foreshadowSetup",
          expect.objectContaining({ foreshadowId: "f-1", baseVersion: 1 }),
        ],
        ["authorship", expect.objectContaining({ source: "ai" })],
      ]),
    );
  });

  it("採用後に候補リストから除去する", async () => {
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    const results = useForeshadowStore.getState().proposeResults["f-1"] ?? [];
    expect(results).toHaveLength(0);
  });

  it("wrong sceneId のときは何も実行しない", async () => {
    useForeshadowStore.setState({
      proposeResults: {
        "f-1": [{ ...INSERTED_NEW_CANDIDATE, sceneId: "scene-other" }],
      },
    });

    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    expect(mockCreateForeshadowSetup).not.toHaveBeenCalled();
    expect(mockCreateRevision).not.toHaveBeenCalled();
  });
});
