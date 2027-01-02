// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockCreateForeshadowSetup,
  mockDeleteSetup,
  readVersion,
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
    readVersion: vi.fn(),
    readScene: vi.fn(),
    writeBody: vi.fn(),
    invokeMock: vi.fn(),
    mockSaveForeshadowAnchors: vi.fn().mockResolvedValue([]),
    mockSaveSceneContent: vi.fn(),
    mockCreateRevision: vi.fn().mockResolvedValue(null),
    mockLoadSetups: vi.fn().mockResolvedValue([]),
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
    listSetups: mockLoadSetups,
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
  getSceneVersion: readVersion,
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
vi.mock("@/features/codex/api", async (original) => ({
  ...(await original<object>()),
  listCodexMatchTargets: vi.fn().mockResolvedValue([]),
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

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("i18next", () => ({
  default: { t: (key: string, fallback: string) => fallback ?? key },
}));

import "@/features/editor/persistSceneBody";
import { toast } from "sonner";
import {
  useForeshadowStore,
  publishAuthoritativeForeshadowRows,
} from "./foreshadowStore";
import * as sceneBody from "./foreshadowSceneBody";
import type { SaveSceneBodyBundlePayload } from "@/features/editor/sceneBodyBundleApi";
import { createBodyTestEditor } from "./foreshadowBody.testSupport";
import { onSceneVersionHandoff } from "@/features/editor/sceneVersionHandoff";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useTreeStore } from "@/features/tree/treeStore";

const history = () => useGlobalHistoryStore.getState();
let unsubscribe: () => void;
beforeEach(() => {
  publishCurrentProjectId("p-1");
  useTreeStore.setState({ projectId: "p-1" });
  const editor = createBodyTestEditor();
  editorRef.current = editor;
  history().clear();
  vi.mocked(toast.error).mockClear();
  let version = 0;
  readVersion.mockReset().mockImplementation(async () => version);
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

const adopt = () =>
  useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);
const bundles = (): SaveSceneBodyBundlePayload[] =>
  invokeMock.mock.calls
    .filter(([cmd]) => cmd === "save_scene_body_bundle")
    .map(([, args]) => args.payload);
const setupId = () => mockCreateForeshadowSetup.mock.calls[0]![0].id;

describe("adoptInsertedNewSetup", () => {
  beforeEach(() => {
    mockCreateForeshadowSetup.mockClear();
    mockSaveForeshadowAnchors.mockClear();
    mockSaveSceneContent.mockClear();
    mockCreateRevision.mockClear();
    mockLoadSetups.mockReset().mockResolvedValue([]);
    mockCreateForeshadowSetup.mockImplementation(async (setup, version) => ({
      setup,
      foreshadow: makeForeshadowItem(version + 1),
    }));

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

  it("本文と位置を一度の bundle で保存し、取り消すと著者の範囲が戻る", async () => {
    const editor = editorRef.current!;
    editor.commands.setContent("<p>前後</p>");
    editor
      .chain()
      .selectAll()
      .setMark("authorship", {
        source: "human",
        timestamp: "2026-01-01T00:00:00Z",
      })
      .setTextSelection(2)
      .run();
    const end = 2 + INSERTED_NEW_CANDIDATE.suggestedText.length;
    await adopt();
    expect(bundles()).toHaveLength(1);
    expect(bundles()[0]).toMatchObject({
      sceneId: "scene-ai",
      baseVersion: 0,
      origin: "human",
      unplacedBeatsDoc: "[]",
      contentJson: expect.stringContaining(
        INSERTED_NEW_CANDIDATE.suggestedText,
      ),
      removedForeshadowMarks: { setupIds: [], foreshadowIds: [] },
      foreshadowSetups: [{ id: setupId(), fromPos: 2, toPos: end }],
      authorshipSpans: [
        { source: "human", fromPos: 1, toPos: 2 },
        { source: "ai", fromPos: 2, toPos: end },
        { source: "human", fromPos: end, toPos: end + 1 },
      ],
    });
    expect(editor.state.selection).toMatchObject({ from: 2, to: end });
    await history().undo();
    expect(bundles()[1]).toMatchObject({
      baseVersion: 1,
      authorshipSpans: [{ source: "human", fromPos: 1, toPos: 3 }],
    });
    await history().redo();
    expect(bundles()).toHaveLength(3);
    expect(bundles()[2]).toMatchObject({
      baseVersion: 2,
      authorshipSpans: bundles()[0]!.authorshipSpans,
    });
    expect(mockSaveForeshadowAnchors).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain(
      "foreshadow_save_anchors_for_scene",
    );
    expect(mockSaveSceneContent).not.toHaveBeenCalled();
  });

  it("本文の bundle が createRevision より先に呼ばれる", async () => {
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-1", 0);

    const saveOrder = writeBody.mock.invocationCallOrder[0];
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

    const content = bundles()[0]!.contentJson;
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

  it("送信前に作品が切り替わったら、元に戻っても発行せず設置も消さない", async () => {
    const allowed: boolean[] = [];
    invokeMock.mockImplementation(async (cmd, _args, guard) => {
      if (cmd !== "save_scene_body_bundle") return;
      publishCurrentProjectId("p-2");
      allowed.push(guard.allow());
      publishCurrentProjectId("p-1");
      allowed.push(guard.allow());
      return guard.cancelledValue;
    });
    await adopt();
    expect(allowed).toEqual([false, false]);
    expect(readScene).toHaveBeenCalledTimes(1);
    expect(mockDeleteSetup).not.toHaveBeenCalled();
    expect(mockCreateRevision).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("採用に失敗しました");
  });

  it("準備の直後に版が進んだら設置を作らない", async () => {
    readVersion.mockResolvedValueOnce(1);
    await adopt();
    expect(mockCreateForeshadowSetup).not.toHaveBeenCalled();
  });

  it.each(["挿入", "保存"])(
    "%s の失敗で新しい設置だけを消し、候補を残す",
    async (stage) => {
      const failure = new Error("拒否");
      if (stage === "挿入")
        vi.spyOn(sceneBody, "insertForeshadowText").mockImplementationOnce(
          () => {
            throw failure;
          },
        );
      else writeBody.mockRejectedValueOnce(failure);
      await adopt();
      expect(mockDeleteSetup.mock.calls).toEqual([[setupId(), 1]]);
      expect(mockLoadSetups).toHaveBeenCalledWith("f-1");
      const { items, proposeResults } = useForeshadowStore.getState();
      expect(items[0]!.version).toBe(2);
      expect(proposeResults["f-1"]).toEqual([INSERTED_NEW_CANDIDATE]);
      expect(mockCreateRevision).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("採用に失敗しました");
    },
  );

  it.each([
    "書込み済み",
    "版だけ進んだ",
    "同じ版に印がある",
    "読めない",
    "作品の切替",
  ])("読み直しても設置を消さない：%s", async (reason) => {
    writeBody.mockImplementationOnce(async () => {
      readScene.mockImplementationOnce(async () => {
        if (reason === "作品の切替") publishCurrentProjectId("p-2");
        const marked = reason === "書込み済み" || reason === "同じ版に印がある";
        return {
          projectId: "p-1",
          version: reason === "書込み済み" || reason === "版だけ進んだ" ? 1 : 0,
          content: marked
            ? bundles()[0]!.contentJson
            : reason === "読めない"
              ? "{"
              : JSON.stringify(editorRef.current!.getJSON()),
        };
      });
      throw new Error("拒否");
    });
    await adopt();
    expect(readScene).toHaveBeenCalledTimes(2);
    expect(mockDeleteSetup).not.toHaveBeenCalled();
  });

  it.each(["結果不明", "設置の作成失敗", "版の記録失敗", "作品の切替"])(
    "読み直しも削除もしない：%s",
    async (reason) => {
      const failure = new Error("拒否");
      if (reason === "結果不明")
        writeBody.mockRejectedValueOnce(
          Object.assign(new Error("content conflict"), { outcome: "unknown" }),
        );
      if (reason === "設置の作成失敗")
        mockCreateForeshadowSetup.mockRejectedValueOnce(failure);
      if (reason === "版の記録失敗")
        mockCreateRevision.mockRejectedValueOnce(failure);
      if (reason === "作品の切替")
        writeBody.mockImplementationOnce(async () => {
          publishCurrentProjectId("p-2");
          throw failure;
        });
      await adopt();
      expect(toast.error).toHaveBeenCalledWith("採用に失敗しました");
      expect(readScene).toHaveBeenCalledTimes(1);
      expect(mockDeleteSetup).not.toHaveBeenCalled();
    },
  );

  it("伏線が更新されても作成時の版で削除し、断られても元の失敗を知らせる", async () => {
    writeBody.mockImplementationOnce(async () => {
      publishAuthoritativeForeshadowRows([makeForeshadowItem(7)]);
      throw new Error("保存拒否");
    });
    mockDeleteSetup.mockRejectedValueOnce(new Error("版の違い"));
    await adopt();
    expect(mockDeleteSetup.mock.calls).toEqual([[setupId(), 1]]);
    expect(vi.mocked(toast.error).mock.calls).toEqual([["採用に失敗しました"]]);
  });

  it.each(["", "{}"])(
    "一度も保存していない場面（%j）で断られても、新しい設置を消す",
    async (content) => {
      writeBody.mockImplementationOnce(async () => {
        readScene.mockResolvedValueOnce({
          projectId: "p-1",
          version: 0,
          content,
        });
        throw new Error("拒否");
      });
      await adopt();
      expect(mockDeleteSetup.mock.calls).toEqual([[setupId(), 1]]);
    },
  );

  it("redo の準備の直後に版が進んだら、設置を作り直さない", async () => {
    await adopt();
    await history().undo();
    readVersion.mockResolvedValueOnce(99);
    await expect(history().redo()).resolves.toBeUndefined();
    expect(mockCreateForeshadowSetup).toHaveBeenCalledTimes(1);
    expect(history().future).toEqual([]);
  });

  it("作った伏線の行と、保存で動いた行の両方を、開いている画面へ渡す", async () => {
    const received = vi.fn();
    const stop = onSceneVersionHandoff("scene-ai", received);
    writeBody.mockResolvedValueOnce({
      contentVersion: 1,
      foreshadowRows: [{ ...makeForeshadowItem(5), id: "f-2" }],
      dbTransactionCount: 1,
    });
    await adopt();
    stop();
    expect(received.mock.calls[0]![0].foreshadowRows).toEqual([
      expect.objectContaining({ id: "f-1", version: 1 }),
      expect.objectContaining({ id: "f-2", version: 5 }),
    ]);
  });

  it.each([
    { at: "この場面", payoffSceneId: "scene-ai", marked: true },
    { at: "別の場面", payoffSceneId: "scene-b", marked: false },
    { at: "未設定", payoffSceneId: null, marked: false },
  ])(
    "回収が$atの時、本文に残る回収の印を$markedで書く",
    async ({ payoffSceneId, marked }) => {
      const editor = editorRef.current!;
      editor
        .chain()
        .selectAll()
        .setMark("foreshadowPayoff", { foreshadowId: "f-1", baseVersion: 0 })
        .setTextSelection(1)
        .run();
      mockCreateForeshadowSetup.mockImplementation(async (setup, version) => ({
        setup,
        foreshadow: { ...makeForeshadowItem(version + 1), payoffSceneId },
      }));
      mockDeleteSetup.mockResolvedValue({
        ...makeForeshadowItem(2),
        payoffSceneId,
      });
      await adopt();
      await history().undo();
      await history().redo();
      expect(bundles()).toHaveLength(3);
      for (const { contentJson } of bundles())
        expect(contentJson.includes("foreshadowPayoff")).toBe(marked);
    },
  );

  it("redo の保存拒否で作り直した設置を消し、元の例外を履歴に返す", async () => {
    await adopt();
    await history().undo();
    const failure = new Error("保存拒否");
    writeBody.mockRejectedValueOnce(failure);
    await expect(history().redo()).rejects.toBe(failure);
    expect(mockDeleteSetup.mock.calls).toEqual([
      [setupId(), 1],
      [setupId(), 3],
    ]);
  });

  it("採用・取り消し・やり直しの後に、一覧と件数と見出しがそろう", async () => {
    const shown = () => {
      const { items, setupsByForeshadowId } = useForeshadowStore.getState();
      const { setupCount, label } = items[0]!;
      return [setupsByForeshadowId["f-1"]?.length, setupCount, label];
    };
    mockLoadSetups.mockImplementation(async () =>
      mockCreateForeshadowSetup.mock.calls.length >
      mockDeleteSetup.mock.calls.length
        ? [{ id: setupId(), foreshadowId: "f-1", strength: "moderate" }]
        : [],
    );
    await adopt();
    expect(shown()).toEqual([1, 1, "seeded"]);
    await history().undo();
    expect(shown()).toEqual([0, 0, "planned"]);
    await history().redo();
    expect(shown()).toEqual([1, 1, "seeded"]);
  });

  it("一覧を一度も読めていない時は、件数と見出しを変えない", async () => {
    useForeshadowStore.setState({
      items: [{ ...makeForeshadowItem(), setupCount: 3, label: "seeded" }],
    });
    mockLoadSetups.mockRejectedValueOnce(new Error("読めない"));
    await adopt();
    const { items, setupsByForeshadowId } = useForeshadowStore.getState();
    expect(setupsByForeshadowId["f-1"]).toBeUndefined();
    expect(items[0]).toMatchObject({ setupCount: 3, label: "seeded" });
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
