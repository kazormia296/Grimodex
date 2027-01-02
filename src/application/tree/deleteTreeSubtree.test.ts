import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import { debugLog } from "@/lib/debugLog";
import {
  deleteTreeSubtree,
  findDeleteReadFailure,
  withExternalTreeRefresh,
  type DeleteTreeSubtreePorts,
} from "./deleteTreeSubtree";
import type { TreeNodeData } from "@/features/tree/treeStore";
import type { TreeNodeRestoreSnapshot } from "@/features/tree/api";
import {
  useGlobalHistoryStore,
  type HistoryCommand,
} from "@/store/globalHistoryStore";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

function node(
  id: string,
  parentId: string | null,
  nodeType: "folder" | "scene" | "note" = "scene",
): TreeNodeData {
  return {
    id,
    projectId: "project-a",
    parentId,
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
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function ports(nodes: TreeNodeData[]): DeleteTreeSubtreePorts & {
  current: TreeNodeData[];
  history: HistoryCommand[];
} {
  const state = { nodes: [...nodes], active: "scene" };
  const history: HistoryCommand[] = [];
  return {
    get current() {
      return state.nodes;
    },
    history,
    guardPending: () => false,
    tryAcquireNavigationAuthority: () => ({ release: vi.fn() }),
    getNodes: () => state.nodes,
    getActiveSceneId: () => state.active,
    loadSceneContent: vi.fn().mockResolvedValue("content"),
    deletePersisted: vi.fn().mockResolvedValue(undefined),
    flushPendingAutoSaves: vi.fn().mockResolvedValue(undefined),
    hasPendingOrFailedAutoSave: vi.fn().mockReturnValue(false),
    hasChangedStickies: vi.fn().mockResolvedValue(false),
    restorePersisted: vi.fn().mockResolvedValue(undefined),
    applyNodes: (next, active) => {
      state.nodes = next;
      state.active = active;
    },
    recomputeSceneOrder: vi.fn(),
    isReplaying: () => false,
    pushHistory: (command) => history.push(command),
    hasLaterRedoSteps: (command) => {
      const { future } = useGlobalHistoryStore.getState();
      const index = future.indexOf(command);
      return index >= 0 && index < future.length - 1;
    },
    closeTabs: vi.fn(),
    captureTrash: vi.fn(),
    cancelTrash: vi.fn(),
    makeTrashTempId: (entry) => `trash-${entry.id}`,
    recordChange: vi.fn(),
    notifyDeleteFailure: vi.fn(),
    deletedLabel: "deleted",
  };
}

describe("deleteTreeSubtree", () => {
  it("deletes the subtree through one root writer and restores parent-first", async () => {
    const testPorts = ports([
      node("folder", null, "folder"),
      node("scene", "folder"),
    ]);

    await deleteTreeSubtree("folder", testPorts);

    expect(testPorts.deletePersisted).toHaveBeenCalledOnce();
    expect(testPorts.deletePersisted).toHaveBeenCalledWith("folder");
    expect(testPorts.history).toHaveLength(1);
    expect(testPorts.history[0]).toMatchObject({
      kind: "scenes",
      entityId: "folder",
      affectedEntities: [
        { kind: "scenes", entityId: "folder" },
        { kind: "scenes", entityId: "scene" },
      ],
    });
    await testPorts.history[0]!.undo();
    expect(testPorts.restorePersisted).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: "folder" }),
      undefined,
    );
    expect(testPorts.restorePersisted).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "scene" }),
      "content",
    );
  });

  it("章を削除する間は同期による再表示を待ち、同期中は章を削除しない", async () => {
    const tree = ports([node("folder", null, "folder")]);
    const deletion = deleteTreeSubtree("folder", tree);
    const refresh = vi.fn(async () => {
      expect(tree.current).toEqual([]);
      const next = ports([node("next", null, "folder")]);
      expect(await deleteTreeSubtree("next", next)).toBe(false);
      expect(next.deletePersisted).not.toHaveBeenCalled();
    });
    const pending = withExternalTreeRefresh(refresh);
    expect(refresh).not.toHaveBeenCalled();
    await Promise.all([deletion, pending]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("保管中の親が一覧に無くても、移った項目と配下を残して並びを読み直す", async () => {
    const tree = ports([
      node("folder", null, "folder"),
      node("scene", "folder"),
      node("group", "archived", "folder"),
      node("kept", "group"),
    ]);
    const moved = { ...node("group", null, "folder"), sortOrder: "Zz" };
    tree.loadMovedNodes = vi.fn().mockResolvedValue([moved]);
    vi.mocked(tree.deletePersisted).mockResolvedValue({
      deletedIds: ["folder", "archived", "scene"],
    });
    await deleteTreeSubtree("folder", tree);
    const kept = [moved, node("kept", "group")];
    expect(tree.current).toEqual(kept);
    expect(tree.captureTrash).toHaveBeenCalledTimes(1);
    await tree.history[0]!.undo();
    expect(tree.restorePersisted).toHaveBeenCalledTimes(2);
    await tree.history[0]!.redo();
    expect(tree.current).toEqual(kept);
  });

  it("削除直前に保管された場面をゴミ箱や取り消しに含めない", async () => {
    const tree = ports([
      node("folder", null, "folder"),
      node("scene", "folder"),
    ]);
    tree.loadMovedNodes = vi.fn().mockResolvedValue([]);
    vi.mocked(tree.deletePersisted).mockResolvedValue({
      deletedIds: ["folder"],
    });
    await deleteTreeSubtree("folder", tree);
    expect(tree.current).toEqual([]);
    expect(tree.captureTrash).not.toHaveBeenCalled();
    await tree.history[0]!.undo();
    expect(tree.restorePersisted).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["行が無い", () => Promise.resolve(null)],
    ["行も本文も読めない", () => Promise.reject(new Error("read"))],
  ])("保管行の控えが%s時は削除を始めない", async (_name, read) => {
    const tree = ports([]);
    tree.archivedScene = { ...node("s", null), archivedAt: "2026-01-01" };
    tree.loadRestoreSnapshot = read;
    vi.mocked(tree.loadSceneContent).mockImplementation(async () => {
      await read();
      return "";
    });
    await expect(deleteTreeSubtree("s", tree)).resolves.toBe(false);
    expect(tree.notifyDeleteFailure).not.toHaveBeenCalled();
    expect(tree.deletePersisted).not.toHaveBeenCalled();
    expect(tree.history).toHaveLength(0);
  });

  it("does not change projection or history after an atomic deletion failure", async () => {
    const testPorts = ports([
      node("folder", null, "folder"),
      node("scene", "folder"),
    ]);
    vi.mocked(testPorts.deletePersisted).mockRejectedValueOnce(
      new Error("failed"),
    );

    await deleteTreeSubtree("folder", testPorts);

    expect(testPorts.history).toHaveLength(0);
    expect(testPorts.notifyDeleteFailure).toHaveBeenCalledOnce();
  });
});

describe("deleteTreeSubtree redo after content changed", () => {
  async function undone() {
    const testPorts = ports([
      node("folder", null, "folder"),
      node("scene", "folder"),
    ]);
    await deleteTreeSubtree("folder", testPorts);
    const acquire = vi.fn(testPorts.tryAcquireNavigationAuthority);
    testPorts.tryAcquireNavigationAuthority = acquire;
    await testPorts.history[0]!.undo();
    vi.mocked(testPorts.deletePersisted).mockClear();
    vi.mocked(testPorts.closeTabs).mockClear();
    vi.mocked(toast.error).mockClear();
    return testPorts;
  }

  async function expectRefused(testPorts: Awaited<ReturnType<typeof undone>>) {
    await expect(testPorts.history[0]!.redo()).rejects.toMatchObject({
      historyNoticeHandled: true,
      message: expect.stringContaining("version conflict"),
    });
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [i18next.t("tree.undo.folderRedoContentChanged")],
    ]);
    expect(testPorts.current.map((entry) => entry.id)).toEqual([
      "folder",
      "scene",
    ]);
    expect(testPorts.closeTabs).not.toHaveBeenCalled();
  }

  it("says so when the database refuses the deletion", async () => {
    const testPorts = await undone();
    vi.mocked(testPorts.deletePersisted).mockRejectedValueOnce(
      new Error(
        "TREE_DELETE_REDO_CONTENT_CHANGED: version conflict: child node",
      ),
    );

    await expectRefused(testPorts);
  });

  it("keeps the step while unsaved editor content cannot be saved", async () => {
    const testPorts = await undone();
    const step = testPorts.history[0]!;
    const later = {
      kind: "scenes" as const,
      label: "later",
      undo: async () => {},
      redo: async () => {},
    };
    useGlobalHistoryStore.getState().clear();
    useGlobalHistoryStore.setState({ future: [step, later] });
    vi.mocked(testPorts.hasPendingOrFailedAutoSave).mockImplementation(
      (id) => id === "scene",
    );

    await useGlobalHistoryStore.getState().redo();

    expect(useGlobalHistoryStore.getState().future).toEqual([step, later]);
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [i18next.t("map.history.draftFlushFailed")],
    ]);
    expect(testPorts.flushPendingAutoSaves).toHaveBeenCalledWith("scene");
    expect(testPorts.deletePersisted).not.toHaveBeenCalled();
    // Refused before the navigation authority is taken: only the Undo took it.
    expect(testPorts.tryAcquireNavigationAuthority).toHaveBeenCalledTimes(1);

    // Once the save goes through, the same step deletes.
    vi.mocked(testPorts.hasPendingOrFailedAutoSave).mockReturnValue(false);
    await useGlobalHistoryStore.getState().redo();
    expect(testPorts.deletePersisted).toHaveBeenCalledWith("folder");
    expect(useGlobalHistoryStore.getState().past).toEqual([step]);
    expect(useGlobalHistoryStore.getState().future).toEqual([later]);
    useGlobalHistoryStore.getState().clear();
  });

  it("does not delete after a sticky was added or rewritten", async () => {
    const testPorts = await undone();
    vi.mocked(testPorts.hasChangedStickies).mockImplementation(
      async (id) => id === "scene",
    );

    await expectRefused(testPorts);
    expect(testPorts.deletePersisted).not.toHaveBeenCalled();
  });

  it("drops the refused step and the later Redo steps, and keeps the Undo side", async () => {
    const testPorts = await undone();
    const step = (label: string) => ({
      kind: "scenes" as const,
      label,
      undo: async () => {},
      redo: async () => {},
    });
    const history = useGlobalHistoryStore.getState();
    history.clear();
    const [previous, refused, following] = [
      step("previous"),
      testPorts.history[0]!,
      step("following"),
    ];
    useGlobalHistoryStore.setState({
      past: [previous],
      future: [refused, following],
    });
    vi.mocked(testPorts.hasChangedStickies).mockResolvedValue(true);

    await useGlobalHistoryStore.getState().redo();

    expect(useGlobalHistoryStore.getState().past).toEqual([previous]);
    expect(useGlobalHistoryStore.getState().future).toEqual([]);
    expect(useGlobalHistoryStore.getState().canRedo).toBe(false);
    expect(testPorts.current.map((entry) => entry.id)).toEqual([
      "folder",
      "scene",
    ]);
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [
        i18next.t("tree.undo.folderRedoContentChanged"),
        { description: i18next.t("tree.undo.laterRedoRemoved") },
      ],
    ]);
    useGlobalHistoryStore.getState().clear();
  });

  it("deletes again when nothing changed", async () => {
    const testPorts = await undone();

    await testPorts.history[0]!.redo();

    expect(testPorts.deletePersisted).toHaveBeenCalledWith("folder");
    expect(testPorts.current).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("deleteTreeSubtree restore snapshots (DR-UND-1)", () => {
  function snapshot(content: string): TreeNodeRestoreSnapshot {
    return {
      content,
      sourceUri: null,
      sourceMtime: null,
      restoreState: { intent: content },
    };
  }
  /** 取引が読んだ行の形。題・あらすじ・狙い（狙いはあらすじと同じ文）を持つ。 */
  function rowWith(content: string, synopsis: string): TreeNodeRestoreSnapshot {
    return {
      ...snapshot(content),
      title: "scene",
      synopsis,
      status: null,
      restoreState: { intent: synopsis },
    };
  }

  it("場面の控えには復元用の欄だけを選び、読み取り時の値があるときだけ添える", async () => {
    const testPorts = ports([
      node("folder", null, "folder"),
      node("a", "folder"),
      node("b", "folder"),
    ]);
    testPorts.loadRestoreSnapshot = async (id) =>
      id === "a"
        ? {
            ...snapshot("本文"),
            restoreState: {
              intent: "狙い",
              aliases: "[]",
              contextMode: "always",
              createdAt: "2026-01-01",
              placedBeatPreview: "[]",
              unplacedBeatPreview: "[]",
            },
          }
        : null;
    await deleteTreeSubtree("folder", testPorts);
    const [[a], [b]] = vi.mocked(testPorts.captureTrash).mock.calls;
    expect(a.sceneFields).toStrictEqual({ intent: "狙い", aliases: "[]" });
    expect(b.sceneFields).toStrictEqual({
      chronicleUnreadable: true,
      aliasesUnreadable: true,
    });
  });

  it("単独の場面の控えに未配置ビートの文字列をそのまま渡す", async () => {
    const testPorts = ports([node("scene", null)]);
    const beats = '[ {"content":null} ]';
    testPorts.loadRestoreSnapshot = async () => ({
      ...snapshot("本文"),
      restoreState: { unplacedBeatsDoc: beats },
    });
    await deleteTreeSubtree("scene", testPorts);
    expect(testPorts.captureTrash).toHaveBeenCalledWith(
      expect.objectContaining({ beats }),
    );
  });

  it("単独の場面を削除したときの本文と未配置ビートの控えを確認する", async () => {
    const testPorts = ports([node("scene", null)]);
    testPorts.loadRestoreSnapshot = async () => snapshot("本文");
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});
    try {
      await deleteTreeSubtree("scene", testPorts);

      expect(testPorts.captureTrash).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: "本文", beats: "[]" }),
      );
      expect(warn).toHaveBeenCalledWith(
        "tree",
        expect.stringMatching(/beat/i),
        expect.stringContaining("scene"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("未配置ビートが空配列と読めた場面には読み取り不能の印を付けない", async () => {
    const testPorts = ports([node("scene", null)]);
    testPorts.loadRestoreSnapshot = async () => ({
      ...snapshot("本文"),
      restoreState: { unplacedBeatsDoc: "[]" },
    });

    await deleteTreeSubtree("scene", testPorts);

    expect(testPorts.captureTrash).toHaveBeenCalledWith(
      expect.objectContaining({ beats: "[]", unplacedBeatsUnreadable: false }),
    );
  });

  it("削除時に読めなかった未配置ビートが Redo で読めたら控えの印を消す", async () => {
    const testPorts = ports([node("scene", null)]);
    testPorts.loadRestoreSnapshot = async () => snapshot("本文");
    vi.mocked(testPorts.cancelTrash).mockReturnValue(true);
    await deleteTreeSubtree("scene", testPorts);
    expect(testPorts.captureTrash).toHaveBeenCalledWith(
      expect.objectContaining({ beats: "[]", unplacedBeatsUnreadable: true }),
    );

    const command = testPorts.history[0]!;
    await command.undo();
    testPorts.loadRestoreSnapshot = async () => ({
      ...snapshot("本文"),
      restoreState: { unplacedBeatsDoc: "[null]" },
    });
    await command.redo();

    // 次の Undo が止まると、Redo 時点の控えがゴミ箱に戻る。
    vi.mocked(testPorts.captureTrash).mockClear();
    vi.mocked(testPorts.restorePersisted).mockRejectedValueOnce(
      new Error("stopped"),
    );
    await expect(command.undo()).rejects.toThrow("stopped");
    expect(testPorts.captureTrash).toHaveBeenCalledWith(
      expect.objectContaining({
        beats: "[null]",
        unplacedBeatsUnreadable: false,
      }),
    );
  });

  it("章の削除では読めた場面ごとの値と代替の本文を控えて復元する", async () => {
    const testPorts = ports([
      node("folder", null, "folder"),
      node("a", "folder"),
      node("b", "folder"),
      node("c", "folder"),
    ]);
    testPorts.loadRestoreSnapshot = async (id) => {
      if (id === "a") throw new Error("read");
      return {
        ...snapshot(id),
        restoreState: { unplacedBeatsDoc: id === "b" ? "bad" : "[null]" },
      };
    };
    await deleteTreeSubtree("folder", testPorts);
    const captures = vi.mocked(testPorts.captureTrash).mock.calls;
    expect(captures.map(([capture]) => capture)).toMatchObject([
      {
        node: { id: "a" },
        content: "content",
        sceneFields: { chronicleUnreadable: true, aliasesUnreadable: true },
      },
      { node: { id: "b" }, beats: "bad" },
      { node: { id: "c" }, beats: "[null]" },
    ]);
    await testPorts.history[0]!.undo();
    expect(testPorts.current).toHaveLength(4);
  });

  it("reads every node's row before the delete and hands it to the restore", async () => {
    const testPorts = ports([
      node("folder", null, "folder"),
      node("scene", "folder"),
    ]);
    testPorts.loadRestoreSnapshot = vi.fn(async (id: string) =>
      snapshot(`row-${id}`),
    );
    const order: string[] = [];
    vi.mocked(testPorts.loadRestoreSnapshot).mockImplementation(async (id) => {
      order.push(`load:${id}`);
      return snapshot(`row-${id}`);
    });
    vi.mocked(testPorts.deletePersisted).mockImplementation(async () => {
      order.push("delete");
    });

    await deleteTreeSubtree("folder", testPorts);
    expect(order).toEqual(["load:folder", "load:scene", "delete"]);
    await testPorts.history[0]!.undo();

    expect(testPorts.restorePersisted).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ id: "folder" }),
      undefined,
      snapshot("row-folder"),
    );
    // A scene's content is the snapshot's (the database's), not a second read.
    expect(testPorts.restorePersisted).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: "scene" }),
      "row-scene",
      snapshot("row-scene"),
    );
    expect(testPorts.loadSceneContent).not.toHaveBeenCalled();
  });

  it("falls back to the scene content read when the row cannot be read, and logs it", async () => {
    const testPorts = ports([node("scene", null)]);
    testPorts.loadRestoreSnapshot = vi.fn().mockRejectedValue(new Error("x"));
    const warn = vi.spyOn(debugLog, "warn").mockImplementation(() => {});

    await deleteTreeSubtree("scene", testPorts);
    await testPorts.history[0]!.undo();

    expect(testPorts.restorePersisted).toHaveBeenCalledWith(
      expect.objectContaining({ id: "scene" }),
      "content",
    );
    expect(warn).toHaveBeenCalledWith(
      "tree",
      "undo snapshot unreadable",
      "scene: x",
    );
    warn.mockRestore();
  });

  it("削除の取引が読んだ行を、取り消しとゴミ箱の控えの正本にする", async () => {
    const testPorts = ports([{ ...node("scene", null), synopsis: "先" }]);
    testPorts.loadRestoreSnapshot = async () => ({
      ...snapshot("本文"),
      title: "scene",
      synopsis: "先",
      status: null,
    });
    // 読んだ後、削除の前に保存された値は、取引の行にだけ入っている。
    vi.mocked(testPorts.deletePersisted).mockResolvedValue({
      deletedIds: ["scene"],
      rows: new Map([["scene", rowWith("後の本文", "後")]]),
    });

    await deleteTreeSubtree("scene", testPorts);
    await testPorts.history[0]!.undo();

    expect(testPorts.captureTrash).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "後の本文",
        node: expect.objectContaining({ synopsis: "後", intent: "後" }),
      }),
    );
    expect(testPorts.restorePersisted).toHaveBeenCalledWith(
      expect.objectContaining({ id: "scene", synopsis: "後" }),
      "後の本文",
      expect.objectContaining({ restoreState: { intent: "後" } }),
    );
    expect(testPorts.current).toEqual([
      expect.objectContaining({ id: "scene", synopsis: "後" }),
    ]);
  });

  it("やり直しの削除が読んだ行で、次の取り消しを入れ直す", async () => {
    const testPorts = ports([{ ...node("scene", null), synopsis: "一" }]);
    testPorts.loadRestoreSnapshot = async () => rowWith("一本文", "一");
    vi.mocked(testPorts.deletePersisted)
      .mockResolvedValueOnce({
        deletedIds: ["scene"],
        rows: new Map([["scene", rowWith("二本文", "二")]]),
      })
      .mockResolvedValueOnce({
        deletedIds: ["scene"],
        rows: new Map([["scene", rowWith("三本文", "三")]]),
      });

    await deleteTreeSubtree("scene", testPorts);
    await testPorts.history[0]!.undo();
    await testPorts.history[0]!.redo();
    await testPorts.history[0]!.undo();

    expect(testPorts.restorePersisted).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "scene", synopsis: "三" }),
      "三本文",
      expect.anything(),
    );
  });

  it.each([
    { name: "メモの行", nodeType: "note" as const, folder: false },
    { name: "章の中のメモの行", nodeType: "note" as const, folder: true },
    { name: "場面の行と本文", nodeType: "scene" as const, folder: false },
    {
      name: "章の中の場面の行と本文",
      nodeType: "scene" as const,
      folder: true,
    },
  ])(
    "$name を読めない時は、削除を始めずに知らせる",
    async ({ nodeType, folder }) => {
      const before = [
        ...(folder ? [node("folder", null, "folder")] : []),
        node("readable", folder ? "folder" : null),
        node("target", folder ? "folder" : null, nodeType),
      ];
      const testPorts = ports(before);
      const error = new Error("read");
      testPorts.loadRestoreSnapshot = async (id) => {
        if (id === "target") throw error;
        return snapshot(id);
      };
      vi.mocked(testPorts.loadSceneContent).mockRejectedValue(error);

      await expect(
        deleteTreeSubtree(folder ? "folder" : "target", testPorts),
      ).resolves.toBe(false);

      expect(testPorts.deletePersisted).not.toHaveBeenCalled();
      expect(testPorts.captureTrash).not.toHaveBeenCalled();
      expect(testPorts.recordChange).not.toHaveBeenCalled();
      expect(testPorts.history).toEqual([]);
      expect(testPorts.current).toEqual(before);
      expect(vi.mocked(testPorts.notifyDeleteFailure).mock.calls).toEqual([
        [error],
      ]);
    },
  );

  it("章の行だけを読めない時と、行がもう無いメモは、今まで通り削除する", async () => {
    const testPorts = ports([
      node("folder", null, "folder"),
      node("gone", "folder", "note"),
    ]);
    testPorts.loadRestoreSnapshot = async (id) => {
      if (id === "folder") throw new Error("read");
      return null;
    };
    await expect(deleteTreeSubtree("folder", testPorts)).resolves.toBe(true);
    expect(testPorts.deletePersisted).toHaveBeenCalledWith("folder");
    expect(testPorts.notifyDeleteFailure).not.toHaveBeenCalled();
  });

  it("やり直しでメモの行を読めない時は、前の控えのまま削除する", async () => {
    const testPorts = ports([node("note", null, "note")]);
    testPorts.loadRestoreSnapshot = vi.fn(async () => snapshot("first"));
    await deleteTreeSubtree("note", testPorts);
    await testPorts.history[0]!.undo();
    vi.mocked(testPorts.loadRestoreSnapshot).mockRejectedValue(new Error("x"));
    await testPorts.history[0]!.redo();
    expect(testPorts.deletePersisted).toHaveBeenCalledTimes(2);
    await testPorts.history[0]!.undo();
    expect(testPorts.restorePersisted).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "note" }),
      undefined,
      snapshot("first"),
    );
  });

  it("puts the re-created row's token and references into the restored store nodes", async () => {
    const testPorts = ports([node("scene", null)]);
    testPorts.loadRestoreSnapshot = vi.fn(async () => snapshot("row"));
    vi.mocked(testPorts.restorePersisted).mockResolvedValue({
      version: 0,
      updatedAt: "2026-11-24T00:00:00.000Z",
      povCharacterId: null,
    });

    await deleteTreeSubtree("scene", testPorts);
    await testPorts.history[0]!.undo();

    expect(testPorts.current).toEqual([
      expect.objectContaining({
        id: "scene",
        version: 0,
        updatedAt: "2026-11-24T00:00:00.000Z",
        povCharacterId: null,
        title: "scene",
      }),
    ]);
  });

  it("reads the rows again before a redo and restores the newer ones on the next undo", async () => {
    const testPorts = ports([node("scene", null)]);
    let generation = 1;
    testPorts.loadRestoreSnapshot = vi.fn(async () =>
      snapshot(`generation-${generation}`),
    );

    await deleteTreeSubtree("scene", testPorts);
    const command = testPorts.history[0]!;
    await command.undo();
    generation = 2;
    await command.redo();
    vi.mocked(testPorts.restorePersisted).mockClear();
    await command.undo();

    expect(testPorts.restorePersisted).toHaveBeenCalledWith(
      expect.objectContaining({ id: "scene" }),
      "generation-2",
      snapshot("generation-2"),
    );
  });

  it("やり直し時に前回の狙いと読み取りの印を控え、再登録にも使う", async () => {
    const testPorts = ports([node("scene", null)]);
    const previous = snapshot("前回");
    previous.restoreState.aliases = '["別名"]';
    previous.restoreState.chroniclePrecision = "exact";
    const marked = {
      intent: "前回",
      chronicleUnreadable: true,
      aliasesUnreadable: true,
    };
    testPorts.loadRestoreSnapshot = vi
      .fn()
      .mockResolvedValueOnce(previous)
      .mockResolvedValueOnce(null);
    vi.mocked(testPorts.cancelTrash).mockReturnValue(true);
    await deleteTreeSubtree("scene", testPorts);
    const command = testPorts.history[0]!;
    await command.undo();
    await command.redo();
    expect(testPorts.captureTrash).toHaveBeenCalledTimes(2);
    expect(
      vi.mocked(testPorts.captureTrash).mock.calls[1][0].sceneFields,
    ).toStrictEqual(marked);
    vi.mocked(testPorts.captureTrash).mockClear();
    vi.mocked(testPorts.restorePersisted).mockRejectedValueOnce(
      new Error("stopped"),
    );
    await expect(command.undo()).rejects.toThrow("stopped");
    expect(testPorts.restorePersisted).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "scene" }),
      "前回",
      previous,
    );
    const [[capture]] = vi.mocked(testPorts.captureTrash).mock.calls;
    expect(capture.sceneFields).toStrictEqual(marked);
  });

  it("keeps the older snapshot when the redo's re-read fails", async () => {
    const testPorts = ports([node("scene", null)]);
    testPorts.loadRestoreSnapshot = vi
      .fn<NonNullable<DeleteTreeSubtreePorts["loadRestoreSnapshot"]>>()
      .mockResolvedValueOnce(snapshot("first"))
      .mockRejectedValue(new Error("later read failed"));

    await deleteTreeSubtree("scene", testPorts);
    const command = testPorts.history[0]!;
    await command.undo();
    await command.redo();
    vi.mocked(testPorts.restorePersisted).mockClear();
    await command.undo();

    expect(testPorts.restorePersisted).toHaveBeenCalledWith(
      expect.objectContaining({ id: "scene" }),
      "first",
      snapshot("first"),
    );
  });
});

