// @vitest-environment happy-dom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useAutoSave } from "@/hooks/useAutoSave";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  runTreeTopologyMutation,
  waitForTreeTopologyMutationsIdle,
} from "@/application/tree/treeTopologyMutationRegistry";
import i18next from "i18next";
import { toast } from "sonner";
import {
  applyAiTreeDialogPlan,
  applyAiTreePlan,
  AiTreePlanError,
} from "./applyPlan";
import type { AiTreePlan, ApplyContext } from "./types";
import type { TreeNodeData, NodeType } from "../treeStore";

const h = vi.hoisted(() => ({
  nodes: [] as unknown[],
  reloadImpl: vi.fn().mockResolvedValue(undefined),
  closeTab: vi.fn(),
  closeSecondaryTab: vi.fn(),
  get pushed() {
    return useGlobalHistoryStore.getState().past.at(-1);
  },
  stickyCapture: vi.fn(async (_id: string) => undefined),
  stickyRestore: vi.fn(async (_id: string) => undefined),
}));

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
// 付箋の読み戻しは別の試験。ここでは呼ぶ順序だけを見る（invoke の並びに混ぜない）。
vi.mock(
  "@/features/editor/stickies/ownerStickyMemory",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createOwnerStickyMemory: () => ({
      capture: h.stickyCapture,
      restore: h.stickyRestore,
    }),
  }),
);
vi.mock("../treeStore", () => ({
  useTreeStore: {
    getState: () => ({ nodes: h.nodes, reloadTreeOrThrow: h.reloadImpl }),
  },
}));
vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: () => ({
      closeTab: h.closeTab,
      closeSecondaryTab: h.closeSecondaryTab,
    }),
  },
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: vi.fn().mockReturnValue("test-session"),
}));

import { invoke } from "@/lib/tauri";
import {
  _resetTimelapseGenesisBarriersForTests,
  beginTimelapseGenesisBarrier,
} from "@/features/timelapse/genesisBarrier";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  runTreePlacement,
  setPlacementRefresh,
} from "@/application/tree/treePlacement";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

function ipcFailure(message: string, outcome: "failed" | "unknown"): Error {
  return Object.assign(new Error(message), { outcome });
}

function mkNode(p: {
  id: string;
  nodeType: NodeType;
  parentId: string | null;
  sortOrder: string;
}): TreeNodeData {
  return {
    projectId: "proj-1",
    title: p.id,
    synopsis: null,

    intent: null,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    sourceUri: null,
    sourceMtime: null,
    archivedAt: null,
    contextMode: null,
    aliases: null,
    excludedAliases: null,
    createdAt: "t",
    updatedAt: "t",
    version: 1,
    ...p,
  };
}

const ctx = (scopeOverride?: Partial<ApplyContext["scope"]>): ApplyContext => ({
  projectId: "proj-1",
  source: "ai",
  model: "test-model",
  traceId: "trace-1",
  scope: {
    allowedOps: ["create", "move", "rename"],
    rootRef: null,
    editableIds: new Set(["x1", "x2"]),
    ...scopeOverride,
  },
});

beforeEach(() => {
  _resetTimelapseGenesisBarriersForTests();
  publishCurrentProjectId("proj-1");
  const createdIds = new Set<string>();
  let receiptSequence = 0;
  (invoke as Mock)
    .mockClear()
    .mockImplementation(
      async (command: string, args: { payload: Record<string, unknown> }) => {
        receiptSequence += 1;
        const payload = args.payload;
        if (
          command === "ai_tree_plan_apply" ||
          command === "ai_tree_dialog_apply"
        ) {
          const creates = payload.creates as Array<{ id: string }>;
          const updates = payload.updates as Array<{
            id: string;
            baseVersion: number;
          }>;
          for (const create of creates) createdIds.add(create.id);
          return {
            versions: [
              ...creates.map((create) => ({ id: create.id, version: 1 })),
              ...updates.map((update) => ({
                id: update.id,
                version: update.baseVersion + 1,
              })),
            ],
            changeEventUid: String(payload.requestId),
            maintenanceTransactionId: `maintenance-${receiptSequence}`,
            undoJournalId: "tree-journal-1",
          };
        }
        if (command === "ai_tree_plan_undo") {
          const expected = payload.expectedVersions as Array<{
            id: string;
            version: number;
          }>;
          return {
            versions: expected
              .filter((entry) => !createdIds.has(entry.id))
              .map((entry) => ({ id: entry.id, version: entry.version + 1 })),
            changeEventUid: String(payload.requestId),
            maintenanceTransactionId: `maintenance-${receiptSequence}`,
            undoJournalId: "tree-journal-1",
          };
        }
        return {};
      },
    );
  h.nodes = [];
  h.reloadImpl = vi.fn().mockResolvedValue(undefined);
  h.closeTab.mockClear();
  h.closeSecondaryTab.mockClear();
  useGlobalHistoryStore.getState().clear();
  vi.mocked(toast.error).mockClear();
});

