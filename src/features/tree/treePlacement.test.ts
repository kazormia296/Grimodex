// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { act, renderHook } from "@testing-library/react";
import { useGridDragController } from "@/features/grid/useGridDragController";
import { useScenesDnd } from "./useScenesDnd";
import { BOTTOM_DROP_ZONE_ID } from "./BottomDropZone";
import { installChatNavigationBlockers } from "@/application/chat/chatNavigationComposition";
import {
  acquireQuiescenceLease,
  _resetQuiescenceLeasesForTests,
} from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { registerSceneAuthorityCommitSink } from "@/application/tree/sceneAuthorityRegistry";
import { setPlacementRefresh } from "@/application/tree/treePlacement";
import * as topology from "@/application/tree/treeTopologyMutationRegistry";
import { projectCodexWrite } from "@/features/agent-writes/codex";
import {
  discardCommittedWriteHistory,
  pushCommittedWriteHistory,
} from "@/features/agent-writes/committedWriteHistory";
import { projectMastraForeshadowWrite } from "@/features/agent-writes/foreshadow";
import {
  agentCreateSnippet,
  projectSnippetWrite,
} from "@/features/agent-writes/snippet";
import * as codexApi from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { useForeshadowStore } from "@/features/foreshadow/foreshadowStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import * as snippets from "@/features/snippets/api";
import { moveScenesToChapter } from "@/features/grid/bulkSceneOps";
import {
  consolidateLooseIntoChapter,
  convertLooseToChapter,
} from "@/features/grid/looseBatchOps";
import * as navigation from "@/lib/chatNavigationGuard";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { notifyHistoryDropped } from "@/features/concurrency/notifyHistoryDropped";
import {
  setHistoryDropHandler,
  setUndoConflictHandler,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import { applyAiTreePlan } from "./aiScaffold/applyPlan";
import { updateNode } from "./api";
import { cmpKeys } from "./fractionalIndex";
import { useTreeStore, type TreeNodeData } from "./treeStore";

vi.mock("./api", () => ({
  updateNode: vi.fn(),
  createNode: vi.fn(async (record) => record),
  treeWriteReceipt: vi.fn(),
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));

const tree = useTreeStore.getState;
const history = useGlobalHistoryStore.getState;
const conflict = vi.fn();
const write = vi.mocked(updateNode);
const initial = useTreeStore.getInitialState();
const children = (parentId: string) =>
  tree()
    .nodes.filter((n) => n.parentId === parentId)
    .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder))
    .map((n) => n.id);
function node(id: string, sortOrder: string, parentId: string | null = null) {
  return {
    id,
    sortOrder,
    parentId,
    projectId: "p",
    title: id,
    version: 1,
    nodeType: parentId ? "scene" : "folder",
  } as TreeNodeData;
}
function deferred() {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { finish, promise };
}
const receipt = { updatedAt: "saved" } as NonNullable<
  Awaited<ReturnType<typeof updateNode>>
>;
const chat = { isStreaming: false, agentMode: false, pending: false };

/** 移動の取り消し・やり直しを、保存の途中で止める。返り値で最後まで進める。 */
async function pauseMoveReplay(direction: "undo" | "redo") {
  await tree().moveNode("a", "g", null);
  if (direction === "redo") await history().undo();
  const gate = deferred();
  write.mockImplementationOnce(async () => {
    await gate.promise;
    return receipt;
  });
  const replay = history()[direction]();
  expect(history().isReplaying).toBe(true);
  return async () => {
    gate.finish();
    await replay;
  };
}

