import {
  cancelPendingTrash,
  captureSceneDeletion,
} from "@/features/trash-bin/captureHooks";
import { afterLinkRestore } from "@/features/trash-bin/restoreLinks";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";

vi.mock("@/features/codex/mentionBackfill", () => ({
  scheduleMentionBackfill: vi.fn(),
}));
vi.mock("@/features/trash-bin/restoreLinks", () => ({
  afterLinkRestore: vi.fn(),
}));
import { debugLog } from "@/lib/debugLog";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { toast } from "sonner";
import * as pendingGuard from "@/features/editor/inlineAi/pendingGuard";
import {
  _resetPendingSynopsisSavesForTests,
  schedulePendingSynopsisSave,
} from "@/features/editor/pendingSynopsisSaves";
import * as autoSave from "@/hooks/useAutoSave";
import * as workspace from "@/runtime/workspaceIdentity";
import i18next from "@/lib/i18n";
import * as api from "./api";
import { useExternalRootStore } from "@/features/external-mount/externalRootStore";
import {
  toDatabaseTreeKey,
  treeStickyKeys,
} from "@/features/editor/stickies/ownerStickyMemory";
import { useTreeStore } from "./treeStore";
import {
  CONFIRMED_IN_EXISTING_DIALOG,
  registerDeleteConfirmGate,
} from "./deleteConfirmGate";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  clearHistoryForRestore,
  resetFeedReadState,
  type ChangeEventRow,
} from "@/features/concurrency/externalWriteFeedRead";
import {
  __resetChatNavigationGuardForTests,
  setChatNavigationBlocker,
  tryAcquireChatTurnAdmissionLease,
} from "@/lib/chatNavigationGuard";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { cmpKeys } from "./fractionalIndex";

const { mockRecomputeSceneOrder } = vi.hoisted(() => ({
  mockRecomputeSceneOrder: vi.fn(),
}));

vi.mock("./api", () => ({
  listNodes: vi.fn().mockResolvedValue([]),
  createNode: vi
    .fn()
    .mockImplementation((node: Record<string, unknown>) =>
      Promise.resolve(node),
    ),
  updateNode: vi.fn().mockResolvedValue(undefined),
  deleteNode: vi.fn(),
  treeWriteReceipt: vi.fn((result: unknown) => result),
  historyWriteContext: vi.fn((origin: "undo" | "redo") => ({
    requestId: `${origin}-request`,
    sessionId: "tree-delete-test-session",
    eventUid: `${origin}-event`,
    origin,
    originalTransactionId: "tree-delete-test-transaction",
    undoJournalId: "tree-delete-test-journal",
  })),
  loadSceneContent: vi.fn().mockResolvedValue(""),
  loadTreeNodeRestoreSnapshot: vi.fn().mockResolvedValue(null),
  // 削除の取引が読んだ行の控え。行が無い時は空の Map（製品の既定と同じ）。
  takeDeletedRowSnapshots: vi.fn(() => new Map()),
  checkTreeNodeRestoreRows: vi.fn().mockResolvedValue(undefined),
  findNodeIdBySourceUri: vi.fn().mockResolvedValue(null),
  saveSceneContent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@/features/attribution/api", () => ({
  loadBatchAiRatio: vi.fn().mockResolvedValue({}),
}));

vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: { getState: () => ({ getBoolean: () => true }) },
}));

vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: () => ({
      closeTab: vi.fn(),
      closeSecondaryTab: vi.fn(),
    }),
  },
}));

vi.mock("./codexQuickPinApi", () => ({
  listPinnedCodexIds: vi.fn().mockResolvedValue([]),
  addPinnedCodex: vi.fn(),
  removePinnedCodex: vi.fn(),
}));

vi.mock("@/features/codex/phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: {
    getState: () => ({ recomputeSceneOrder: mockRecomputeSceneOrder }),
  },
}));

// 付箋の読み戻し自体は ownerStickyMemory.test.ts。ここでは呼ぶ順序だけを見る。
const stickyMemory = vi.hoisted(() => ({
  capture: vi.fn(async (_id: string, _keys: unknown) => undefined),
  restore: vi.fn(async (_id: string, _remap?: unknown) => undefined),
  captured: vi.fn((_id: string): unknown[] => []),
  changedSinceCapture: vi.fn(async (_id: string, _keys: unknown) => false),
}));
vi.mock(
  "@/features/editor/stickies/ownerStickyMemory",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createOwnerStickyMemory: () => stickyMemory,
  }),
);

vi.mock("@/features/trash-bin/captureHooks", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/trash-bin/captureHooks")>();
  return {
    ...actual,
    cancelPendingTrash: vi.fn(actual.cancelPendingTrash),
    captureSceneDeletion: vi.fn(actual.captureSceneDeletion),
  };
});

const order = (mock: { mock: { invocationCallOrder: number[] } }) =>
  mock.mock.invocationCallOrder.at(-1)!;