describe("applyAiTreePlan — orchestration", () => {
  const groupPlan: AiTreePlan = {
    kind: "reorganize",
    ops: [
      {
        op: "create",
        tempId: "tmp:g",
        parentRef: null,
        nodeType: "folder",
        title: "G",
      },
      { op: "move", nodeId: "x1", newParentRef: "tmp:g" },
      { op: "move", nodeId: "x2", newParentRef: "tmp:g" },
    ],
  };

  it("fails a cascade undo before Native when genesis is closed", async () => {
    h.nodes = [
      mkNode({ id: "x1", nodeType: "scene", parentId: null, sortOrder: "a0" }),
      mkNode({ id: "x2", nodeType: "scene", parentId: null, sortOrder: "a1" }),
    ];
    await applyAiTreePlan(groupPlan, ctx());
    (invoke as Mock).mockClear();
    const genesis = beginTimelapseGenesisBarrier("proj-1");
    genesis.fail(new Error("genesis failed"));

    await expect(h.pushed!.undo()).rejects.toMatchObject({
      name: "TimelapseGenesisBarrierError",
    });
    expect(invoke).not.toHaveBeenCalled();
  });
  const setGroupNodes = () => {
    h.nodes = [
      mkNode({ id: "x1", nodeType: "scene", parentId: null, sortOrder: "a0" }),
      mkNode({ id: "x2", nodeType: "scene", parentId: null, sortOrder: "a1" }),
    ];
  };

  it("throws AiTreePlanError on validation failure and writes nothing", async () => {
    const bad: AiTreePlan = {
      kind: "scaffold",
      ops: [
        {
          op: "create",
          tempId: "bad",
          parentRef: null,
          nodeType: "scene",
          title: "",
        },
      ],
    };
    await expect(
      applyAiTreePlan(bad, ctx({ allowedOps: ["create"] })),
    ).rejects.toBeInstanceOf(AiTreePlanError);
    expect(invoke).not.toHaveBeenCalled();
    expect(h.pushed).toBeUndefined();
  });

  it("forward が成功してから停止しても取り消しを一度だけ登録する", async () => {
    setGroupNodes();
    let stopped = false;
    const forward = (invoke as Mock).getMockImplementation()!;
    (invoke as Mock).mockImplementationOnce(async (...args) => {
      const receipt = await forward(...args);
      stopped = true;
      return receipt;
    });
    const history = useGlobalHistoryStore.getState();
    const push = vi.spyOn(history, "push");
    try {
      await applyAiTreePlan(groupPlan, {
        ...ctx(),
        turnGuard: { shouldAbort: () => stopped, assertCurrent: vi.fn() },
      });
      expect(stopped).toBe(true);
      expect(push).toHaveBeenCalledOnce();
    } finally {
      push.mockRestore();
    }
  });

  it("applies forward, reloads, records, and pushes a single undo", async () => {
    setGroupNodes();
    const res = await applyAiTreePlan(groupPlan, ctx());
    expect(invoke).toHaveBeenCalledTimes(1);
    expect((invoke as Mock).mock.calls[0][0]).toBe("ai_tree_plan_apply");
    expect(h.reloadImpl).toHaveBeenCalledTimes(1);
    expect(res.undoId).toBe("tree-journal-1");
    const payload = (invoke as Mock).mock.calls[0][1].payload;
    expect(payload).toMatchObject({
      projectId: "proj-1",
      surface: "in-app-agent",
      kind: "reorganize",
      redo: false,
      originalTransactionId: null,
      undoJournalId: null,
    });
    expect(payload.updates.map((update: { id: string }) => update.id)).toEqual([
      "x1",
      "x2",
    ]);
    expect(res.createdIds).toHaveLength(1);
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
  });

  it("undo sends the typed restore snapshot and closes created tabs", async () => {
    setGroupNodes();
    await applyAiTreePlan(groupPlan, ctx());
    (invoke as Mock).mockClear();
    useGlobalHistoryStore.setState({ isReplaying: true });
    await h.pushed!.undo();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect((invoke as Mock).mock.calls[0][0]).toBe("ai_tree_plan_undo");
    expect((invoke as Mock).mock.calls[0][1]).toMatchObject({
      payload: {
        projectId: "proj-1",
        originalTransactionId: "maintenance-1",
        undoJournalId: "tree-journal-1",
        expectedVersions: expect.arrayContaining([
          expect.objectContaining({ id: "x1" }),
          expect.objectContaining({ id: "x2" }),
          expect.objectContaining({ id: expect.any(String), version: 1 }),
        ]),
        updatedAt: expect.any(String),
      },
    });
    expect(h.closeTab).toHaveBeenCalled();
  });

  it("reads the created nodes' stickies before the undo and restores them after the redo", async () => {
    setGroupNodes();
    const { createdIds } = await applyAiTreePlan(groupPlan, ctx());
    (invoke as Mock).mockClear();
    h.stickyCapture.mockClear();
    h.stickyRestore.mockClear();
    useGlobalHistoryStore.setState({ isReplaying: true });

    await h.pushed!.undo();
    expect(h.stickyCapture.mock.calls.map((call) => call[0])).toEqual(
      createdIds,
    );
    expect(h.stickyCapture.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      (invoke as Mock).mock.invocationCallOrder[0],
    );
    expect(h.stickyRestore).not.toHaveBeenCalled();

    await h.pushed!.redo();
    expect(h.stickyRestore.mock.calls.map((call) => call[0])).toEqual(
      createdIds,
    );
    expect(h.stickyRestore.mock.invocationCallOrder[0]).toBeGreaterThan(
      (invoke as Mock).mock.invocationCallOrder.at(-1)!,
    );
  });

  it("still records + pushes undo when reload fails AFTER commit (M1: committed change must stay undoable)", async () => {
    setGroupNodes();
    h.reloadImpl = vi.fn().mockRejectedValue(new Error("reload failed"));
    // resync is best-effort: a post-commit reload failure must NOT reject the apply
    // nor orphan the committed change.
    const res = await applyAiTreePlan(groupPlan, ctx());
    expect(invoke).toHaveBeenCalledTimes(1); // forward bundle committed
    expect((invoke as Mock).mock.calls[0][0]).toBe("ai_tree_plan_apply");
    expect(h.pushed).toBeDefined();
    expect(res.createdIds).toHaveLength(1);
    expect(res.createdIds[0]).toBe(
      (invoke as Mock).mock.calls[0][1].payload.creates[0].id,
    );
    expect(res.undoId).toBe("tree-journal-1");
    expect(h.reloadImpl).toHaveBeenCalledOnce();
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
  });

  it("does NOT record or push when the forward commit itself fails (rolled back)", async () => {
    setGroupNodes();
    (invoke as Mock).mockRejectedValueOnce(
      ipcFailure("commit failed", "failed"),
    );
    await expect(applyAiTreePlan(groupPlan, ctx())).rejects.toThrow(
      "commit failed",
    );
    expect(h.pushed).toBeUndefined();
  });

  const rename: AiTreePlan = {
    kind: "reorganize",
    ops: [{ op: "rename", nodeId: "x1", title: "Renamed" }],
  };
  const renameContext = ctx({ rootRef: "f", editableIds: new Set(["x1"]) });
  function setRenameTree(parentId: string) {
    h.nodes = [
      mkNode({ id: "f", nodeType: "folder", parentId: null, sortOrder: "a0" }),
      mkNode({ id: "g", nodeType: "folder", parentId: null, sortOrder: "a1" }),
      mkNode({ id: "sub", nodeType: "folder", parentId: "f", sortOrder: "a0" }),
      mkNode({ id: "x1", nodeType: "scene", parentId, sortOrder: "a1" }),
    ];
  }

  const note = {
    ...mkNode({ id: "x1", nodeType: "note", parentId: null, sortOrder: "a0" }),
    contextMode: "always",
  };

  it("先行 undo の待ち中に hidden になったメモの改名は要求予約前に拒否する", async () => {
    h.nodes = [note];
    const history = useGlobalHistoryStore.getState();
    history.push({
      kind: "scenes",
      label: "先行編集",
      undo: vi.fn(),
      redo: vi.fn(),
    });
    const replay = history.undo();
    expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
    const uuid = vi.spyOn(crypto, "randomUUID");
    try {
      const pending = applyAiTreeDialogPlan(rename, ctx());
      h.nodes = [{ ...note, contextMode: "hidden" }];
      await replay;
      await expect(pending).rejects.toMatchObject({
        errors: [{ code: "out_of_scope", opIndex: 0 }],
      });
      expect(uuid).not.toHaveBeenCalled();
    } finally {
      uuid.mockRestore();
    }
    expect(invoke).not.toHaveBeenCalled();
    expect(h.pushed).toBeUndefined();
    expect(useGlobalHistoryStore.getState().future).toHaveLength(1);
  });

  it("Timelapse 待ち中に hidden になったメモの移動を含む計画は送信も登録もしない", async () => {
    setGroupNodes();
    h.nodes[0] = note;
    const genesis = beginTimelapseGenesisBarrier("proj-1");
    const uuid = vi.spyOn(crypto, "randomUUID");
    const pending = applyAiTreeDialogPlan(groupPlan, ctx());
    await Promise.resolve();
    const reserved = uuid.mock.results[0]?.value;
    uuid.mockRestore();
    h.nodes = [{ ...note, contextMode: "hidden" }, h.nodes[1]];
    genesis.complete();
    await expect(pending).rejects.toMatchObject({
      name: "AiTreePlanError",
      errors: [{ code: "out_of_scope", opIndex: 1 }],
    });
    expect(reserved).toEqual(expect.any(String));
    expect(invoke).not.toHaveBeenCalled();
    expect(h.pushed).toBeUndefined();
  });

  it("Timelapse 待ち中に配下を出た改名は送信せず要求を解放する", async () => {
    setRenameTree("f");
    const genesis = beginTimelapseGenesisBarrier("proj-1");
    const uuid = vi.spyOn(crypto, "randomUUID");
    const pending = applyAiTreeDialogPlan(rename, renameContext);
    await Promise.resolve(); // 保持を取得し、Timelapse 待ちに入ってから予約を確認する。
    const reserved = uuid.mock.results[0]?.value;
    uuid.mockRestore();
    expect(reserved).toEqual(expect.any(String));
    await Promise.resolve();
    setRenameTree("g");
    genesis.complete();
    await expect(pending).rejects.toMatchObject({
      name: "AiTreePlanError",
      errors: [{ code: "out_of_scope", opIndex: 0 }],
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(h.pushed).toBeUndefined();

    // 再生成の結果が同じ署名でも、送信前に断った要求を引き継がない。
    setRenameTree("f");
    await applyAiTreeDialogPlan({ ...rename }, renameContext);
    expect(invoke).toHaveBeenCalledOnce();
    const nextId = (invoke as Mock).mock.calls[0][1].payload.requestId;
    expect(nextId).toEqual(expect.any(String));
    expect(nextId).not.toBe(reserved);
  });

  it("Timelapse 待ち中の配下内の移動は通し、redo は範囲を再検査しない", async () => {
    setRenameTree("f");
    const genesis = beginTimelapseGenesisBarrier("proj-1");
    const pending = applyAiTreeDialogPlan(rename, renameContext);
    await Promise.resolve();
    setRenameTree("sub");
    genesis.complete();
    await expect(pending).resolves.toMatchObject({ renamedIds: ["x1"] });
    const history = useGlobalHistoryStore.getState();
    await history.undo();
    setRenameTree("g");
    await history.redo();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect((invoke as Mock).mock.calls[2][1].payload.redo).toBe(true);
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
  });

  describe.each<[string, (gate: Promise<void>) => void]>([
    ["先行する配置", (gate) => void runTreePlacement("move", () => gate)],
    [
      "先行 undo",
      (gate) => {
        const history = useGlobalHistoryStore.getState();
        history.push({
          kind: "scenes",
          label: "先行編集",
          undo: () => gate,
          redo: vi.fn(),
        });
        void history.undo();
      },
    ],
    ["木の読み直し", (gate) => setPlacementRefresh(() => gate)],
    [
      "Timelapse",
      (gate) => {
        const genesis = beginTimelapseGenesisBarrier("proj-1");
        void gate.then(() => genesis.complete());
      },
    ],
  ])("%s の待ち中の切替", (_wait, hold) => {
    beforeEach(() =>
      setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 }),
    );
    afterEach(() => {
      setCurrentWorkspaceIdentity(null);
      setPlacementRefresh();
    });

    it.each<[string, () => void, number]>([
      ["切替が無ければ一度だけ送信して登録する", () => {}, 1],
      [
        "作品が切り替わったら送信も登録もしない",
        () => publishCurrentProjectId("proj-2"),
        0,
      ],
      [
        "同じ作品の ID で作業場が開き直されたら送信も登録もしない",
        () => setCurrentWorkspaceIdentity({ path: "/w", openRevision: 2 }),
        0,
      ],
    ])("%s", async (_name, change, sent) => {
      setGroupNodes();
      let open!: () => void;
      hold(
        new Promise<void>((resolve) => {
          open = resolve;
        }),
      );
      // 断られた要求の予約を、ほかの試験と共有しない。
      const own = { ...ctx(), traceId: crypto.randomUUID() };
      const settled = Promise.allSettled([applyAiTreePlan(groupPlan, own)]);
      try {
        // 待ちに入るまで進めてから切り替える。
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(invoke).not.toHaveBeenCalled();
        change();
      } finally {
        open();
        await settled;
      }
      const [{ status }] = await settled;
      expect(status).toBe(sent ? "fulfilled" : "rejected");
      expect(invoke).toHaveBeenCalledTimes(sent);
      expect(useGlobalHistoryStore.getState().past).toHaveLength(sent);
    });
  });

  it("ダイアログは初回と未確定の再送だけ専用 command を使う", async () => {
    setGroupNodes();
    const ipc = invoke as Mock;
    ipc.mockRejectedValueOnce(ipcFailure("unknown", "unknown"));
    await expect(applyAiTreeDialogPlan(groupPlan, ctx())).rejects.toThrow(
      "unknown",
    );
    await applyAiTreeDialogPlan(groupPlan, ctx());
    expect(ipc.mock.calls[1]).toEqual(ipc.mock.calls[0]);
    expect(ipc.mock.calls[0][1].payload.redo).toBe(false);
    await h.pushed!.undo();
    await h.pushed!.redo();
    expect(ipc.mock.calls.map(([cmd]) => cmd)).toEqual([
      "ai_tree_dialog_apply",
      "ai_tree_dialog_apply",
      "ai_tree_plan_undo",
      "ai_tree_plan_apply",
    ]);
    expect(ipc.mock.calls[3][1].payload.redo).toBe(true);
  });

  it("retries an unknown initial outcome with the exact request and created IDs", async () => {
    setGroupNodes();
    (invoke as Mock).mockRejectedValueOnce(
      ipcFailure("transport outcome is unknown", "unknown"),
    );
    await expect(applyAiTreePlan(groupPlan, ctx())).rejects.toThrow(
      "transport outcome is unknown",
    );
    const firstPayload = (invoke as Mock).mock.calls[0][1].payload;

    await applyAiTreePlan(groupPlan, ctx());
    const retryPayload = (invoke as Mock).mock.calls[1][1].payload;
    expect(retryPayload.requestId).toBe(firstPayload.requestId);
    expect(retryPayload.updatedAt).toBe(firstPayload.updatedAt);
    expect(retryPayload.creates).toEqual(firstPayload.creates);
  });

  it("retains the initial identity when Native returned but receipt publication failed", async () => {
    setGroupNodes();
    (invoke as Mock).mockResolvedValueOnce({
      versions: [],
      changeEventUid: "committed-with-bad-receipt",
    });
    await expect(applyAiTreePlan(groupPlan, ctx())).rejects.toThrow(
      "Native receipt is incomplete",
    );
    const firstPayload = (invoke as Mock).mock.calls[0][1].payload;

    await applyAiTreePlan(groupPlan, ctx());
    const retryPayload = (invoke as Mock).mock.calls[1][1].payload;
    expect(retryPayload.requestId).toBe(firstPayload.requestId);
    expect(retryPayload.creates).toEqual(firstPayload.creates);
  });

  it("rotates the initial identity after an explicit definite failure", async () => {
    setGroupNodes();
    (invoke as Mock).mockRejectedValueOnce(
      ipcFailure("Native did not execute", "failed"),
    );
    await expect(applyAiTreePlan(groupPlan, ctx())).rejects.toThrow(
      "Native did not execute",
    );
    const firstPayload = (invoke as Mock).mock.calls[0][1].payload;

    await applyAiTreePlan(groupPlan, ctx());
    const retryPayload = (invoke as Mock).mock.calls[1][1].payload;
    expect(retryPayload.requestId).not.toBe(firstPayload.requestId);
    expect(retryPayload.creates).not.toEqual(firstPayload.creates);
  });

  describe.each([
    { route: "agent", apply: applyAiTreePlan },
    { route: "dialog", apply: applyAiTreeDialogPlan },
  ])("$route の適用と履歴再生", ({ apply }) => {
    it("木の変更枠を取らずに先行 undo を待ち、終了後に書込みと登録を一度だけ行う", async () => {
      setGroupNodes();
      const history = useGlobalHistoryStore.getState();
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      history.push({
        kind: "scenes",
        label: "先行編集",
        undo: () => gate,
        redo: async () => {},
      });
      const replay = history.undo();
      const result = apply(groupPlan, ctx());
      try {
        const otherMutation = vi.fn(async () => {});
        await runTreeTopologyMutation(otherMutation);
        await waitForTreeTopologyMutationsIdle();
        expect(otherMutation).toHaveBeenCalledOnce();
        expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
        expect(invoke).not.toHaveBeenCalled();
      } finally {
        finish();
        await replay;
        await expect(result).resolves.toMatchObject({
          undoId: "tree-journal-1",
        });
      }
      expect(invoke).toHaveBeenCalledOnce();
      expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
      expect(useGlobalHistoryStore.getState().future).toEqual([]);
    });

    it.each(["成功", "reload 失敗"])(
      "移動の reload 中は改名の redo も undo も始めず、適用後は移動だけを取り消す（%s）",
      async (outcome) => {
        setRenameTree("f");
        const history = useGlobalHistoryStore.getState();
        const undo = vi.fn(async () => {});
        const redo = vi.fn(async () => {});
        const earlier = { kind: "scenes" as const, label: "作成", undo, redo };
        history.push(earlier);
        history.push({ ...earlier, label: "改名 A→B" });
        await history.undo();
        undo.mockClear();
        h.reloadImpl.mockImplementationOnce(async () => {
          await history.redo();
          await history.undo();
          if (outcome === "reload 失敗") throw new Error("reload failed");
        });
        const move: AiTreePlan = {
          kind: "reorganize",
          ops: [{ op: "move", nodeId: "x1", newParentRef: "g" }],
        };
        const { undoId } = await apply(move, ctx());
        expect(h.reloadImpl).toHaveBeenCalledOnce();
        expect(redo).not.toHaveBeenCalled();
        expect(undo).not.toHaveBeenCalled();
        const { past, future } = useGlobalHistoryStore.getState();
        expect(past).toHaveLength(2);
        expect(future).toEqual([]);
        await history.undo();
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(invoke).toHaveBeenLastCalledWith("ai_tree_plan_undo", {
          payload: expect.objectContaining({ undoJournalId: undoId }),
        });
        expect(useGlobalHistoryStore.getState().past).toEqual([earlier]);
        expect(undo).not.toHaveBeenCalled();
      },
    );

    it.each(["検証", "Timelapse", "invoke"])(
      "%s の失敗後は先行編集を undo できる",
      async (stage) => {
        const history = useGlobalHistoryStore.getState();
        const undo = vi.fn(async () => {});
        history.push({ kind: "scenes", label: "編集", undo, redo: vi.fn() });
        if (stage !== "検証") setGroupNodes();
        const genesis =
          stage === "Timelapse" && beginTimelapseGenesisBarrier("proj-1");
        const failure = ipcFailure("failed", "failed");
        if (stage === "invoke") (invoke as Mock).mockRejectedValueOnce(failure);
        const result = apply(groupPlan, ctx());
        if (genesis) {
          await Promise.resolve();
          await history.undo();
          genesis.abort("aborted");
          await expect(result).rejects.toThrow("aborted");
        } else if (stage === "検証") {
          await expect(result).rejects.toBeInstanceOf(AiTreePlanError);
        } else {
          await expect(result).rejects.toBe(failure);
        }
        expect(undo).not.toHaveBeenCalled();
        await history.undo();
        expect(undo).toHaveBeenCalledOnce();
      },
    );
  });

  it("undo tolerates a reload failure after its commit (no throw → no history wipe) [M1]", async () => {
    setGroupNodes();
    await applyAiTreePlan(groupPlan, ctx());
    (invoke as Mock).mockClear();
    h.closeTab.mockClear();
    h.reloadImpl = vi.fn().mockRejectedValue(new Error("reload failed"));
    useGlobalHistoryStore.setState({ isReplaying: true });
    // resyncTree swallows the reload error, so undo resolves; if it threw, the global
    // history store would clear the whole undo/redo stack (finding #3/#4 worst case).
    await expect(h.pushed!.undo()).resolves.toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(1); // undo batch committed
    expect(h.closeTab).toHaveBeenCalled(); // post-commit cleanup still ran
  });

  it("redo re-applies with the SAME created UUIDs (apply→undo→redo stable)", async () => {
    setGroupNodes();
    const res = await applyAiTreePlan(groupPlan, ctx());
    const createdId = res.createdIds[0];
    useGlobalHistoryStore.setState({ isReplaying: true });
    await h.pushed!.undo();
    (invoke as Mock).mockClear();
    await h.pushed!.redo();
    expect((invoke as Mock).mock.calls[0][0]).toBe("ai_tree_plan_apply");
    const redoPayload = (invoke as Mock).mock.calls[0][1].payload;
    expect(redoPayload).toMatchObject({
      redo: true,
      originalTransactionId: "maintenance-1",
      undoJournalId: "tree-journal-1",
    });
    expect(redoPayload.creates).toContainEqual(
      expect.objectContaining({ id: createdId }),
    );
  });

  it("retains undo and redo identities across unknown outcomes", async () => {
    setGroupNodes();
    await applyAiTreePlan(groupPlan, ctx());

    (invoke as Mock).mockClear();
    (invoke as Mock).mockRejectedValueOnce(
      ipcFailure("undo outcome unknown", "unknown"),
    );
    await expect(h.pushed!.undo()).rejects.toThrow("undo outcome unknown");
    const firstUndo = (invoke as Mock).mock.calls[0][1].payload;
    await h.pushed!.undo();
    const retryUndo = (invoke as Mock).mock.calls[1][1].payload;
    expect(retryUndo).toEqual(firstUndo);

    (invoke as Mock).mockClear();
    (invoke as Mock).mockRejectedValueOnce(
      ipcFailure("redo outcome unknown", "unknown"),
    );
    await expect(h.pushed!.redo()).rejects.toThrow("redo outcome unknown");
    const firstRedo = (invoke as Mock).mock.calls[0][1].payload;
    await h.pushed!.redo();
    const retryRedo = (invoke as Mock).mock.calls[1][1].payload;
    expect(retryRedo).toEqual(firstRedo);
  });

  it("構成案の取り消し準備中に静止した場合は段を残す", async () => {
    setGroupNodes();
    await applyAiTreePlan(groupPlan, ctx());
    let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
    h.stickyCapture.mockImplementationOnce(async () => {
      lease = acquireQuiescenceLease("narrative-snapshot");
    });
    const { past, undo } = useGlobalHistoryStore.getState();
    try {
      await undo();
      expect(useGlobalHistoryStore.getState().past).toEqual(past);
      expect(toast.error).toHaveBeenCalledOnce();
    } finally {
      lease?.release();
    }
  });

  it.each(["undo", "redo"] as const)(
    "構成案の %s で配置を照合し、断った段も残す",
    async (direction) => {
      setGroupNodes();
      const history = useGlobalHistoryStore.getState;
      history().push({
        kind: "scenes",
        label: "編集",
        undo: vi.fn(),
        redo: vi.fn(),
      });
      await applyAiTreePlan(groupPlan, ctx());
      if (direction === "redo") await history().undo();
      const { past, future } = history();
      for (const message of ["changed placement", "version conflict"]) {
        (invoke as Mock).mockRejectedValueOnce(
          ipcFailure(`AI_TREE_PLAN_PLACEMENT_CONFLICT: ${message}`, "failed"),
        );
        await history()[direction]();
        expect(history().past).toEqual(past);
        expect(history().future).toEqual(future);
        expect(toast.error).toHaveBeenCalledExactlyOnceWith(
          i18next.t("mobileWorkspace.scenes.actionFailed"),
        );
        vi.mocked(toast.error).mockClear();
      }
      await history()[direction]();
      expect(history().past).toHaveLength(direction === "undo" ? 1 : 2);
      expect(history().future).toHaveLength(direction === "undo" ? 1 : 0);
    },
  );

  it("notifies once and removes only the refused undo from global history", async () => {
    const history = useGlobalHistoryStore.getState();
    history.clear();
    const earlier = {
      kind: "scenes" as const,
      label: "Earlier edit",
      undo: vi.fn().mockResolvedValue(undefined),
      redo: vi.fn().mockResolvedValue(undefined),
    };
    history.push(earlier);
    setGroupNodes();
    await applyAiTreePlan(groupPlan, ctx());
    const undo = vi.spyOn(h.pushed!, "undo");

    const message =
      "AI_TREE_PLAN_UNDO_CONTENT_ADDED: version conflict: child node";
    (invoke as Mock).mockRejectedValueOnce(ipcFailure(message, "failed"));
    await history.undo();
    await expect(undo.mock.results[0].value).rejects.toMatchObject({
      message,
      historyNoticeHandled: true,
    });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      i18next.t("aiTree.undoContentAdded"),
    );
    expect(useGlobalHistoryStore.getState().past).toEqual([earlier]);
    expect(useGlobalHistoryStore.getState().future).toEqual([]);
    expect(earlier.undo).not.toHaveBeenCalled();
    expect(h.closeTab).not.toHaveBeenCalled();
    history.clear();
  });

  it("refuses the undo before Native while a created node has an unsaved edit", async () => {
    setGroupNodes();
    const { createdIds } = await applyAiTreePlan(groupPlan, ctx());
    const save = vi.fn().mockResolvedValue(undefined);
    const editor = renderHook(() =>
      useAutoSave(save, 60_000, {
        documentKey: () => ({
          kind: "tree",
          id: createdIds[0]!,
          storage: "database",
        }),
      }),
    );
    act(() => editor.result.current.schedule());
    (invoke as Mock).mockClear();

    await expect(h.pushed!.undo()).rejects.toMatchObject({
      message: expect.stringContaining("version conflict"),
      historyNoticeHandled: true,
    });
    expect(invoke).not.toHaveBeenCalledWith(
      "ai_tree_plan_undo",
      expect.anything(),
    );
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      i18next.t("aiTree.undoContentAdded"),
    );
    expect(h.closeTab).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    // 開いているだけ（未保存なし）の画面は、取り消しを止めない。
    act(() => editor.result.current.cancel());
    await h.pushed!.undo();
    expect(invoke).toHaveBeenCalledWith("ai_tree_plan_undo", expect.anything());
    editor.unmount();
  });

  it("passes through an unrelated undo failure without a toast", async () => {
    setGroupNodes();
    await applyAiTreePlan(groupPlan, ctx());
    const failure = ipcFailure(
      "AI_TREE_PLAN_VERSION_MISMATCH: existing node",
      "failed",
    );
    (invoke as Mock).mockRejectedValueOnce(failure);
    await expect(h.pushed!.undo()).rejects.toBe(failure);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("rotates a confirmed undo identity for the next undo cycle", async () => {
    setGroupNodes();
    await applyAiTreePlan(groupPlan, ctx());
    (invoke as Mock).mockClear();

    await h.pushed!.undo();
    const firstUndoRequest = (invoke as Mock).mock.calls[0][1].payload
      .requestId;
    await h.pushed!.redo();
    await h.pushed!.undo();
    const nextUndoRequest = (invoke as Mock).mock.calls[2][1].payload.requestId;
    expect(nextUndoRequest).not.toBe(firstUndoRequest);
  });

  it("every reported created/moved id is backed by an emitted statement (no phantom ids)", async () => {
    setGroupNodes();
    const res = await applyAiTreePlan(groupPlan, ctx());
    const payload = (invoke as Mock).mock.calls[0][1].payload;
    const allIds = new Set<string>([
      ...payload.creates.map((create: { id: string }) => create.id),
      ...payload.updates.map((update: { id: string }) => update.id),
    ]);
    for (const id of [...res.createdIds, ...res.movedIds]) {
      expect(allIds.has(id)).toBe(true);
    }
  });

  it("handles a node that is BOTH moved and renamed in one plan", async () => {
    h.nodes = [
      mkNode({ id: "f", nodeType: "folder", parentId: null, sortOrder: "a0" }),
      mkNode({ id: "x1", nodeType: "scene", parentId: null, sortOrder: "a1" }),
    ];
    const plan: AiTreePlan = {
      kind: "reorganize",
      ops: [
        { op: "move", nodeId: "x1", newParentRef: "f" },
        { op: "rename", nodeId: "x1", title: "Renamed" },
      ],
    };
    const res = await applyAiTreePlan(
      plan,
      ctx({ editableIds: new Set(["x1", "f"]) }),
    );
    expect(res.movedIds).toEqual(["x1"]);
    expect(res.renamedIds).toEqual(["x1"]);
    const forwardUpdate = (invoke as Mock).mock.calls[0][1].payload.updates[0];
    expect(forwardUpdate).toMatchObject({
      id: "x1",
      baseVersion: 1,
      placement: { parentId: "f" },
      title: "Renamed",
    });
    // undo restores parentId/sortOrder/title for x1 in a single before-state
    useGlobalHistoryStore.setState({ isReplaying: true });
    (invoke as Mock).mockClear();
    await h.pushed!.undo();
    expect((invoke as Mock).mock.calls[0][0]).toBe("ai_tree_plan_undo");
    expect((invoke as Mock).mock.calls[0][1].payload.expectedVersions).toEqual([
      { id: "x1", version: 2 },
    ]);
  });

  it("rejects a mutual-afterRef plan (after_cycle) and writes nothing", async () => {
    h.nodes = [
      mkNode({ id: "f", nodeType: "folder", parentId: null, sortOrder: "a0" }),
    ];
    const plan: AiTreePlan = {
      kind: "scaffold",
      ops: [
        {
          op: "create",
          tempId: "tmp:a",
          parentRef: "f",
          nodeType: "scene",
          title: "a",
          pos: { afterRef: "tmp:b" },
        },
        {
          op: "create",
          tempId: "tmp:b",
          parentRef: "f",
          nodeType: "scene",
          title: "b",
          pos: { afterRef: "tmp:a" },
        },
      ],
    };
    await expect(
      applyAiTreePlan(plan, ctx({ allowedOps: ["create"], rootRef: "f" })),
    ).rejects.toBeInstanceOf(AiTreePlanError);
    expect(invoke).not.toHaveBeenCalled();
  });
});
