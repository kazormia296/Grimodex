// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTreeNode, type CreateTreeNodePorts } from "./createTreeNode";
import type { TreeNodeData } from "@/features/tree/treeStore";
import {
  useGlobalHistoryStore,
  type HistoryCommand,
} from "@/store/globalHistoryStore";
import {
  flushAutoSavesForEntity,
  hasPendingOrFailedAutoSaveForEntity,
  useAutoSave,
} from "@/hooks/useAutoSave";
import { runCoordinatedDocumentSave } from "@/features/editor/document/documentSaveCoordinator";
import i18next from "@/lib/i18n";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

afterEach(() => {
  useGlobalHistoryStore.getState().clear();
  vi.clearAllMocks();
});

function makeNode(id: string, title: string): TreeNodeData {
  return {
    id,
    projectId: "project-a",
    parentId: null,
    nodeType: "scene",
    title,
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

function ports(nodes: TreeNodeData[]): CreateTreeNodePorts & {
  current: TreeNodeData[];
  history: HistoryCommand[];
} {
  const state = { nodes: [...nodes] };
  const history: HistoryCommand[] = [];
  return {
    current: state.nodes,
    history,
    ensureWritable: vi.fn(),
    getProjectId: () => "project-a",
    getNodes: () => state.nodes,
    isCurrentAuthority: () => true,
    getSetting: (_key, fallback) => fallback,
    createPersisted: vi.fn(async (record) => ({
      ...makeNode(record.id, record.title),
      nodeType: record.nodeType,
    })),
    flushPendingAutoSaves: vi.fn().mockResolvedValue(undefined),
    hasPendingOrFailedAutoSave: vi.fn().mockReturnValue(false),
    flushPendingTrash: vi.fn().mockResolvedValue(undefined),
    deletePersisted: vi.fn().mockResolvedValue(undefined),
    recreatePersisted: vi.fn(async (node) => node),
    tryAcquireCreationAuthority: () => ({ release: vi.fn() }),
    tryAcquireNavigationAuthority: vi.fn(() => ({ release: vi.fn() })),
    applyCreated: (node) => {
      state.nodes = [...state.nodes, node];
    },
    applyRemoved: (id) => {
      state.nodes = state.nodes.filter((node) => node.id !== id);
    },
    recomputeSceneOrder: vi.fn(),
    closeTabs: vi.fn(),
    revealEditorDocument: vi.fn(),
    isReplaying: () => false,
    pushHistory: (command) => history.push(command),
    recordChange: vi.fn(),
  };
}

describe("createTreeNode", () => {
  it("creates a named node and composes undo/redo through ports", async () => {
    const testPorts = ports([]);
    const created = await createTreeNode(
      { nodeType: "scene", parentId: null },
      testPorts,
    );

    expect(created).not.toBeNull();
    expect(created!.title).toBe("シーン 1");
    expect(testPorts.history).toHaveLength(1);
    expect(testPorts.history[0]).toMatchObject({
      kind: "scenes",
      entityId: created!.id,
    });
    await testPorts.history[0]!.undo();
    expect(testPorts.closeTabs).toHaveBeenCalledWith(created!.id);
    await testPorts.history[0]!.redo();
    expect(testPorts.revealEditorDocument).toHaveBeenCalledWith(created!.id);
  });

  it("keeps mobile creation undoable without revealing a desktop tab on redo", async () => {
    const testPorts = ports([]);
    const created = await createTreeNode(
      {
        nodeType: "scene",
        parentId: null,
        interaction: "mobile",
      },
      testPorts,
    );

    expect(testPorts.history).toHaveLength(1);
    await testPorts.history[0]!.undo();
    await testPorts.history[0]!.redo();

    expect(testPorts.recreatePersisted).toHaveBeenCalledWith(
      expect.objectContaining({ id: created!.id }),
    );
    expect(testPorts.revealEditorDocument).not.toHaveBeenCalled();
  });

  it("flushes and checks saves before taking navigation authority and deleting", async () => {
    const testPorts = ports([]);
    const created = await createTreeNode(
      { nodeType: "scene", parentId: null },
      testPorts,
    );

    await testPorts.history[0]!.undo();

    expect(testPorts.flushPendingAutoSaves).toHaveBeenCalledWith(created!.id);
    expect(testPorts.hasPendingOrFailedAutoSave).toHaveBeenCalledWith(
      created!.id,
    );
    expect(testPorts.flushPendingAutoSaves).toHaveBeenCalledBefore(
      testPorts.hasPendingOrFailedAutoSave,
    );
    expect(testPorts.hasPendingOrFailedAutoSave).toHaveBeenCalledBefore(
      testPorts.tryAcquireNavigationAuthority,
    );
    expect(testPorts.tryAcquireNavigationAuthority).toHaveBeenCalledBefore(
      testPorts.deletePersisted,
    );
  });

  it.each(["hasPendingOrFailedAutoSave", "flushPendingTrash"] as const)(
    "refuses before deletion when %s reports pending content",
    async (blockingPort) => {
      const testPorts = ports([]);
      if (blockingPort === "hasPendingOrFailedAutoSave") {
        vi.mocked(testPorts[blockingPort]).mockReturnValue(true);
      } else {
        vi.mocked(testPorts[blockingPort]).mockRejectedValue(
          new Error("pending trash"),
        );
      }
      const created = await createTreeNode(
        { nodeType: "note", parentId: null },
        testPorts,
      );

      await expect(testPorts.history[0]!.undo()).rejects.toMatchObject({
        message: expect.stringContaining("version conflict"),
        historyNoticeHandled: true,
      });
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        i18next.t("tree.undo.noteContentAdded"),
      );
      expect(testPorts.tryAcquireNavigationAuthority).not.toHaveBeenCalled();
      expect(testPorts.deletePersisted).not.toHaveBeenCalled();
      expect(testPorts.getNodes()).toEqual([created]);
      expect(testPorts.closeTabs).not.toHaveBeenCalled();
    },
  );

  it.each(["scene", "note", "folder"] as const)(
    "drops only the refused %s creation from global history and shows one toast",
    async (nodeType) => {
      const history = useGlobalHistoryStore.getState();
      const earlier: HistoryCommand = {
        kind: "scenes",
        label: "earlier",
        undo: vi.fn(),
        redo: vi.fn(),
      };
      history.push(earlier);
      const testPorts = ports([]);
      const created = await createTreeNode(
        { nodeType, parentId: null },
        testPorts,
      );
      const command = testPorts.history[0]!;
      const undo = vi.fn(command.undo);
      history.push({ ...command, undo });
      const later = { ...earlier, label: "later" };
      history.push(later);
      await history.undo();
      const message =
        "TREE_CREATE_UNDO_CONTENT_ADDED: version conflict: added content";
      vi.mocked(testPorts.deletePersisted).mockRejectedValueOnce(
        new Error("tree_node_delete failed", { cause: new Error(message) }),
      );

      await expect(history.undo()).resolves.toBeUndefined();

      await expect(undo.mock.results[0]!.value).rejects.toMatchObject({
        message,
        historyNoticeHandled: true,
      });
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        i18next.t(`tree.undo.${nodeType}ContentAdded`),
      );
      expect(useGlobalHistoryStore.getState().past).toEqual([earlier]);
      expect(useGlobalHistoryStore.getState().future).toEqual([later]);
      expect(testPorts.getNodes()).toEqual([created]);
      expect(testPorts.closeTabs).not.toHaveBeenCalled();
    },
  );

  it("preserves unrelated delete errors", async () => {
    const testPorts = ports([]);
    const error = new Error("delete failed");
    vi.mocked(testPorts.deletePersisted).mockRejectedValueOnce(error);
    await createTreeNode({ nodeType: "scene", parentId: null }, testPorts);

    await expect(testPorts.history[0]!.undo()).rejects.toBe(error);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "flushes the real autosave during global replay (save fails: %s)",
    async (saveFails) => {
      const history = useGlobalHistoryStore.getState();
      const testPorts = ports([]);
      testPorts.pushHistory = history.push;
      testPorts.flushPendingAutoSaves = (id) =>
        flushAutoSavesForEntity("tree", id);
      testPorts.hasPendingOrFailedAutoSave = (id) =>
        hasPendingOrFailedAutoSaveForEntity("tree", id);
      const created = await createTreeNode(
        { nodeType: "scene", parentId: null },
        testPorts,
      );
      const key = {
        kind: "tree",
        id: created!.id,
        storage: "database",
      } as const;
      const persist = vi.fn(async () => {
        expect(useGlobalHistoryStore.getState().isReplaying).toBe(true);
        expect(testPorts.tryAcquireNavigationAuthority).not.toHaveBeenCalled();
        if (saveFails) throw new Error("save failed");
      });
      const editor = renderHook(() =>
        useAutoSave(() => runCoordinatedDocumentSave(key, persist), 60_000, {
          documentKey: () => key,
        }),
      );
      try {
        act(() => expect(editor.result.current.schedule()).toBe(true));
        expect(persist).not.toHaveBeenCalled();

        await history.undo();

        expect(persist).toHaveBeenCalledOnce();
        if (saveFails) {
          expect(editor.result.current.status()).toBe("unsaved");
          expect(testPorts.deletePersisted).not.toHaveBeenCalled();
          expect(testPorts.closeTabs).not.toHaveBeenCalled();
          expect(vi.mocked(toast.error).mock.calls).toEqual([
            [i18next.t("autoSave.failed", { reason: "save failed" })],
            [i18next.t("tree.undo.sceneContentAdded")],
          ]);
        } else {
          expect(persist).toHaveBeenCalledBefore(testPorts.deletePersisted);
          expect(testPorts.deletePersisted).toHaveBeenCalledExactlyOnceWith(
            created!.id,
          );
          expect(editor.result.current.status()).toBe("clean");
        }
      } finally {
        editor.result.current.cancel();
        editor.unmount();
      }
    },
  );
});