const baseNode = {
  projectId: "proj-1",
  parentId: null as string | null,
  nodeType: "folder" as const,
  title: "F",
  sortOrder: "a0",
  synopsis: null,

  intent: null,
  status: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

beforeEach(() => {
  // 削除の確認ゲートは別の試験で扱う。ここは本体の挙動だけを見るため、確認を通す。
  registerDeleteConfirmGate(async () => true);
  vi.clearAllMocks();
  __resetChatNavigationGuardForTests();
  _resetQuiescenceLeasesForTests();
  // 前の試験の保留の欄・保留の入力を残さない（開いた保留は削除を止めるため）。
  _resetPendingSynopsisSavesForTests();
  vi.mocked(api.deleteNode).mockReset().mockResolvedValue({
    changeEventUid: "tree-delete-test-event",
    maintenanceTransactionId: "tree-delete-test-transaction",
    undoJournalId: "tree-delete-test-journal",
  });
  useTreeStore.setState({
    nodes: [],
    projectId: "proj-1",
    selectedIds: [],
    activeSceneId: "",
    expandedIds: [],
  });
  useGlobalHistoryStore.getState().clear();
});

afterEach(() => {
  __resetChatNavigationGuardForTests();
  _resetQuiescenceLeasesForTests();
});

describe("treeStore.deleteNode Phase scene-time invalidation", () => {
  it("does not delete or replace the active Scene while Chat navigation is blocked", async () => {
    const active = {
      ...baseNode,
      id: "active-scene",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({
      nodes: [active],
      scenes: [active],
      activeSceneId: active.id,
    });
    setChatNavigationBlocker(() => true);

    await useTreeStore.getState().deleteNode(active.id);

    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().nodes).toContainEqual(active);
    expect(useTreeStore.getState().activeSceneId).toBe(active.id);
  });

  it("keeps Chat turn admission closed across an awaited Tree delete", async () => {
    let releaseLoad!: () => void;
    vi.mocked(api.loadSceneContent).mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releaseLoad = () => resolve("");
        }),
    );
    const active = {
      ...baseNode,
      id: "active-scene",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({
      nodes: [active],
      scenes: [active],
      activeSceneId: active.id,
    });

    const deletion = useTreeStore.getState().deleteNode(active.id);
    await vi.waitFor(() =>
      expect(api.loadSceneContent).toHaveBeenCalledWith(active.id),
    );

    expect(tryAcquireChatTurnAdmissionLease()).toBeNull();

    releaseLoad();
    await deletion;
    const chatAdmission = tryAcquireChatTurnAdmissionLease();
    expect(chatAdmission).not.toBeNull();
    chatAdmission?.release();
  });

  it("guards captured delete undo and redo before repository mutation", async () => {
    const active = {
      ...baseNode,
      id: "active-scene",
      nodeType: "scene" as const,
    };
    const fallback = {
      ...baseNode,
      id: "fallback-scene",
      nodeType: "scene" as const,
      sortOrder: "a1",
    };
    useTreeStore.setState({
      nodes: [active, fallback],
      scenes: [active, fallback],
      activeSceneId: active.id,
    });
    await useTreeStore.getState().deleteNode(active.id);
    const command = useGlobalHistoryStore.getState().past.at(-1);
    expect(command).toBeDefined();
    expect(useTreeStore.getState().activeSceneId).toBe(fallback.id);
    vi.mocked(api.createNode).mockClear();
    vi.mocked(api.deleteNode).mockClear();

    setChatNavigationBlocker(() => true);
    await command!.undo();

    expect(api.createNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().activeSceneId).toBe(fallback.id);
    expect(useTreeStore.getState().nodes).not.toContainEqual(
      expect.objectContaining({ id: active.id }),
    );

    setChatNavigationBlocker(null);
    await command!.undo();
    expect(api.createNode).toHaveBeenCalled();
    expect(useTreeStore.getState().activeSceneId).toBe(active.id);
    expect(useTreeStore.getState().nodes).toContainEqual(
      expect.objectContaining({ id: active.id }),
    );

    vi.mocked(api.deleteNode).mockClear();
    setChatNavigationBlocker(() => true);
    await command!.redo();
    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().activeSceneId).toBe(active.id);
  });

  it("keeps the legacy active-Scene delete path as a no-op while Chat owns authority", async () => {
    const active = {
      ...baseNode,
      id: "active-scene",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({
      nodes: [active],
      scenes: [active],
      activeSceneId: active.id,
    });
    setChatNavigationBlocker(() => true);

    await useTreeStore.getState().deleteScene(active.id);

    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().activeSceneId).toBe(active.id);
  });

  it("does not call the delete repository while data deletion owns lifecycle admission", async () => {
    const active = {
      ...baseNode,
      id: "active-scene",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({
      nodes: [active],
      scenes: [active],
      activeSceneId: active.id,
    });
    const lifecycle = acquireQuiescenceLease("data-delete");

    await useTreeStore.getState().deleteNode(active.id);
    await useTreeStore.getState().deleteScene(active.id);

    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().activeSceneId).toBe(active.id);
    lifecycle.release();
  });

  it("開示の控えがある場面の保留は取り消しの成功後に解除する", async () => {
    const scene = { ...baseNode, id: "linked", nodeType: "scene" as const };
    useTreeStore.setState({ nodes: [scene] });
    vi.mocked(api.deleteNode).mockResolvedValueOnce({
      changeEventUid: "event",
      maintenanceTransactionId: "transaction",
      undoJournalId: "journal",
      sceneLinkSnapshots: [
        { sceneId: scene.id, receiptId: "receipt", count: 1, unreadable: 0 },
      ],
    });
    await useTreeStore.getState().deleteNode(scene.id);
    const command = useGlobalHistoryStore.getState().past.at(-1)!;
    const [{ tempId }] = vi.mocked(captureSceneDeletion).mock.calls[0];
    vi.mocked(api.createNode).mockRejectedValueOnce(new Error("stopped"));
    await expect(command.undo()).rejects.toThrow("stopped");
    expect(cancelPendingTrash).not.toHaveBeenCalled();
    expect(captureSceneDeletion).toHaveBeenCalledTimes(1);
    await command.undo();
    expect(cancelPendingTrash).toHaveBeenCalledWith(tempId);
    expect(order(vi.mocked(cancelPendingTrash))).toBeGreaterThan(
      order(vi.mocked(api.createNode)),
    );
  });

  it("場面を入れ直した時だけ、途中で止まった取り消しの後にも言及の補いを予約する", async () => {
    const folder = { ...baseNode, id: "chapter" };
    const scene = {
      ...baseNode,
      id: "inside",
      parentId: folder.id,
      nodeType: "scene" as const,
    };
    const last = { ...scene, id: "last" };
    vi.mocked(scheduleMentionBackfill).mockClear();
    useTreeStore.setState({ nodes: [folder, scene, last] });
    await useTreeStore.getState().deleteNode(folder.id);
    const command = useGlobalHistoryStore.getState().past.at(-1)!;
    const create = vi.mocked(api.createNode);
    create
      .mockResolvedValueOnce(undefined as never)
      .mockRejectedValueOnce(new Error("stopped"));
    await expect(command.undo()).rejects.toThrow("stopped");
    expect(scheduleMentionBackfill).not.toHaveBeenCalled();
    create
      .mockResolvedValueOnce(undefined as never)
      .mockRejectedValueOnce(new Error("stopped"));
    await expect(command.undo()).rejects.toThrow("stopped");
    expect(scheduleMentionBackfill).toHaveBeenCalledTimes(1);
  });

  it("章の場面別の控えを使い、取り消しの結果をまとめて知らせる", async () => {
    const folder = { ...baseNode, id: "chapter" };
    const children = ["a", "b"].map((id) => ({
      ...baseNode,
      id,
      parentId: folder.id,
      nodeType: "scene" as const,
    }));
    useTreeStore.setState({ nodes: [folder, ...children] });
    for (const prefix of ["delete", "redo"]) {
      vi.mocked(api.deleteNode).mockResolvedValueOnce({
        changeEventUid: "event",
        maintenanceTransactionId: "transaction",
        undoJournalId: "journal",
        sceneLinkSnapshots: children.map(({ id }) => ({
          sceneId: id,
          receiptId: `${prefix}:${id}`,
          count: 1,
          unreadable: 0,
        })),
      });
    }
    await useTreeStore.getState().deleteNode(folder.id);
    expect(vi.mocked(api.deleteNode).mock.calls[0][2]).toMatchObject({
      collectLinks: true,
    });
    for (const [{ node, linkSnapshot }] of vi.mocked(captureSceneDeletion).mock
      .calls) {
      expect(linkSnapshot?.receiptId).toBe(`delete:${node.id}`);
    }
    const command = useGlobalHistoryStore.getState().past.at(-1)!;
    const skipped = { kind: "reveal", reason: "occupied", count: 1 };
    for (const prefix of ["delete", "redo"]) {
      if (prefix === "redo") await command.redo();
      vi.mocked(api.createNode).mockClear();
      vi.mocked(afterLinkRestore).mockClear();
      vi.mocked(scheduleMentionBackfill).mockClear();
      for (const node of [folder, ...children]) {
        vi.mocked(api.createNode).mockResolvedValueOnce({
          ...node,
          skippedLinks: node.id === folder.id ? [] : [skipped],
        } as api.TreeNodeWriteResult);
      }
      await command.undo();
      for (const [{ id }, opts] of vi.mocked(api.createNode).mock.calls) {
        expect(opts?.linkReceiptId).toBe(
          id === folder.id ? undefined : `${prefix}:${id}`,
        );
      }
      expect(afterLinkRestore).toHaveBeenCalledTimes(1);
      expect(afterLinkRestore).toHaveBeenCalledWith(
        "proj-1",
        expect.objectContaining({ skippedLinks: [skipped, skipped] }),
      );
      expect(vi.mocked(scheduleMentionBackfill).mock.calls).toEqual([
        ["proj-1"],
      ]);
    }
  });

  it("recomputes the index after delete undo and redo", async () => {
    useTreeStore.setState({ nodes: [{ ...baseNode, id: "folder" }] });

    await useTreeStore.getState().deleteNode("folder");
    const command = useGlobalHistoryStore.getState().past.at(-1);
    expect(command).toBeDefined();

    mockRecomputeSceneOrder.mockClear();
    await command!.undo();
    expect(mockRecomputeSceneOrder).toHaveBeenCalledTimes(1);
    expect(useTreeStore.getState().nodes).toContainEqual(
      expect.objectContaining({ id: "folder" }),
    );
    expect(mockRecomputeSceneOrder).toHaveBeenLastCalledWith(
      useTreeStore.getState().nodes,
    );

    await command!.redo();
    expect(mockRecomputeSceneOrder).toHaveBeenCalledTimes(2);
    expect(useTreeStore.getState().nodes).not.toContainEqual(
      expect.objectContaining({ id: "folder" }),
    );
    expect(mockRecomputeSceneOrder).toHaveBeenLastCalledWith(
      useTreeStore.getState().nodes,
    );
  });
});