describe("deleteTreeSubtree: a folder with a subtree (DR-UND-2)", () => {
  function chapter(): TreeNodeData[] {
    return [
      node("folder", null, "folder"),
      node("scene-1", "folder"),
      node("inner", "folder", "folder"),
      node("scene-2", "inner"),
    ];
  }

  const ids = (nodes: readonly TreeNodeData[]) =>
    nodes.map((entry) => entry.id).sort();

  it("puts the whole subtree back, parents first, and shows it in the store", async () => {
    const testPorts = ports(chapter());
    await deleteTreeSubtree("folder", testPorts);
    expect(testPorts.current).toEqual([]);

    await testPorts.history[0]!.undo();

    const order = vi
      .mocked(testPorts.restorePersisted)
      .mock.calls.map(([restored]) => restored.id);
    expect(order.indexOf("folder")).toBe(0);
    expect(order.indexOf("inner")).toBeLessThan(order.indexOf("scene-2"));
    expect(ids(testPorts.current)).toEqual(
      ["folder", "inner", "scene-1", "scene-2"].sort(),
    );
  });

  it("re-creates only the recorded nodes after a redo, not one added while the folder was back", async () => {
    const testPorts = ports(chapter());
    await deleteTreeSubtree("folder", testPorts);
    const command = testPorts.history[0]!;
    await command.undo();
    // Added to the folder after the Undo (the delete's record does not hold it),
    // together with a child of its own.
    testPorts.applyNodes(
      [
        ...testPorts.current,
        node("added", "inner"),
        node("added-child", "added", "folder"),
      ],
      "scene-1",
    );
    await command.redo();
    expect(testPorts.current).toEqual([]);
    vi.mocked(testPorts.restorePersisted).mockClear();

    await command.undo();

    const restored = vi
      .mocked(testPorts.restorePersisted)
      .mock.calls.map(([entry]) => entry.id);
    expect(restored.sort()).toEqual(
      ["folder", "inner", "scene-1", "scene-2"].sort(),
    );
    expect(ids(testPorts.current)).toEqual(
      ["folder", "inner", "scene-1", "scene-2"].sort(),
    );
  });

  it("drops a recorded node whose parent is a node that was added after the Undo", async () => {
    const testPorts = ports(chapter());
    await deleteTreeSubtree("folder", testPorts);
    const command = testPorts.history[0]!;
    await command.undo();
    // scene-2 was moved under a folder made after the Undo.
    testPorts.applyNodes(
      [
        ...testPorts.current
          .filter((entry) => entry.id !== "scene-2")
          .map((entry) => entry),
        node("made-later", "folder", "folder"),
        node("scene-2", "made-later"),
      ],
      "scene-1",
    );
    await command.redo();
    vi.mocked(testPorts.restorePersisted).mockClear();

    await command.undo();

    // Its parent cannot be re-created (it is not in the record), and the
    // database would refuse it: it is not sent, so the Undo does not stop.
    const restored = vi
      .mocked(testPorts.restorePersisted)
      .mock.calls.map(([entry]) => entry.id);
    expect(restored.sort()).toEqual(["folder", "inner", "scene-1"].sort());
    expect(ids(testPorts.current)).toEqual(
      ["folder", "inner", "scene-1"].sort(),
    );
  });

  describe("when the Undo stops half way", () => {
    it("shows the nodes that came back, rethrows, and leaves the active Scene alone", async () => {
      const testPorts = ports(chapter());
      await deleteTreeSubtree("folder", testPorts);
      testPorts.applyNodes([node("other", null)], "other");
      vi.mocked(testPorts.restorePersisted).mockImplementation(
        async (entry) => {
          if (entry.id === "scene-2") throw new Error("stopped");
        },
      );

      await expect(testPorts.history[0]!.undo()).rejects.toThrow("stopped");

      expect(ids(testPorts.current)).toEqual(
        ["folder", "inner", "other", "scene-1"].sort(),
      );
      expect(testPorts.getActiveSceneId()).toBe("other");
    });

    it("changes nothing in the store when the very first node does not come back", async () => {
      const testPorts = ports(chapter());
      await deleteTreeSubtree("folder", testPorts);
      vi.mocked(testPorts.restorePersisted).mockRejectedValue(
        new Error("stopped"),
      );

      await expect(testPorts.history[0]!.undo()).rejects.toThrow("stopped");

      expect(testPorts.current).toEqual([]);
    });

    it("does not show a node twice when the retained Undo is retried", async () => {
      const testPorts = ports(chapter());
      await deleteTreeSubtree("folder", testPorts);
      let attempt = 0;
      vi.mocked(testPorts.restorePersisted).mockImplementation(
        async (entry) => {
          if (entry.id === "scene-2" && attempt++ === 0) {
            throw new Error("unknown outcome");
          }
        },
      );
      const command = testPorts.history[0]!;

      await expect(command.undo()).rejects.toThrow("unknown outcome");
      await command.undo();

      expect(ids(testPorts.current)).toEqual(
        ["folder", "inner", "scene-1", "scene-2"].sort(),
      );
      // Only the node that had not come back was sent again.
      const sent = vi
        .mocked(testPorts.restorePersisted)
        .mock.calls.map(([entry]) => entry.id);
      expect(sent.filter((entry) => entry === "folder")).toHaveLength(1);
      expect(sent.filter((entry) => entry === "scene-2")).toHaveLength(2);
    });

    it("gives the scenes that did not come back to the Trash again, not the ones that did", async () => {
      const testPorts = ports(chapter());
      let made = 0;
      testPorts.makeTrashTempId = (entry) => `trash-${entry.id}-${++made}`;
      const originalTempIds: string[] = [];
      vi.mocked(testPorts.cancelTrash).mockReturnValue(true);
      await deleteTreeSubtree("folder", testPorts);
      originalTempIds.push(
        ...vi
          .mocked(testPorts.captureTrash)
          .mock.calls.map(([capture]) => capture.tempId),
      );
      vi.mocked(testPorts.captureTrash).mockClear();
      vi.mocked(testPorts.restorePersisted).mockImplementation(
        async (entry) => {
          if (entry.id === "scene-2") throw new Error("stopped");
        },
      );

      await expect(testPorts.history[0]!.undo()).rejects.toThrow("stopped");

      const given = vi
        .mocked(testPorts.captureTrash)
        .mock.calls.map(([capture]) => capture);
      expect(given.map((capture) => capture.node.id)).toEqual(["scene-2"]);
      expect(given[0]).toMatchObject({
        projectId: "project-a",
        content: "content",
        folderHintName: "inner",
      });
      expect(originalTempIds).toHaveLength(2);
      expect(originalTempIds).not.toContain(given[0]!.tempId);
    });

    it("does not add a Trash item for a scene that was already written there", async () => {
      const testPorts = ports(chapter());
      // Past the delay: nothing was pending, so there is nothing to give back.
      vi.mocked(testPorts.cancelTrash).mockReturnValue(false);
      await deleteTreeSubtree("folder", testPorts);
      vi.mocked(testPorts.captureTrash).mockClear();
      vi.mocked(testPorts.restorePersisted).mockRejectedValue(
        new Error("stopped"),
      );

      await expect(testPorts.history[0]!.undo()).rejects.toThrow("stopped");

      expect(testPorts.captureTrash).not.toHaveBeenCalled();
    });

    it("cancels the retained captures again on a retry, with the new temporary ids", async () => {
      const testPorts = ports(chapter());
      let made = 0;
      testPorts.makeTrashTempId = (entry) => `trash-${entry.id}-${++made}`;
      vi.mocked(testPorts.cancelTrash).mockReturnValue(true);
      await deleteTreeSubtree("folder", testPorts);
      let attempt = 0;
      vi.mocked(testPorts.restorePersisted).mockImplementation(
        async (entry) => {
          if (entry.id === "scene-2" && attempt++ === 0) {
            throw new Error("unknown outcome");
          }
        },
      );
      const command = testPorts.history[0]!;
      await expect(command.undo()).rejects.toThrow("unknown outcome");
      const given = vi.mocked(testPorts.captureTrash).mock.calls.at(-1)![0]
        .tempId;
      vi.mocked(testPorts.cancelTrash).mockClear();

      await command.undo();

      expect(vi.mocked(testPorts.cancelTrash).mock.calls.flat()).toContain(
        given,
      );
    });
  });

  describe("a second Undo, after an Undo and a Redo", () => {
    function rig() {
      const testPorts = ports(chapter());
      let made = 0;
      testPorts.makeTrashTempId = (entry) => `trash-${entry.id}-${++made}`;
      let generation = 1;
      testPorts.loadRestoreSnapshot = vi.fn(async (nodeId: string) => ({
        content: `body-${generation}-${nodeId}`,
        sourceUri: null,
        sourceMtime: null,
        restoreState: { unplacedBeatsDoc: `["${generation}-${nodeId}"]` },
      }));
      return {
        testPorts,
        nextGeneration: () => {
          generation += 1;
        },
      };
    }

    it("再度の取り消しの途中でやり直し時点の本文と未配置ビートを積み直す", async () => {
      const { testPorts, nextGeneration } = rig();
      // The first Undo is in time: the captures are pending and get cancelled.
      vi.mocked(testPorts.cancelTrash).mockReturnValue(true);
      await deleteTreeSubtree("folder", testPorts);
      const command = testPorts.history[0]!;
      await command.undo();
      nextGeneration();
      await command.redo();
      vi.mocked(testPorts.captureTrash).mockClear();
      vi.mocked(testPorts.cancelTrash).mockClear();
      vi.mocked(testPorts.restorePersisted).mockImplementation(
        async (entry) => {
          if (entry.id === "scene-2") throw new Error("stopped");
        },
      );

      await expect(command.undo()).rejects.toThrow("stopped");

      // Their captures were cancelled by the first Undo and are not asked
      // again; the scene that did not come back goes to the Trash.
      expect(testPorts.cancelTrash).not.toHaveBeenCalled();
      const given = vi
        .mocked(testPorts.captureTrash)
        .mock.calls.map(([capture]) => capture);
      expect(given.map((capture) => capture.node.id)).toEqual(["scene-2"]);
      expect(given[0]).toMatchObject({
        content: "body-2-scene-2",
        beats: '["2-scene-2"]',
      });
    });

    it("gives nothing back for a scene the first Undo found already in the Trash", async () => {
      const { testPorts } = rig();
      vi.mocked(testPorts.cancelTrash).mockReturnValue(false);
      await deleteTreeSubtree("folder", testPorts);
      const command = testPorts.history[0]!;
      await command.undo();
      await command.redo();
      vi.mocked(testPorts.captureTrash).mockClear();
      vi.mocked(testPorts.restorePersisted).mockRejectedValue(
        new Error("stopped"),
      );

      await expect(command.undo()).rejects.toThrow("stopped");

      expect(testPorts.captureTrash).not.toHaveBeenCalled();
    });

    it("captures nothing when the second Undo completes", async () => {
      const { testPorts } = rig();
      vi.mocked(testPorts.cancelTrash).mockReturnValue(true);
      await deleteTreeSubtree("folder", testPorts);
      const command = testPorts.history[0]!;
      await command.undo();
      await command.redo();
      vi.mocked(testPorts.captureTrash).mockClear();

      await command.undo();

      expect(testPorts.captureTrash).not.toHaveBeenCalled();
    });
  });

  it("cancels the delayed Trash captures before the first node is restored, and gives none back on success", async () => {
    const testPorts = ports(chapter());
    const order: string[] = [];
    vi.mocked(testPorts.cancelTrash).mockImplementation((tempId) => {
      order.push(`cancel:${tempId}`);
      return true;
    });
    vi.mocked(testPorts.restorePersisted).mockImplementation(async (entry) => {
      order.push(`restore:${entry.id}`);
    });
    await deleteTreeSubtree("folder", testPorts);
    vi.mocked(testPorts.captureTrash).mockClear();

    await testPorts.history[0]!.undo();

    expect(order.slice(0, 2).sort()).toEqual([
      "cancel:trash-scene-1",
      "cancel:trash-scene-2",
    ]);
    expect(order[2]).toBe("restore:folder");
    expect(testPorts.captureTrash).not.toHaveBeenCalled();
  });
});

describe("findDeleteReadFailure (まとめての削除の前)", () => {
  it("メモの行が読めなければ、本文が読めていても失敗を返す", async () => {
    const error = new Error("row");
    const readable: TreeNodeRestoreSnapshot = {
      content: "本文",
      sourceUri: null,
      sourceMtime: null,
      restoreState: {},
    };
    const result = await findDeleteReadFailure(
      [node("a", null, "note"), node("b", null, "note")],
      ["a", "b"],
      {
        checkRows: async () => {
          throw new Error("batch");
        },
        loadRestoreSnapshot: async (id) => {
          if (id === "b") throw error;
          return readable;
        },
        loadSceneContent: async () => "本文",
      },
    );
    expect(result).toEqual({ error });
  });
});