/** 道具の書込みの確定後の投影を、種類ごとに実物の関数で流す。found は読み直しで行があるか。 */
async function projectToolWrite(
  kind: "snippets" | "codex" | "foreshadow",
  id: string,
  found: boolean,
) {
  const journalId = `journal-${id}`;
  if (kind === "snippets") {
    vi.spyOn(useSnippetStore.getState(), "loadEntries").mockResolvedValue(
      undefined,
    );
    vi.spyOn(snippets, "getSnippet").mockResolvedValueOnce(
      found ? ({ id } as never) : undefined,
    );
    await projectSnippetWrite("p", id, journalId);
  } else if (kind === "codex") {
    vi.spyOn(useCodexStore.getState(), "loadEntries").mockResolvedValue(
      undefined,
    );
    vi.spyOn(codexApi, "getCodexEntry").mockResolvedValueOnce(
      found ? ({ id } as never) : undefined,
    );
    await projectCodexWrite("create_codex_entry", "p", id, journalId, false);
  } else {
    vi.spyOn(useForeshadowStore.getState(), "load").mockResolvedValue(
      undefined,
    );
    useForeshadowStore.setState({
      items: found ? [{ id, projectId: "p" } as never] : [],
    });
    const projection = projectMastraForeshadowWrite(
      "create_foreshadow",
      "p",
      id,
      journalId,
      () => true,
    );
    if (found) await projection;
    else await expect(projection).rejects.toThrow("not found after reload");
  }
}

beforeEach(() => {
  publishCurrentProjectId("p");
  history().clear();
  setHistoryDropHandler(notifyHistoryDropped);
  setUndoConflictHandler(conflict);
  write.mockReset().mockResolvedValue(receipt);
  Object.assign(chat, { isStreaming: false, agentMode: false, pending: false });
  installChatNavigationBlockers({
    getState: () => ({
      ...chat,
      setActiveSceneId: vi.fn(),
      stopGeneration: vi.fn(),
    }),
    hasPendingPersistence: () => chat.pending,
    activeTurnSurface: () => (chat.agentMode ? "agent" : "chat"),
  });
  useTreeStore.setState({
    ...initial,
    projectId: "p",
    nodes: [
      node("f", "a0"),
      node("g", "a1"),
      node("a", "a0", "f"),
      node("b", "a1", "f"),
      node("c", "a2", "f"),
      node("d", "a0", "g"),
    ],
  });
});