describe("treeStore.deleteNode atomic failure", () => {
  it("keeps the complete subtree and skips history when the native delete fails", async () => {
    // Tree:  parent -> [childA, childB]
    useTreeStore.setState({
      nodes: [
        { ...baseNode, id: "parent" },
        { ...baseNode, id: "childA", parentId: "parent" },
        { ...baseNode, id: "childB", parentId: "parent" },
      ],
    });

    let callCount = 0;
    vi.mocked(api.deleteNode).mockImplementation(async (id: string) => {
      callCount++;
      if (id === "parent") throw new Error("forced atomic failure");
      return {
        changeEventUid: "unexpected",
        maintenanceTransactionId: "unexpected",
        undoJournalId: "unexpected",
      };
    });

    await useTreeStore.getState().deleteNode("parent");

    const remaining = useTreeStore.getState().nodes.map((n) => n.id);
    expect(remaining).toEqual(["parent", "childA", "childB"]);

    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
    expect(callCount).toBe(1);
  });
});

describe("treeStore.deleteNode undo restores the row the database held (DR-UND-1)", () => {
  const sceneNode = {
    ...baseNode,
    id: "scene-a",
    nodeType: "scene" as const,
    storyTimeOrder: "stale-in-store",
    povCharacterId: null as string | null,
    sourceUri: "external-root://r/a.md" as string | null,
    sourceMtime: "2026-01-02T00:00:00Z" as string | null,
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const noteNode = {
    ...baseNode,
    id: "note-a",
    nodeType: "note" as const,
    content: '{"stale":true}',
  };
  const snapshots: Record<string, api.TreeNodeRestoreSnapshot> = {
    "scene-a": {
      content: "scene-body",
      sourceUri: "external-root://r/a.md",
      sourceMtime: "2026-01-02T00:00:00Z",
      restoreState: {
        intent: "goal",
        storyTimeOrder: "b3",
        unplacedBeatsDoc: '[{"id":"b1"}]',
        createdAt: "2025-12-01T00:00:00Z",
      },
    },
    "note-a": {
      content: '{"type":"doc","edited":true}',
      sourceUri: null,
      sourceMtime: null,
      restoreState: { contextMode: "hidden", aliases: '["x"]' },
    },
  };

  beforeEach(() => {
    useExternalRootStore
      .getState()
      .setRoots([{ id: "r", path: "/r", label: "r" }]);
    vi.mocked(api.createNode).mockImplementation((node) =>
      Promise.resolve(node as never),
    );
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockImplementation(
      async (id: string) => snapshots[id] ?? null,
    );
  });

  async function deleteAndUndo(nodes: (typeof sceneNode | typeof noteNode)[]) {
    useTreeStore.setState({ nodes });
    for (const node of nodes) await useTreeStore.getState().deleteNode(node.id);
    const commands = useGlobalHistoryStore.getState().past.slice(-nodes.length);
    vi.mocked(api.createNode).mockClear();
    for (const command of commands.reverse()) await command.undo();
  }

  it("uses the persisted sort order for a restored scene", async () => {
    vi.mocked(api.createNode).mockResolvedValueOnce({
      ...sceneNode,
      sortOrder: "a1V",
    } as api.TreeNodeWriteResult);
    await deleteAndUndo([sceneNode]);
    expect(
      useTreeStore.getState().nodes.find((n) => n.id === sceneNode.id),
    ).toMatchObject({ sortOrder: "a1V" });
  });

  it("passes the database row's columns, the source link and the note body to createNode", async () => {
    await deleteAndUndo([sceneNode, noteNode]);
    const calls = vi.mocked(api.createNode).mock.calls;
    const byId = Object.fromEntries(
      calls.map((call) => [(call[0] as { id: string }).id, call]),
    );
    const sceneCall = byId["scene-a"]!;
    expect(sceneCall[0]).toMatchObject({
      content: "scene-body",
      sourceUri: "external-root://r/a.md",
      sourceMtime: "2026-01-02T00:00:00Z",
    });
    expect(sceneCall[1]).toMatchObject({
      restoreState: snapshots["scene-a"]!.restoreState,
    });
    const noteCall = byId["note-a"]!;
    // The note body is the database's (edited) one, not the store's stale copy.
    expect(noteCall[0]).toMatchObject({
      content: '{"type":"doc","edited":true}',
    });
    expect(noteCall[0]).not.toHaveProperty("sourceUri");
    expect(noteCall[1]).toMatchObject({
      restoreState: snapshots["note-a"]!.restoreState,
    });
  });

  it.each([
    [
      '[{"id":"a","content":"x\\ud83d"},{"id":"b","content":"y"}]',
      '[{"id":"a","content":"x�"},{"id":"b","content":"y"}]',
    ],
    ["[1e999,2]", "[null,2]"],
  ])(
    "未配置ビート %s は、読める形にして取り消しに全件渡す",
    async (unplacedBeatsDoc, expected) => {
      vi.spyOn(debugLog, "warn").mockImplementation(() => {});
      vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValueOnce({
        ...snapshots["scene-a"]!,
        restoreState: { intent: "goal", unplacedBeatsDoc },
      });

      await deleteAndUndo([sceneNode]);

      expect(vi.mocked(api.createNode).mock.lastCall?.[1]).toMatchObject({
        restoreState: { intent: "goal", unplacedBeatsDoc: expected },
      });
    },
  );

  it.each(["not-json", "{}", "null"])(
    "未配置ビート %s は控えに保持し、取り消しには残りの列を渡して記録する",
    async (unplacedBeatsDoc) => {
      const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
      const restoreState = { intent: "goal", unplacedBeatsDoc };
      vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValueOnce({
        ...snapshots["scene-a"]!,
        restoreState,
      });
      await deleteAndUndo([sceneNode]);
      expect(captureSceneDeletion).toHaveBeenLastCalledWith(
        expect.objectContaining({ beats: unplacedBeatsDoc }),
      );
      expect(restoreState.unplacedBeatsDoc).toBe(unplacedBeatsDoc);
      const options = vi.mocked(api.createNode).mock.calls[0]![1];
      expect(options?.restoreState).toEqual({ intent: "goal" });
      expect(warn).toHaveBeenCalledWith(
        "tree",
        "undo unplacedBeatsDoc not restorable as is",
        sceneNode.id,
      );
      warn.mockRestore();
    },
  );

  it("restores the external-file link only while no other node points at the file", async () => {
    // (1) delete, then undo with nothing in between: the link comes back.
    await deleteAndUndo([sceneNode]);
    expect(api.findNodeIdBySourceUri).toHaveBeenCalledWith(
      "proj-1",
      "external-root://r/a.md",
      "scene-a",
    );
    expect(vi.mocked(api.createNode).mock.calls[0]![0]).toMatchObject({
      sourceUri: "external-root://r/a.md",
      sourceMtime: "2026-01-02T00:00:00Z",
    });
    // restored: the store keeps the link it had
    expect(
      useTreeStore.getState().nodes.find((n) => n.id === "scene-a"),
    ).toMatchObject({ sourceUri: "external-root://r/a.md" });

    // (2) a reconcile made a node for the same file in between: not restored.
    useGlobalHistoryStore.getState().clear();
    vi.mocked(api.findNodeIdBySourceUri).mockResolvedValue("reconciled-node");
    await deleteAndUndo([sceneNode]);
    const call = vi.mocked(api.createNode).mock.calls[0]!;
    expect(call[0]).not.toHaveProperty("sourceUri");
    expect(call[0]).not.toHaveProperty("sourceMtime");
    // the rest of the row still comes back
    expect(call[1]).toMatchObject({
      restoreState: snapshots["scene-a"]!.restoreState,
    });
    // and the store drops the link too: it must match the database row
    expect(
      useTreeStore.getState().nodes.find((n) => n.id === "scene-a"),
    ).toMatchObject({ sourceUri: null, sourceMtime: null });

    // (3) it cannot be determined: left off, as an Undo always did.
    useGlobalHistoryStore.getState().clear();
    vi.mocked(api.findNodeIdBySourceUri).mockRejectedValue(new Error("db"));
    await deleteAndUndo([sceneNode]);
    expect(vi.mocked(api.createNode).mock.calls[0]![0]).not.toHaveProperty(
      "sourceUri",
    );
    vi.mocked(api.findNodeIdBySourceUri).mockResolvedValue(null);
  });

  it("解除後の取り消しは本文だけを普通の場面として復元する", async () => {
    useTreeStore.setState({ nodes: [{ ...sceneNode, sortOrder: "a.md" }] });
    await useTreeStore.getState().deleteNode(sceneNode.id);
    useExternalRootStore.getState().setRoots([]);
    await useGlobalHistoryStore.getState().past.at(-1)!.undo();
    const input = vi.mocked(api.createNode).mock.calls.at(-1)![0];
    expect(input).not.toHaveProperty("sourceUri");
    expect(input).not.toHaveProperty("sourceMtime");
    expect(input).toMatchObject({ content: "scene-body", sortOrder: "a0" });
    expect(useTreeStore.getState().nodes[0]).toMatchObject({
      sourceUri: null,
      sourceMtime: null,
      sortOrder: "a0",
    });
  });

  it("部分木の取り消しでは解除後の同じ親の場面に別々の並び値を付ける", async () => {
    const folder = { ...baseNode, id: "parent" };
    const first = { ...sceneNode, parentId: folder.id, sortOrder: "a.md" };
    const second = {
      ...first,
      id: "scene-b",
      sortOrder: "b.md",
      sourceUri: "external-root://r/b.md",
    };
    const local = { ...first, id: "local", sourceUri: null, sortOrder: "a0" };
    useTreeStore.setState({ nodes: [folder, first, second, local] });
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockImplementation(async (id) =>
      id === second.id
        ? { ...snapshots[first.id], sourceUri: second.sourceUri }
        : (snapshots[id] ?? null),
    );
    await useTreeStore.getState().deleteNode(folder.id);
    useExternalRootStore.getState().setRoots([]);
    await useGlobalHistoryStore.getState().past.at(-1)!.undo();
    expect(
      useTreeStore
        .getState()
        .nodes.filter((n) => n.parentId === folder.id)
        .map((n) => n.sortOrder)
        .sort(),
    ).toEqual(["Zz", "a0", "a1"]);
    const keyOf = (id: string) =>
      useTreeStore.getState().nodes.find((n) => n.id === id)!.sortOrder;
    expect([keyOf(first.id), keyOf(local.id), keyOf(second.id)]).toEqual([
      "Zz",
      "a0",
      "a1",
    ]);
  });

  it("解除後の取り消しは章の中を元の鍵の順に並べる", async () => {
    const chapter = { ...baseNode, id: "chapter" };
    const child = (
      id: string,
      nodeType: "folder" | "scene",
      sortOrder: string,
      parentId = chapter.id,
    ) => ({
      ...baseNode,
      id,
      nodeType,
      sortOrder,
      parentId,
      sourceUri: `external-root://r/${id}`,
    });
    const local = {
      ...child("local", "scene", "a0V"),
      sourceUri: null,
    };
    // 取得順は名前の順と違う。
    const nodes = [
      chapter,
      child("sub2", "folder", "a1"),
      child("c", "scene", "c.md"),
      child("y", "scene", "y.md", "sub1"),
      child("a", "scene", "a.md"),
      child("sub1", "folder", "a0"),
      local,
      child("x", "scene", "x.md", "sub1"),
      child("b", "scene", "b.md"),
    ];
    useTreeStore.setState({ nodes });
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValue(null);
    await useTreeStore.getState().deleteNode(chapter.id);
    useExternalRootStore.getState().setRoots([]);
    vi.mocked(api.createNode).mockClear();
    await useGlobalHistoryStore.getState().past.at(-1)!.undo();
    const created = new Map(
      vi
        .mocked(api.createNode)
        .mock.calls.map(([input]) => [input.id, input.sortOrder!]),
    );
    const order = (parentId: string) =>
      useTreeStore
        .getState()
        .nodes.filter((n) => n.parentId === parentId)
        .sort((l, r) => cmpKeys(l.sortOrder, r.sortOrder))
        .map((n) => {
          expect(n.sortOrder).toBe(created.get(n.id));
          expect(n.sortOrder).toMatch(/^[A-Za-z0-9]+$/);
          return n.id;
        });
    expect(order(chapter.id)).toEqual(["a", "sub1", "local", "sub2", "b", "c"]);
    expect(order("sub1")).toEqual(["x", "y"]);
    expect([created.get("sub1"), created.get("sub2")]).toEqual(["a0", "a1"]);
    expect(created.get("local")).toBe("a0V");
  });

  it("取り消しで今の兄弟と同じ鍵は元の位置の鍵に付け直す", async () => {
    const folder = { ...sceneNode, id: "folder", nodeType: "folder" as const };
    const plain = { ...baseNode, nodeType: "scene" as const, sourceUri: null };
    const first = { ...plain, id: "first", sortOrder: "a0" };
    const second = { ...plain, id: "second", sortOrder: "a1" };
    useTreeStore.setState({
      nodes: [{ ...folder, sortOrder: "a2", sourceUri: null }, first, second],
    });
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValue(null);
    await useTreeStore.getState().deleteNode(second.id);
    useTreeStore.setState((state) => ({
      nodes: [...state.nodes, { ...plain, id: "later", sortOrder: "a1" }],
    }));
    await useGlobalHistoryStore.getState().past.at(-1)!.undo();
    expect(
      useTreeStore
        .getState()
        .nodes.filter((n) => n.parentId === null)
        .sort((l, r) => cmpKeys(l.sortOrder, r.sortOrder))
        .map((n) => n.id),
    ).toEqual(["first", "second", "later", "folder"]);
    const keys = useTreeStore.getState().nodes.map((n) => n.sortOrder);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("外部フォルダと関係のない削除の取り消しは、使えない形の鍵もそのまま戻す", async () => {
    const plain = { ...baseNode, nodeType: "scene" as const, sourceUri: null };
    useTreeStore.setState({
      nodes: [
        { ...plain, id: "first", sortOrder: "a0" },
        { ...plain, id: "legacy", sortOrder: "z0" },
      ],
    });
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValue(null);
    await useTreeStore.getState().deleteNode("legacy");
    vi.mocked(api.createNode).mockClear();
    await useGlobalHistoryStore.getState().past.at(-1)!.undo();
    expect(vi.mocked(api.createNode).mock.calls.at(-1)![0].sortOrder).toBe(
      "z0",
    );
  });

  it("取り消しの再試行は、残りの項目を今の兄弟に合わせて採番する", async () => {
    const plain = { ...baseNode, nodeType: "scene" as const, sourceUri: null };
    const folder = { ...baseNode, id: "folder", sourceUri: null };
    const child = { ...plain, parentId: folder.id };
    useTreeStore.setState({
      nodes: [
        folder,
        { ...child, id: "first", sortOrder: "a0" },
        { ...child, id: "second", sortOrder: "a1" },
      ],
    });
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValue(null);
    await useTreeStore.getState().deleteNode(folder.id);
    const create = vi.mocked(api.createNode).getMockImplementation()!;
    let failOnce = true;
    vi.mocked(api.createNode).mockImplementation((input, ...rest) => {
      if (input.id === "second" && failOnce) {
        failOnce = false;
        return Promise.reject(new Error("busy"));
      }
      return create(input, ...rest);
    });
    const command = useGlobalHistoryStore.getState().past.at(-1)!;
    await expect(command.undo()).rejects.toThrow("busy");
    useTreeStore.setState((state) => ({
      nodes: [...state.nodes, { ...child, id: "later", sortOrder: "a1" }],
    }));
    await command.undo();
    const children = useTreeStore
      .getState()
      .nodes.filter((n) => n.parentId === folder.id)
      .sort((l, r) => cmpKeys(l.sortOrder, r.sortOrder));
    expect(children.map((n) => n.id)).toEqual(["first", "second", "later"]);
    expect(new Set(children.map((n) => n.sortOrder)).size).toBe(3);
  });

  it("同じファイルを別の場面が使っていても通常の並び値で復元する", async () => {
    const sibling = { ...sceneNode, id: "other", sortOrder: "az.md" };
    useTreeStore.setState({ nodes: [sceneNode, sibling] });
    await useTreeStore.getState().deleteNode(sceneNode.id);
    vi.mocked(api.findNodeIdBySourceUri).mockResolvedValueOnce(sibling.id);
    await useGlobalHistoryStore.getState().past.at(-1)!.undo();
    expect(vi.mocked(api.createNode).mock.calls.at(-1)![0].sortOrder).toBe(
      "a0",
    );
  });

  it("mirrors the link that went into the row, not an older one the store held", async () => {
    // The store's node is behind the database (a file was renamed outside the
    // store); the row gets the database's value, so the store must take it.
    await deleteAndUndo([
      {
        ...sceneNode,
        sourceUri: "external-root://r/older.md",
        sourceMtime: "2025-01-01T00:00:00Z",
      },
    ]);
    expect(vi.mocked(api.createNode).mock.calls[0]![0]).toMatchObject({
      sourceUri: "external-root://r/a.md",
    });
    expect(
      useTreeStore.getState().nodes.find((n) => n.id === "scene-a"),
    ).toMatchObject({
      sourceUri: "external-root://r/a.md",
      sourceMtime: "2026-01-02T00:00:00Z",
    });
  });

  it("refuses the delete when a scene's row cannot be read, so an Undo cannot put its fields back", async () => {
    useTreeStore.setState({ nodes: [sceneNode] });
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockRejectedValue(
      new Error("db unavailable"),
    );
    vi.mocked(api.loadSceneContent).mockResolvedValue("scene-body");
    try {
      await expect(
        useTreeStore.getState().deleteNode(sceneNode.id, {
          confirmed: CONFIRMED_IN_EXISTING_DIALOG,
        }),
      ).resolves.toBe(false);
    } finally {
      vi.mocked(api.loadTreeNodeRestoreSnapshot)
        .mockReset()
        .mockResolvedValue(null);
    }
    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().nodes.map((n) => n.id)).toContain(
      sceneNode.id,
    );
  });

  it("削除前の名前の変更を再作成後にも取り消し、やり直せる", async () => {
    useTreeStore.setState({ nodes: [sceneNode] });
    vi.mocked(api.createNode).mockResolvedValueOnce({
      ...sceneNode,
      version: 37,
    } as never);
    const history = useGlobalHistoryStore.getState;
    const tree = useTreeStore.getState;
    vi.mocked(api.updateNode).mockResolvedValueOnce({
      title: "改題",
    } as never);
    await tree().updateNodeTitle(sceneNode.id, "改題");
    await tree().deleteNode(sceneNode.id);
    await history().undo();
    await history().undo();
    expect(tree().nodes[0]).toMatchObject({
      title: sceneNode.title,
      version: 37,
    });
    await history().redo();
    expect(tree().nodes[0]).toMatchObject({ title: "改題", version: 37 });
  });

  it("takes version, updatedAt and a nulled Codex reference from the re-created row", async () => {
    vi.mocked(api.createNode).mockImplementation((node) =>
      Promise.resolve({
        ...node,
        version: 37,
        updatedAt: "2026-11-24T00:00:00Z",
        povCharacterId: null,
        locationId: "place-1",
      } as never),
    );
    await deleteAndUndo([{ ...sceneNode, povCharacterId: "pov-gone" }]);
    expect(useTreeStore.getState().nodes).toContainEqual(
      expect.objectContaining({
        id: "scene-a",
        version: 37,
        updatedAt: "2026-11-24T00:00:00Z",
        povCharacterId: null,
        locationId: "place-1",
        // everything else is the store's node
        storyTimeOrder: "stale-in-store",
      }),
    );
  });

  it("does not put undefined into the store when the response lacks a token", async () => {
    await deleteAndUndo([sceneNode]);
    const restored = useTreeStore
      .getState()
      .nodes.find((node) => node.id === "scene-a")!;
    expect(restored.updatedAt).toBe("2026-01-01T00:00:00Z");
  });

  it("reads the row again before a redo, so the next undo restores what that redo deleted", async () => {
    useTreeStore.setState({ nodes: [noteNode] });
    await useTreeStore.getState().deleteNode(noteNode.id);
    const command = useGlobalHistoryStore.getState().past.at(-1)!;
    await command.undo();
    snapshots["note-a"] = {
      ...snapshots["note-a"]!,
      content: '{"type":"doc","edited":"again"}',
    };
    await command.redo();
    vi.mocked(api.createNode).mockClear();
    await command.undo();
    expect(vi.mocked(api.createNode).mock.calls[0]![0]).toMatchObject({
      content: '{"type":"doc","edited":"again"}',
    });
  });

  it("削除のやり直しの途中で作品の復元の通知を受けても、削除は redo として送る", async () => {
    useTreeStore.setState({ nodes: [noteNode] });
    const history = useGlobalHistoryStore.getState;
    await useTreeStore.getState().deleteNode(noteNode.id);
    await history().undo();
    vi.mocked(api.deleteNode).mockClear();
    // 削除を送る前の、最後の待ちの間に通知が届く。
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockImplementationOnce(
      async () => {
        clearHistoryForRestore([
          { sequence: 5, opType: "project.snapshot.restore" } as ChangeEventRow,
        ]);
        return null;
      },
    );

    await history().redo();
    resetFeedReadState();

    expect(vi.mocked(api.deleteNode).mock.calls[0]![2]).toMatchObject({
      writeContext: { origin: "redo" },
    });
    expect(history()).toMatchObject({
      isReplaying: false,
      past: [],
      future: [],
    });
  });

  it("reads the stickies before each delete and restores them after the re-create", async () => {
    useTreeStore.setState({ nodes: [noteNode] });
    await useTreeStore.getState().deleteNode(noteNode.id);
    expect(stickyMemory.capture).toHaveBeenLastCalledWith(
      noteNode.id,
      treeStickyKeys(noteNode.id),
    );
    expect(order(stickyMemory.capture)).toBeLessThan(
      order(vi.mocked(api.deleteNode)),
    );

    const command = useGlobalHistoryStore.getState().past.at(-1)!;
    await command.undo();
    expect(stickyMemory.restore).toHaveBeenLastCalledWith(
      noteNode.id,
      undefined,
    );
    expect(order(stickyMemory.restore)).toBeGreaterThan(
      order(vi.mocked(api.createNode)),
    );

    stickyMemory.capture.mockClear();
    await command.redo();
    expect(stickyMemory.capture).toHaveBeenCalledTimes(1);
    expect(order(stickyMemory.capture)).toBeLessThan(
      order(vi.mocked(api.deleteNode)),
    );
  });

  it("passes the stickies read before the delete to the Trash record", async () => {
    const remembered = [{ id: "sticky-1" }];
    stickyMemory.captured.mockReturnValueOnce(remembered);
    // 渡す引数だけを見る。記録の組み立ては captureHooks.test.ts。
    vi.mocked(captureSceneDeletion).mockImplementationOnce(() => undefined);
    useTreeStore.setState({ nodes: [sceneNode] });

    await useTreeStore.getState().deleteNode(sceneNode.id);

    expect(stickyMemory.captured).toHaveBeenLastCalledWith(sceneNode.id);
    // 読み終える前に取り出すと、付箋が空になる。
    expect(order(stickyMemory.capture)).toBeLessThan(
      order(stickyMemory.captured),
    );
    expect(captureSceneDeletion).toHaveBeenLastCalledWith(
      expect.objectContaining({ stickies: remembered }),
    );
  });

  it("moves the stickies to the database body when the file link is not restored", async () => {
    vi.mocked(api.findNodeIdBySourceUri).mockResolvedValue("reconciled-node");
    await deleteAndUndo([sceneNode]);
    expect(stickyMemory.restore).toHaveBeenLastCalledWith(
      sceneNode.id,
      toDatabaseTreeKey,
    );
  });
});

describe("treeStore delete confirm gate refusal", () => {
  it("deleteNode does not touch the repository when the gate declines", async () => {
    registerDeleteConfirmGate(async () => false);
    const scene = {
      ...baseNode,
      id: "gate-declined",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({ nodes: [scene], scenes: [scene] });

    await useTreeStore.getState().deleteNode(scene.id);

    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().nodes).toContainEqual(scene);
  });

  it("deleteNodes asks once and deletes nothing when the gate declines", async () => {
    const gate = vi.fn(async () => false);
    registerDeleteConfirmGate(gate);
    const a = { ...baseNode, id: "gate-a", nodeType: "scene" as const };
    const b = { ...baseNode, id: "gate-b", nodeType: "scene" as const };
    useTreeStore.setState({ nodes: [a, b], scenes: [a, b] });

    await useTreeStore.getState().deleteNodes([a.id, b.id]);

    expect(gate).toHaveBeenCalledTimes(1);
    expect(api.deleteNode).not.toHaveBeenCalled();
  });
});

describe("treeStore delete entrance: confirm token and project boundary", () => {
  it("a confirmed call does not ask the gate again", async () => {
    const gate = vi.fn(async () => false);
    registerDeleteConfirmGate(gate);
    const scene = {
      ...baseNode,
      id: "token-scene",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({ nodes: [scene], scenes: [scene] });

    await expect(
      useTreeStore.getState().deleteNodes([scene.id], {
        confirmed: CONFIRMED_IN_EXISTING_DIALOG,
        projectId: "proj-1",
      }),
    ).resolves.toBe(true);

    expect(gate).not.toHaveBeenCalled();
    expect(api.deleteNode).toHaveBeenCalledTimes(1);
  });

  it("a confirmed call from another project deletes nothing", async () => {
    const scene = {
      ...baseNode,
      id: "other-project-scene",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({ nodes: [scene], scenes: [scene] });

    await expect(
      useTreeStore.getState().deleteNodes([scene.id], {
        confirmed: CONFIRMED_IN_EXISTING_DIALOG,
        projectId: "proj-before-switch",
      }),
    ).resolves.toBe(false);

    expect(api.deleteNode).not.toHaveBeenCalled();
  });

  it("deletes nothing when the project changes while the gate is open", async () => {
    registerDeleteConfirmGate(async () => {
      // 確認の間に、利用者が別の作品へ切り替えた。
      useTreeStore.setState({ projectId: "proj-switched" });
      return true;
    });
    const scene = {
      ...baseNode,
      id: "switch-scene",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({ nodes: [scene], scenes: [scene] });

    await expect(useTreeStore.getState().deleteNode(scene.id)).resolves.toBe(
      false,
    );

    expect(api.deleteNode).not.toHaveBeenCalled();
  });

  it("returns true when the node was deleted", async () => {
    const scene = {
      ...baseNode,
      id: "returns-true",
      nodeType: "scene" as const,
    };
    useTreeStore.setState({ nodes: [scene], scenes: [scene] });

    await expect(useTreeStore.getState().deleteNode(scene.id)).resolves.toBe(
      true,
    );
  });
});

describe("treeStore delete result", () => {
  it("deleteNode returns true only when the subtree was deleted", async () => {
    useTreeStore.setState({
      nodes: [{ ...baseNode, id: "done-scene", nodeType: "scene" as const }],
    });
    await expect(
      useTreeStore.getState().deleteNode("done-scene"),
    ).resolves.toBe(true);
  });

  it("deleteNode returns false, and keeps the scene, when the native delete fails", async () => {
    useTreeStore.setState({
      nodes: [{ ...baseNode, id: "failed-scene", nodeType: "scene" as const }],
    });
    vi.mocked(api.deleteNode).mockRejectedValueOnce(new Error("forced"));
    await expect(
      useTreeStore.getState().deleteNode("failed-scene"),
    ).resolves.toBe(false);
    expect(useTreeStore.getState().nodes.map((n) => n.id)).toContain(
      "failed-scene",
    );
  });

  it("deleteNodes returns false when one of the deletes fails", async () => {
    useTreeStore.setState({
      nodes: [
        { ...baseNode, id: "many-a", nodeType: "scene" as const },
        { ...baseNode, id: "many-b", nodeType: "scene" as const },
      ],
    });
    vi.mocked(api.deleteNode).mockRejectedValueOnce(new Error("forced"));
    await expect(
      useTreeStore.getState().deleteNodes(["many-a", "many-b"]),
    ).resolves.toBe(false);
  });
});

describe("保存待ちの入力がある項目の削除", () => {
  let unsaved: Set<string>;
  // 閉じた画面に下書きだけが残る項目。
  let closed: Set<string>;
  const flush = vi.spyOn(autoSave, "flushAutoSavesForEntity");
  const pending = vi.spyOn(autoSave, "hasPendingOrFailedAutoSaveForEntity");
  const open = vi.spyOn(autoSave, "hasUnsavedOpenEditorForEntity");
  const pause = vi.spyOn(autoSave, "pauseClosedDraftsForEntity");
  const guard = vi.spyOn(pendingGuard, "guardInlineAiPending");
  const revision = vi.spyOn(workspace, "getWorkspaceBindingRevision");

  beforeEach(() => {
    useTreeStore.setState({
      nodes: [
        { ...baseNode, id: "A", nodeType: "scene" as const },
        { ...baseNode, id: "F", nodeType: "folder" as const },
        { ...baseNode, id: "INNER", parentId: "F", nodeType: "note" as const },
      ],
    });
    unsaved = new Set(["A", "INNER"]);
    closed = new Set();
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValue(null);
    pending.mockImplementation((_kind, id) => unsaved.has(id));
    open.mockImplementation((_kind, id) => unsaved.has(id) && !closed.has(id));
    flush.mockImplementation(async (_kind, id) => void unsaved.delete(id));
    guard.mockReturnValue(false);
    revision.mockReturnValue(1);
  });
  afterEach(() => {
    for (const spy of [flush, pending, open, pause, guard, revision])
      spy.mockReset();
  });
  afterAll(() => {
    for (const spy of [flush, pending, open, pause, guard, revision])
      spy.mockRestore();
  });

  const remove = {
    章: () => useTreeStore.getState().deleteNode("F"),
    まとめて: () => useTreeStore.getState().deleteNodes(["A", "F"]),
  };
  const both = ["章", "まとめて"] as const;

  it.each(both)("%s：中の入力まで保存してから読み、削除する", async (kind) => {
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockImplementation(async () => {
      expect(unsaved.has("INNER")).toBe(false);
      return null;
    });
    vi.mocked(api.checkTreeNodeRestoreRows).mockImplementationOnce(async () =>
      expect([...unsaved]).toEqual([]),
    );
    await expect(remove[kind]()).resolves.toBe(true);
    expect(flush.mock.calls).toEqual(
      (kind === "章" ? ["INNER"] : ["A", "INNER"]).map((id) => ["tree", id]),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(both)(
    "%s：1 つでも保存できなければ何も削除せず、1 回だけ知らせる",
    async (kind) => {
      flush.mockImplementation(async (_kind, id) => {
        if (id === "INNER") throw new Error("save");
        unsaved.delete(id);
      });
      await expect(remove[kind]()).resolves.toBe(false);
      expect(api.deleteNode).not.toHaveBeenCalled();
      expect(vi.mocked(toast.error).mock.calls).toEqual([
        [i18next.t("tree.errors.deleteFailed")],
      ]);
    },
  );

  it("保存を待つ間に、選んだ別の項目へ打たれた時は削除しない", async () => {
    flush.mockImplementation(async (_kind, id) => {
      unsaved.delete(id);
      if (id === "INNER") unsaved.add("A");
    });
    await expect(remove.まとめて()).resolves.toBe(false);
    expect(api.deleteNode).not.toHaveBeenCalled();
  });

  it.each(both)(
    "%s：閉じた画面の下書きは 1 回だけ保存を試み、保存できなくても削除する",
    async (kind) => {
      closed.add("INNER");
      flush.mockImplementation(async (_kind, id) => {
        if (id === "INNER") throw new Error("save");
        unsaved.delete(id);
      });
      await expect(remove[kind]()).resolves.toBe(true);
      expect(flush.mock.calls.filter(([, id]) => id === "INNER")).toHaveLength(
        1,
      );
      expect(useTreeStore.getState().nodes.map(({ id }) => id)).toEqual(
        kind === "章" ? ["A"] : [],
      );
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("閉じた画面の下書きは、消した時と入れ直す前に、書かれない状態にする", async () => {
    const order: string[] = [];
    pause.mockImplementation(async (_kind, id) => {
      // 走っている途中の保存が終わるまで、入れ直さない。
      await new Promise((done) => setTimeout(done));
      order.push(`止める ${id}`);
    });
    vi.mocked(api.deleteNode).mockImplementationOnce(async () => {
      order.push("削除");
      return {
        changeEventUid: "event",
        maintenanceTransactionId: "transaction",
        undoJournalId: "journal",
        deletedIds: ["F", "INNER"],
      };
    });
    vi.mocked(api.createNode).mockImplementation(async (node) => {
      order.push(`入れ直す ${node.id}`);
      return node as never;
    });
    await expect(remove.章()).resolves.toBe(true);
    await useGlobalHistoryStore.getState().undo();
    expect(order).toEqual([
      "削除",
      "止める F",
      "止める INNER",
      "止める F",
      "入れ直す F",
      "止める INNER",
      "入れ直す INNER",
    ]);
  });

  it.each([
    ["閉じた画面の下書きを保存できなくても、削除する", true],
    ["開いている画面の入力を保存できなければ、削除しない", false],
  ])("削除のやり直し：%s", async (_name, draftOnly) => {
    vi.mocked(api.createNode).mockImplementation(async (node) => node as never);
    await expect(remove.章()).resolves.toBe(true);
    await useGlobalHistoryStore.getState().undo();
    unsaved.add("INNER");
    if (draftOnly) closed.add("INNER");
    flush.mockReset().mockRejectedValue(new Error("save"));
    vi.mocked(api.deleteNode).mockClear();

    await useGlobalHistoryStore.getState().redo();

    // やり直しは、どの項目にも書き終えを呼ぶ。保存待ちの無い F の失敗では止めない。
    expect(flush.mock.calls.map(([, id]) => id)).toEqual(["F", "INNER"]);
    expect(api.deleteNode).toHaveBeenCalledTimes(draftOnly ? 1 : 0);
    expect(
      useTreeStore
        .getState()
        .nodes.map(({ id }) => id)
        .sort(),
    ).toEqual(draftOnly ? ["A"] : ["A", "F", "INNER"]);
    expect(vi.mocked(toast.error).mock.calls).toEqual(
      draftOnly ? [] : [[i18next.t("map.history.draftFlushFailed")]],
    );
  });

  it("削除のやり直し：保存を待つ間に、書き終えた項目へ打たれた時は削除しない", async () => {
    vi.mocked(api.createNode).mockImplementation(async (node) => node as never);
    useTreeStore.setState(({ nodes }) => ({
      nodes: [...nodes, { ...baseNode, id: "LAST", parentId: "F" }],
    }));
    unsaved.clear();
    await expect(remove.章()).resolves.toBe(true);
    await useGlobalHistoryStore.getState().undo();
    unsaved = new Set(["INNER", "LAST"]);
    flush.mockReset().mockImplementation(async (_kind, id) => {
      unsaved.delete(id);
      if (unsaved.size === 0) unsaved.add(flush.mock.calls[0]![1]);
    });
    vi.mocked(api.deleteNode).mockClear();

    await useGlobalHistoryStore.getState().redo();

    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [i18next.t("map.history.draftFlushFailed")],
    ]);
  });

  it.each(both)(
    "%s：あらすじと狙いも保存してから削除し、開いている欄の分を保存できない時だけ削除しない",
    async (kind) => {
      unsaved.clear();
      let failing = true;
      let onScreen = true;
      const persist = vi.fn(async () => {
        if (failing) throw new Error("save");
      });
      const type = () =>
        schedulePendingSynopsisSave({
          key: "tree-synopsis\u0000INNER",
          owner: Symbol("欄"),
          value: "あらすじ",
          persist,
          isOpen: () => onScreen,
        });
      try {
        type();
        await expect(remove[kind]()).resolves.toBe(false);
        expect(api.deleteNode).not.toHaveBeenCalled();
        expect(vi.mocked(toast.error).mock.calls).toEqual([
          [i18next.t("tree.errors.deleteFailed")],
        ]);
        // 保存できるようになれば、書き終えてから削除する。
        failing = false;
        persist.mockClear();
        vi.mocked(api.deleteNode).mockImplementationOnce(async () => {
          expect(persist).toHaveBeenCalledOnce();
          return undefined as never;
        });
        await expect(remove[kind]()).resolves.toBe(true);

        // 閉じた欄に残る失敗では止めない。
        useTreeStore.setState({
          nodes: [
            { ...baseNode, id: "A", nodeType: "scene" as const },
            { ...baseNode, id: "F", nodeType: "folder" as const },
            {
              ...baseNode,
              id: "INNER",
              parentId: "F",
              nodeType: "note" as const,
            },
          ],
        });
        failing = true;
        onScreen = false;
        type();
        await expect(remove[kind]()).resolves.toBe(true);
        expect(toast.error).toHaveBeenCalledOnce();
      } finally {
        _resetPendingSynopsisSavesForTests();
      }
    },
  );

  it("削除のやり直し：開いている欄のあらすじを保存できなければ、削除しない", async () => {
    vi.mocked(api.createNode).mockImplementation(async (node) => node as never);
    unsaved.clear();
    await expect(remove.章()).resolves.toBe(true);
    const history = useGlobalHistoryStore.getState;
    await history().undo();
    vi.mocked(api.deleteNode).mockClear();
    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000INNER",
      owner: Symbol("欄"),
      value: "あらすじ",
      persist: () => Promise.reject(new Error("save")),
    });
    try {
      await history().redo();
      expect(api.deleteNode).not.toHaveBeenCalled();
      expect(history().canRedo).toBe(true);
      expect(vi.mocked(toast.error).mock.calls).toEqual([
        [i18next.t("map.history.draftFlushFailed")],
      ]);
    } finally {
      _resetPendingSynopsisSavesForTests();
    }
  });

  it("閉じた画面の本文を保存できなくても、あらすじは保存してから削除する", async () => {
    unsaved = new Set(["INNER"]);
    closed.add("INNER");
    flush.mockRejectedValue(new Error("save"));
    const persist = vi.fn().mockResolvedValue(undefined);
    schedulePendingSynopsisSave({
      key: "tree-synopsis\u0000INNER",
      owner: Symbol("欄"),
      value: "あらすじ",
      persist,
    });
    try {
      await expect(remove.章()).resolves.toBe(true);
      expect(persist).toHaveBeenCalledOnce();
    } finally {
      _resetPendingSynopsisSavesForTests();
    }
  });

  it("まとめての削除の途中で木から外れた項目に入力が残っていても、残りを削除する", async () => {
    flush.mockImplementation(async (_kind, id) => {
      if (id === "INNER") {
        useTreeStore.setState(({ nodes }) => ({
          nodes: nodes.filter((node) => node.id === "A"),
        }));
        throw new Error("save");
      }
      unsaved.delete(id);
    });
    await expect(remove.まとめて()).resolves.toBe(true);
    expect(vi.mocked(api.deleteNode).mock.calls.map(([id]) => id)).toEqual([
      "A",
    ]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  describe("木に無い保管中の場面", () => {
    const archived = vi.fn(async () => true);
    const removeArchived = () =>
      useTreeStore.getState().deleteNode("KEPT", {
        withArchivedScene: archived,
      });
    beforeEach(() => {
      unsaved = new Set(["KEPT"]);
      archived.mockClear();
    });

    it("保存を済ませてから削除へ進む", async () => {
      archived.mockImplementationOnce(async () => unsaved.size === 0);
      await expect(removeArchived()).resolves.toBe(true);
      expect(flush.mock.calls).toEqual([["tree", "KEPT"]]);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("開いている画面の入力を保存できなければ、削除せずに知らせる", async () => {
      flush.mockRejectedValue(new Error("save"));
      await expect(removeArchived()).resolves.toBe(false);
      expect(archived).not.toHaveBeenCalled();
      expect(vi.mocked(toast.error).mock.calls).toEqual([
        [i18next.t("tree.errors.deleteFailed")],
      ]);
    });

    it("閉じた画面の下書きは、保存できなくても削除へ進む", async () => {
      closed.add("KEPT");
      flush.mockRejectedValue(new Error("save"));
      await expect(removeArchived()).resolves.toBe(true);
      expect(archived).toHaveBeenCalledOnce();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  it("保存を待つ間に章へ移った項目の入力が残っていれば削除しない", async () => {
    flush.mockImplementation(async (_kind, id) => {
      unsaved.delete(id);
      useTreeStore.setState(({ nodes }) => ({
        nodes: nodes.map((node) =>
          node.id === "A" ? { ...node, parentId: "F" } : node,
        ),
      }));
    });
    await expect(remove.章()).resolves.toBe(false);
    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it("保存を待つ間に項目が木から外れていたら、知らせを出さない", async () => {
    flush.mockImplementation(async () => {
      useTreeStore.setState(({ nodes }) => ({
        nodes: nodes.filter((node) => node.id === "A"),
      }));
      throw new Error("save");
    });
    await expect(remove.章()).resolves.toBe(false);
    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["作品", true],
    ["作品", false],
    ["作業場", true],
    ["作業場", false],
  ])(
    "保存を待つ間に%sが変わったら、削除も知らせもしない（保存の成功: %s）",
    async (changed, succeeds) => {
      flush.mockImplementation(async (_kind, id) => {
        if (changed === "作品") useTreeStore.setState({ projectId: "next" });
        else revision.mockReturnValue(2);
        if (!succeeds) throw new Error("save");
        unsaved.delete(id);
      });
      await expect(remove.章()).resolves.toBe(false);
      expect(api.deleteNode).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it.each(both)("%s：AI の提案が保留中なら保存も始めない", async (kind) => {
    guard.mockReturnValue(true);
    await expect(remove[kind]()).resolves.toBe(false);
    expect(flush).not.toHaveBeenCalled();
    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(both)("%s：保存待ちが無ければ保存を呼ばない", async (kind) => {
    unsaved.clear();
    await expect(remove[kind]()).resolves.toBe(true);
    expect(flush).not.toHaveBeenCalled();
  });
});

describe("treeStore deleteNodes over a selection", () => {
  it("skips an id that went with an earlier item's subtree and deletes the rest", async () => {
    // 展開した F の配下に S1・S2、その後ろに T。選択は F・S1・S2・T の順。
    useTreeStore.setState({
      nodes: [
        { ...baseNode, id: "F", nodeType: "folder" as const },
        { ...baseNode, id: "S1", parentId: "F", nodeType: "scene" as const },
        { ...baseNode, id: "S2", parentId: "F", nodeType: "scene" as const },
        { ...baseNode, id: "T", nodeType: "scene" as const },
      ],
    });
    await expect(
      useTreeStore.getState().deleteNodes(["F", "S1", "S2", "T"]),
    ).resolves.toBe(true);
    const deleted = vi.mocked(api.deleteNode).mock.calls.map((call) => call[0]);
    expect(deleted).toEqual(["F", "T"]);
    expect(useTreeStore.getState().nodes).toEqual([]);
  });

  it.each([
    { name: "選んだメモ", unreadable: "N", bodyToo: false },
    { name: "選んだ章の中のメモ", unreadable: "INNER", bodyToo: false },
    { name: "選んだ場面の行と本文", unreadable: "S", bodyToo: true },
  ])(
    "$name を読めない時は、どの項目も削除せずに 1 回だけ知らせる",
    async ({ unreadable, bodyToo }) => {
      const nodes = [
        { ...baseNode, id: "A", nodeType: "scene" as const },
        { ...baseNode, id: "N", nodeType: "note" as const },
        { ...baseNode, id: "S", nodeType: "scene" as const },
        { ...baseNode, id: "F", nodeType: "folder" as const },
        { ...baseNode, id: "INNER", parentId: "F", nodeType: "note" as const },
      ];
      useTreeStore.setState({ nodes });
      const row = vi.mocked(api.loadTreeNodeRestoreSnapshot);
      const body = vi.mocked(api.loadSceneContent);
      vi.mocked(api.checkTreeNodeRestoreRows).mockRejectedValueOnce(
        new Error("read"),
      );
      row.mockImplementation(async (id) => {
        if (id === unreadable) throw new Error("read");
        return null;
      });
      body.mockImplementation(async (id) => {
        if (bodyToo && id === unreadable) throw new Error("read");
        return "";
      });
      try {
        await expect(
          useTreeStore.getState().deleteNodes(["A", "N", "S", "F"]),
        ).resolves.toBe(false);
      } finally {
        row.mockReset().mockResolvedValue(null);
        body.mockReset().mockResolvedValue("");
      }
      expect(api.deleteNode).not.toHaveBeenCalled();
      expect(captureSceneDeletion).not.toHaveBeenCalled();
      expect(useTreeStore.getState().nodes).toEqual(nodes);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(vi.mocked(toast.error).mock.calls).toEqual([
        [i18next.t("tree.errors.deleteFailed"), { description: "Error: read" }],
      ]);
    },
  );

  it("まとめての削除の前に、中の項目も含めて 1 回で読む", async () => {
    useTreeStore.setState({
      nodes: [
        { ...baseNode, id: "A", nodeType: "scene" as const },
        { ...baseNode, id: "F", nodeType: "folder" as const },
        { ...baseNode, id: "INNER", parentId: "F", nodeType: "note" as const },
        { ...baseNode, id: "OTHER", nodeType: "scene" as const },
      ],
    });
    const check = vi.mocked(api.checkTreeNodeRestoreRows);
    check.mockImplementationOnce(async () => {
      expect(api.loadTreeNodeRestoreSnapshot).not.toHaveBeenCalled();
      expect(api.deleteNode).not.toHaveBeenCalled();
    });
    await expect(useTreeStore.getState().deleteNodes(["A", "F"])).resolves.toBe(
      true,
    );
    expect(check.mock.calls).toEqual([[["A", "INNER"]]]);
  });

  it.each(["作品", "作業場"])(
    "読む間に%sが変わったら、削除も知らせもしない",
    async (changed) => {
      useTreeStore.setState({
        nodes: ["A", "B"].map((id) => ({
          ...baseNode,
          id,
          nodeType: "scene" as const,
        })),
      });
      const revision = vi.spyOn(workspace, "getWorkspaceBindingRevision");
      revision.mockReturnValue(1);
      vi.mocked(api.checkTreeNodeRestoreRows).mockImplementationOnce(
        async () => {
          if (changed === "作品") useTreeStore.setState({ projectId: "next" });
          else revision.mockReturnValue(2);
          throw new Error("read");
        },
      );
      vi.mocked(api.loadTreeNodeRestoreSnapshot).mockRejectedValueOnce(
        new Error("read"),
      );
      try {
        await expect(
          useTreeStore.getState().deleteNodes(["A", "B"]),
        ).resolves.toBe(false);
      } finally {
        revision.mockRestore();
      }
      expect(api.deleteNode).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("まとめての削除では、行を読めない場面が 1 つでもあれば、どれも消さない", async () => {
    useTreeStore.setState({
      nodes: ["A", "B"].map((id) => ({
        ...baseNode,
        id,
        nodeType: "scene" as const,
      })),
    });
    const row = vi.mocked(api.loadTreeNodeRestoreSnapshot);
    row.mockRejectedValue(new Error("read"));
    vi.mocked(api.checkTreeNodeRestoreRows).mockRejectedValueOnce(
      new Error("read"),
    );
    try {
      await expect(
        useTreeStore.getState().deleteNodes(["A", "B"]),
      ).resolves.toBe(false);
    } finally {
      row.mockReset().mockResolvedValue(null);
    }
    expect(toast.error).toHaveBeenCalled();
    expect(api.deleteNode).not.toHaveBeenCalled();
    expect(useTreeStore.getState().nodes.map((n) => n.id)).toEqual(["A", "B"]);
  });

  it("keeps going after a real failure, and returns false only then", async () => {
    useTreeStore.setState({
      nodes: [
        { ...baseNode, id: "A", nodeType: "scene" as const },
        { ...baseNode, id: "B", nodeType: "scene" as const },
        { ...baseNode, id: "C", nodeType: "scene" as const },
      ],
    });
    vi.mocked(api.loadTreeNodeRestoreSnapshot).mockResolvedValue(null);
    vi.mocked(api.deleteNode).mockImplementation(async (id: string) => {
      if (id === "B") throw new Error("forced");
      return {
        changeEventUid: "event",
        maintenanceTransactionId: "transaction",
        undoJournalId: "journal",
      };
    });
    await expect(
      useTreeStore.getState().deleteNodes(["A", "B", "C"]),
    ).resolves.toBe(false);
    const deleted = vi.mocked(api.deleteNode).mock.calls.map((call) => call[0]);
    expect(deleted).toEqual(["A", "B", "C"]);
    expect(useTreeStore.getState().nodes.map((n) => n.id)).toEqual(["B"]);
  });
});