afterEach(() => {
  setPlacementRefresh();
  setHistoryDropHandler(null);
  setUndoConflictHandler(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  registerSceneAuthorityCommitSink(null);
  navigation.__resetChatNavigationGuardForTests();
  _resetQuiescenceLeasesForTests();
  setCurrentWorkspaceIdentity(null);
});

describe("木の配置と履歴", () => {
  it.each([
    ["選択バー", moveScenesToChapter],
    ["未分類列", consolidateLooseIntoChapter],
  ] as const)("%s は一つの変更枠で移動し一件ずつ戻す", async (_, move) => {
    const lease = vi.spyOn(topology, "tryAcquireTreeTopologyMutationLease");
    const ids = ["c", "a", "b"];
    await move(ids, "g");
    expect(children("g")).toEqual(["d", ...ids]);
    expect(lease).toHaveBeenCalledOnce();
    expect(history().past.map((cmd) => cmd.entityId)).toEqual(ids);
    for (const id of ids.reverse()) {
      await history().undo();
      expect(history().future[0]?.entityId).toBe(id);
    }
    expect(children("f")).toEqual(["a", "b", "c"]);
  });

  it("新しい章への変換は作成一段と移動三段を残す", async () => {
    const ids = ["a", "b", "c"];
    chat.isStreaming = chat.agentMode = true;
    expect(await convertLooseToChapter(null, ids)).toBeNull();
    expect(history().past).toEqual([]);
    chat.isStreaming = false;
    const lease = vi.spyOn(topology, "tryAcquireTreeTopologyMutationLease");
    const folder = await convertLooseToChapter(null, ids);
    expect(folder).toBeTruthy();
    expect(lease).toHaveBeenCalledTimes(2);
    expect(children(folder!)).toEqual(ids);
    expect(history().past).toHaveLength(4);
    expect(
      history()
        .past.slice(1)
        .map((cmd) => cmd.entityId),
    ).toEqual(ids);
  });

  it.each(["木", "木の末尾", "Grid"])(
    "%s の複数 D&D で挿入順を保つ",
    async (surface) => {
      const lease = vi.spyOn(topology, "tryAcquireTreeTopologyMutationLease");
      const selectedIds = ["c", "a", "b"];
      const { nodes, moveNode } = tree();
      const scenes = nodes.filter((n) => n.nodeType === "scene");
      useTreeStore.setState({ selectedIds });
      const { result, unmount } = renderHook(() => ({
        grid: useGridDragController({
          nodes,
          moveNode,
          orderedScenes: scenes,
          flatOrder: ["b", "a", "c", "d"],
          containerId: null,
          selectedSceneIds: new Set(selectedIds),
        }),
        tree: useScenesDnd({
          nodeMap: Object.fromEntries(nodes.map((n) => [n.id, n])),
          childMap: { f: ["a", "b", "c"], g: ["d"] },
          flatNodes: nodes,
          moveNode,
        }),
      }));
      act(() => {
        if (surface === "Grid") {
          result.current.grid.handleDragEnd({
            active: { id: "scene-a" },
            over: { id: "scene-drop-d", rect: { top: 0, height: 60 } },
          } as never);
        } else {
          result.current.tree.onDragEnd({
            active: { id: "a" },
            over: {
              id: surface === "木" ? "drop-d" : BOTTOM_DROP_ZONE_ID,
              rect: { top: 0, height: 60 },
            },
          } as never);
        }
      });
      await vi.waitFor(() => expect(history().past).toHaveLength(3));
      expect(lease).toHaveBeenCalledOnce();
      const expected =
        surface === "木"
          ? ["a", "b", "c", "d"]
          : surface === "Grid"
            ? ["d", "b", "a", "c"]
            : ["d", "a", "b", "c"];
      expect(children("g")).toEqual(expected);
      unmount();
    },
  );

  it("保存と履歴登録の完了を待って次の配置を決める", async () => {
    const gate = deferred();
    write.mockImplementationOnce(async () => {
      await gate.promise;
      return receipt;
    });
    const first = tree().moveNode("a", "g", undefined);
    const next = tree().moveNode("b", "g", undefined);
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(navigation.tryAcquireChatTurnAdmissionLease()).toBeNull();
    expect(history().past).toEqual([]);
    gate.finish();
    await Promise.all([first, next]);
    expect(children("g")).toEqual(["d", "a", "b"]);
    expect(write.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it.each(["作品", "作業場", "移動先", "挿入位置"])(
    "待機後に%sを照合する",
    async (what) => {
      const gate = deferred();
      write.mockImplementationOnce(async () => {
        await gate.promise;
        return receipt;
      });
      const first = tree().moveNode("a", null, undefined);
      const next = tree().moveNode("b", "g", "d");
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      if (what === "作品") publishCurrentProjectId("q");
      else if (what === "作業場")
        setCurrentWorkspaceIdentity({ path: "w", openRevision: 2 });
      else
        useTreeStore.setState({
          nodes: tree().nodes.filter(
            (n) => n.id !== (what === "移動先" ? "g" : "d"),
          ),
        });
      gate.finish();
      await Promise.all([first, next]);
      expect(write).toHaveBeenCalledOnce();
      expect(toast.error).toHaveBeenCalled();
    },
  );

  it("保存後の段を取り消す", async () => {
    const earlier = {
      kind: "scenes" as const,
      label: "作成",
      undo: vi.fn(),
      redo: vi.fn(),
    };
    history().push(earlier);
    const gate = deferred();
    write.mockImplementationOnce(async () => {
      await gate.promise;
      return receipt;
    });
    const first = tree().moveNode("a", "g", undefined);
    const undo = history().undo();
    expect(earlier.undo).not.toHaveBeenCalled();
    gate.finish();
    await Promise.all([first, undo]);
    expect(history().past).toEqual([earlier]);
    expect(history().future[0]?.entityId).toBe("a");
    expect(children("f")).toEqual(["a", "b", "c"]);
  });

  it("保存中の取り消しは後から受け付けた移動より先に実行する", async () => {
    const gate = deferred();
    write.mockImplementationOnce(async () => {
      await gate.promise;
      return receipt;
    });
    const first = tree().moveNode("a", "g", undefined);
    const undo = history().undo();
    const next = tree().moveNode("b", "g", undefined);
    gate.finish();
    await Promise.all([first, undo, next]);
    expect(write.mock.calls.map(([id]) => id)).toEqual(["a", "a", "b"]);
    expect(children("g")).toEqual(["d", "b"]);
  });

  it.each(["chat", "agent"])(
    "%s の応答中は移動とその履歴だけを通す",
    async (surface) => {
      const earlier = {
        kind: "scenes" as const,
        label: "削除",
        undo: vi.fn(),
        redo: vi.fn(),
      };
      history().push(earlier);
      chat.isStreaming = true;
      chat.agentMode = surface === "agent";
      expect(navigation.tryAcquireTreeNavigationLease()).toBeNull();
      await tree().moveNode("a", "g", null);
      expect(children("g")).toEqual(["a", "d"]);
      await history().undo();
      expect(children("g")).toEqual(["d"]);
      await history().undo();
      expect(earlier.undo).not.toHaveBeenCalled();
      await history().redo();
      expect(children("g")).toEqual(["a", "d"]);
    },
  );

  it.each(["undo", "redo"] as const)(
    "移動の %s 中の道具の確定分も登録する",
    async (direction) => {
      chat.isStreaming = chat.agentMode = true;
      await tree().moveNode("a", "g", null);
      if (direction === "redo") await history().undo();
      const gate = deferred();
      write.mockImplementationOnce(async () => {
        await gate.promise;
        return receipt;
      });
      const replay = history()[direction]();
      expect(history().isReplaying).toBe(true);
      try {
        vi.spyOn(useSnippetStore.getState(), "loadEntries").mockResolvedValue(
          undefined,
        );
        vi.spyOn(snippets, "getSnippet").mockRejectedValueOnce(
          new Error("read"),
        );
        vi.mocked(invoke).mockResolvedValueOnce({
          entityId: "s",
          version: 1,
          changeEventUid: "change",
          undoJournalId: "snippet-journal",
        });
        await agentCreateSnippet({ requestId: "request", title: "題" });
        pushCommittedWriteHistory(
          "p",
          {
            kind: "codex",
            label: "項目",
            entityId: "external",
            operationId: "ext",
          },
          vi.fn(),
        );
        history().invalidateForEntity("codex", "external");
        for (const kind of ["codex", "foreshadow"] as const) {
          pushCommittedWriteHistory(
            "p",
            { kind, label: kind, entityId: kind, operationId: kind },
            vi.fn(),
          );
        }
      } finally {
        gate.finish();
        await replay;
      }
      expect(history().past.map((c) => c.entityId)).not.toContain("external");
      expect(
        history()
          .past.slice(-3)
          .map((c) => c.kind),
      ).toEqual(["snippets", "codex", "foreshadow"]);
      expect(history().future).toEqual([]);
    },
  );

  it.each(["undo", "redo"] as const)(
    "移動の %s 中に保留して外した道具の段は、再生後も積まれない",
    async (direction) => {
      chat.isStreaming = chat.agentMode = true;
      const finish = await pauseMoveReplay(direction);
      try {
        for (const kind of ["snippets", "codex", "foreshadow"] as const) {
          await projectToolWrite(kind, kind, false);
        }
      } finally {
        await finish();
      }
      // 道具の書込みが無い時と同じ形になる。
      expect(history().past.map((c) => c.entityId)).toEqual(
        direction === "undo" ? [] : ["a"],
      );
      expect(history().future.map((c) => c.entityId)).toEqual(
        direction === "undo" ? ["a"] : [],
      );
    },
  );

  it.each(["undo", "redo"] as const)(
    "移動の %s 中に保留した道具の段は、行があるものだけを受付順で積む",
    async (direction) => {
      chat.isStreaming = chat.agentMode = true;
      const finish = await pauseMoveReplay(direction);
      try {
        await projectToolWrite("codex", "c", true);
        await projectToolWrite("snippets", "lost", false);
        await projectToolWrite("foreshadow", "v", true);
      } finally {
        await finish();
      }
      expect(history().past.map((c) => c.entityId)).toEqual(
        direction === "undo" ? ["c", "v"] : ["a", "c", "v"],
      );
    },
  );

  it("移動の再生の前に積んだ段も、再生中の読み直しで行が無ければ外す", async () => {
    chat.isStreaming = chat.agentMode = true;
    const read = deferred();
    vi.spyOn(useSnippetStore.getState(), "loadEntries").mockResolvedValue(
      undefined,
    );
    vi.spyOn(snippets, "getSnippet").mockImplementationOnce(async () => {
      await read.promise;
      return undefined;
    });
    const projection = projectSnippetWrite("p", "lost", "journal-lost");
    const finish = await pauseMoveReplay("undo");
    try {
      read.finish();
      await projection;
    } finally {
      await finish();
    }
    expect(history().past).toEqual([]);
    expect(history().future.map((c) => c.entityId)).toEqual(["a"]);
  });

  it.each(["undo", "redo"] as const)(
    "移動の %s 中に保留した段は、積んだ後の読み直しで行が無ければ外す",
    async (direction) => {
      chat.isStreaming = chat.agentMode = true;
      const read = deferred();
      vi.spyOn(useSnippetStore.getState(), "loadEntries").mockResolvedValue(
        undefined,
      );
      vi.spyOn(snippets, "getSnippet").mockImplementationOnce(async () => {
        await read.promise;
        return undefined;
      });
      const finish = await pauseMoveReplay(direction);
      let projection: Promise<unknown>;
      try {
        projection = projectSnippetWrite("p", "lost", "journal-lost");
      } finally {
        await finish();
      }
      expect(history().past.map((c) => c.entityId)).toContain("lost");
      read.finish();
      await projection;
      // 道具の書込みが無い時と同じ形になる。
      expect(history().past.map((c) => c.entityId)).toEqual(
        direction === "undo" ? [] : ["a"],
      );
      expect(history().future.map((c) => c.entityId)).toEqual(
        direction === "undo" ? ["a"] : [],
      );
    },
  );

  it("保留の列でも同じ操作は一度だけ積み、外した後は積み直せる", async () => {
    const finish = await pauseMoveReplay("undo");
    const record = () =>
      pushCommittedWriteHistory(
        "p",
        { kind: "codex", label: "項目", entityId: "c", operationId: "journal" },
        vi.fn(),
      );
    let again: ReturnType<typeof record>;
    try {
      const first = record();
      expect(first).toBeDefined();
      expect(record()).toBeUndefined();
      discardCommittedWriteHistory(first);
      again = record();
      expect(again).toBeDefined();
    } finally {
      await finish();
    }
    expect(history().past).toHaveLength(1);
    expect(history().past[0]).toBe(again);
  });

  it("写しの静止を短時間だけ待つ", async () => {
    vi.useFakeTimers();
    const lease = acquireQuiescenceLease("narrative-snapshot");
    const move = tree().moveNode("a", "g", null);
    await vi.advanceTimersByTimeAsync(20);
    expect(write).not.toHaveBeenCalled();
    lease.release();
    await move;
    expect(children("g")).toEqual(["a", "d"]);
    const next = acquireQuiescenceLease("narrative-snapshot");
    const timeout = tree().moveNode("b", "g", null);
    await vi.advanceTimersByTimeAsync(2000);
    await timeout;
    next.release();
    expect(write).toHaveBeenCalledOnce();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it.each([
    "project-load",
    "window-close",
    "data-delete",
    "audit-export",
  ] as const)("%s は待たずに知らせる", async (reason) => {
    const lease = acquireQuiescenceLease(reason);
    const move = tree().moveNode("a", "g", null);
    lease.release();
    await move;
    expect(write).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledOnce();
  });

  describe.each(["undo", "redo"] as const)("移動の %s", (direction) => {
    it.each(["対象", "移動先", "保存先の対象"])(
      "%sが無ければその段だけを外し、次の操作で隣の段を再生する",
      async (missing) => {
        const adjacent = {
          kind: "scenes" as const,
          label: "作成",
          undo: vi.fn(),
          redo: vi.fn(),
        };
        if (direction === "undo") history().push(adjacent);
        await tree().moveNode("a", "g", null);
        if (direction === "redo") {
          history().push(adjacent);
          await history().undo();
          await history().undo();
        }
        write.mockClear();
        if (missing === "保存先の対象") {
          write.mockResolvedValueOnce(undefined);
        } else {
          const parent = direction === "undo" ? "f" : "g";
          const id = missing === "対象" ? "a" : parent;
          useTreeStore.setState({
            nodes: tree().nodes.filter((n) => n.id !== id),
          });
        }

        await history()[direction]();
        expect(write).toHaveBeenCalledTimes(missing === "保存先の対象" ? 1 : 0);
        expect(history().past).toEqual(direction === "undo" ? [adjacent] : []);
        expect(history().future).toEqual(
          direction === "redo" ? [adjacent] : [],
        );
        expect(adjacent[direction]).not.toHaveBeenCalled();
        expect(conflict).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
        expect(toast.warning).toHaveBeenCalledOnce();

        await history()[direction]();
        expect(adjacent[direction]).toHaveBeenCalledOnce();
        expect(toast.warning).toHaveBeenCalledOnce();
      },
    );

    it("再読込が済むまでは対象の不在を確定しない", async () => {
      await tree().moveNode("a", "g", null);
      if (direction === "redo") await history().undo();
      const { past, future } = history();
      const { nodes } = tree();
      useTreeStore.setState({ nodes: [] });
      setPlacementRefresh(
        vi
          .fn()
          .mockRejectedValueOnce(new Error("reload"))
          .mockImplementationOnce(async () => useTreeStore.setState({ nodes })),
      );
      await history()[direction]();
      expect(history()).toMatchObject({ past, future });
      expect(toast.warning).not.toHaveBeenCalled();
      await history()[direction]();
      expect(children(direction === "undo" ? "f" : "g")).toContain("a");
    });

    it("理由を特定できない保存失敗は段を残して再試行できる", async () => {
      await tree().moveNode("a", "g", null);
      if (direction === "redo") await history().undo();
      const { past, future } = history();
      write.mockRejectedValueOnce(new Error("write refused"));
      await history()[direction]();
      expect(history()).toMatchObject({ past, future });
      expect(toast.error).toHaveBeenCalledOnce();
      expect(toast.warning).not.toHaveBeenCalled();
      await history()[direction]();
      expect(children(direction === "undo" ? "f" : "g")).toContain("a");
    });

    it("結果不明は段とエラーを保ち、版の衝突は履歴側で知らせる", async () => {
      await tree().moveNode("a", "g", null);
      if (direction === "redo") await history().undo();
      const { past, future } = history();
      const unknown = Object.assign(new Error("IPC"), { outcome: "unknown" });
      write.mockRejectedValueOnce(unknown);
      await expect(history()[direction]()).rejects.toBe(unknown);
      expect(history()).toMatchObject({ past, future });
      write.mockRejectedValueOnce(new Error("version conflict"));
      await history()[direction]();
      expect(conflict).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledOnce();
      expect(toast.error).not.toHaveBeenCalled();
      expect(history()).toMatchObject({ past: [], future: [] });
    });
  });

  it.each(["静止", "参照削除", "送信受付", "応答保存"])(
    "%s中は段を残して知らせる",
    async (reason) => {
      await tree().moveNode("a", "g", null);
      const lease =
        reason === "静止"
          ? acquireQuiescenceLease("narrative-snapshot")
          : reason === "参照削除"
            ? navigation.tryAcquireChatAnchorDeletionLease()
            : reason === "送信受付"
              ? navigation.tryAcquireChatTurnAdmissionLease()
              : null;
      chat.pending = reason === "応答保存";
      await history().undo();
      lease?.release();
      expect(history().past).toHaveLength(1);
      expect(history().future).toEqual([]);
      expect(write).toHaveBeenCalledOnce();
      expect(toast.error).toHaveBeenCalledOnce();
    },
  );

  it.each(["拒否", "対象なし"])(
    "%s の時は保存済みの配置と段だけを反映する",
    async (failure) => {
      const rows = new Map(tree().nodes.map((n) => [n.id, n]));
      write.mockImplementation(async (id, patch) => {
        if (id === "b") {
          if (failure === "拒否") throw new Error("write refused");
          return undefined;
        }
        rows.set(id, {
          ...rows.get(id)!,
          parentId: patch.parentId!,
          sortOrder: patch.sortOrder!,
        });
        return receipt;
      });
      await moveScenesToChapter(["a", "b", "c"], "g");
      expect(children("g")).toEqual(["d", "a"]);
      for (const n of tree().nodes) {
        expect(n.parentId).toBe(rows.get(n.id)?.parentId);
        expect(n.sortOrder).toBe(rows.get(n.id)?.sortOrder);
      }
      expect(history().past.map((c) => c.entityId)).toEqual(["a"]);
      expect(toast.error).toHaveBeenCalledOnce();
    },
  );

  it.each(["構成案", "移動", "再読込を再試行"])(
    "構成案と移動の配置・再読込・履歴を順に確定する（%s）",
    async (order) => {
      const planFirst = order !== "移動";
      let retry = order === "再読込を再試行";
      const gate = deferred();
      let key = "";
      vi.mocked(invoke).mockImplementationOnce(async (_, args) => {
        key = (
          args as {
            payload: { updates: { placement: { sortOrder: string } }[] };
          }
        ).payload.updates[0]!.placement.sortOrder;
        return {
          versions: [{ id: "b", version: 2 }],
          changeEventUid: "e",
          maintenanceTransactionId: "t",
          undoJournalId: "j",
        };
      });
      useTreeStore.setState({
        reloadTreeOrThrow: async () => {
          const snapshot = tree().nodes.map((n) =>
            n.id === "b" ? { ...n, parentId: "g", sortOrder: key } : n,
          );
          if (planFirst) await gate.promise;
          if (retry) {
            retry = false;
            throw new Error("reload");
          }
          useTreeStore.setState({ nodes: snapshot });
        },
      });
      const plan = () =>
        applyAiTreePlan(
          {
            kind: "reorganize",
            ops: [{ op: "move", nodeId: "b", newParentRef: "g" }],
          },
          {
            source: "ai",
            projectId: "p",
            model: "m",
            traceId: "t",
            scope: {
              allowedOps: ["move"],
              editableIds: new Set(["b", "g"]),
              rootRef: null,
            },
          },
        );
      const move = () => tree().moveNode("a", "g", undefined);
      if (!planFirst)
        write.mockImplementationOnce(async () => {
          await gate.promise;
          return receipt;
        });
      const first = planFirst ? plan() : move();
      await vi.waitFor(() =>
        expect(planFirst ? invoke : write).toHaveBeenCalled(),
      );
      const next = planFirst ? move() : plan();
      await new Promise((resolve) => setTimeout(resolve, 0));
      gate.finish();
      await Promise.all([first, next]);
      expect(children("g")).toEqual(
        planFirst ? ["d", "b", "a"] : ["d", "a", "b"],
      );
      expect(key).not.toBe(write.mock.calls[0]![1].sortOrder);
      expect(history().past.map((c) => c.entityId)).toEqual(
        planFirst ? [undefined, "a"] : ["a", undefined],
      );
    },
  );
});
