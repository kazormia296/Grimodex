// @vitest-environment happy-dom
//
// AI Branch の確認中に board を切り替えたときの保存先と画面反映を確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReactFlowProvider, useStoreApi } from "@xyflow/react";
import { toast } from "sonner";
import type { MapAiBranch, MapBoard, MapEdge, MapSticky } from "@/db/schema";
import * as treeApi from "@/features/tree/api";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useProjectStore } from "@/features/project/projectStore";
import type { Project } from "@/features/project/api";
import i18next from "@/lib/i18n";
import * as mapEdges from "./hooks/useMapEdges";
import * as mapNodes from "./hooks/useMapNodes";
import * as mapApi from "./mapApi";
import { useMapStore } from "./mapStore";

const h = vi.hoisted(() => ({
  projectId: "project-1",
  boards: new Map<string, unknown>(),
  stickies: new Map<string, unknown[]>(),
  positions: new Map<string, unknown[]>(),
  edges: new Map<string, MapEdge[]>(),
  aiBranches: new Map<string, unknown[]>(),
  /** board-b の listAiBranches を保留する gate（null なら即時）。 */
  boardBGate: null as Promise<void> | null,
  createAiBranch: vi.fn(),
  getAiBranchSnapshot: vi.fn(),
  runAiBranchGeneration: vi.fn(),
  createSticky: vi.fn(),
  createUserEdge: vi.fn(),
  deleteSticky: vi.fn(),
  deleteAiBranch: vi.fn(),
  getSticky: vi.fn(),
  eraseAiBranchSnapshot: vi.fn(),
  restoreAiBranchSnapshot: vi.fn(),
  deleteStickyForHistory: vi.fn(),
  eraseAiBranchForHistory: vi.fn(),
  deleteAiBranchForHistory: vi.fn(),
}));

vi.mock("@/features/project/projectStore", async (orig) => ({
  ...(await orig<object>()),
  getCurrentProjectId: () => h.projectId,
  useCurrentProjectId: () => h.projectId,
}));

vi.mock("@/features/ai-policy/useAiGate", () => ({
  useAiGate: () => ({
    presentation: "enabled",
    tooltip: null,
    capability: { state: "enabled" },
  }),
}));

vi.mock("@/features/codex/codexRelationApi", () => ({
  listCodexRelations: vi.fn().mockResolvedValue([]),
}));

vi.mock("./aiBranchContext", async (orig) => ({
  ...(await orig<object>()),
  runAiBranchGeneration: h.runAiBranchGeneration,
  listAiBranchCodexIdsNotSent: vi.fn().mockResolvedValue(new Set()),
}));

vi.mock("./mapApi", async (orig) => ({
  ...(await orig<object>()),
  listBoards: vi.fn(async () => [...h.boards.values()]),
  getOrCreateBoard: vi.fn(async () => [...h.boards.values()][0]),
  getMapBoard: vi.fn(async (id: string) => h.boards.get(id) ?? null),
  listNodePositions: vi.fn(async (id: string) => h.positions.get(id) ?? []),
  listUserEdges: vi.fn(async (id: string) => h.edges.get(id) ?? []),
  listFrames: vi.fn(async () => []),
  listStickies: vi.fn(async (id: string) => h.stickies.get(id) ?? []),
  listAiBranches: vi.fn(async (id: string) => {
    if (id === "board-b" && h.boardBGate) await h.boardBGate;
    return h.aiBranches.get(id) ?? [];
  }),
  createAiBranch: h.createAiBranch,
  createSticky: h.createSticky,
  createUserEdge: h.createUserEdge,
  deleteSticky: h.deleteSticky,
  deleteAiBranch: h.deleteAiBranch,
  getSticky: h.getSticky,
  getAiBranchSnapshot: h.getAiBranchSnapshot,
  eraseAiBranchSnapshot: h.eraseAiBranchSnapshot,
  restoreAiBranchSnapshot: h.restoreAiBranchSnapshot,
  updateMapBoardSettings: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./mapUndoGuard", async (orig) => ({
  ...(await orig<typeof import("./mapUndoGuard")>()),
  deleteStickyForHistory: h.deleteStickyForHistory,
  eraseAiBranchForHistory: h.eraseAiBranchForHistory,
  deleteAiBranchForHistory: h.deleteAiBranchForHistory,
}));

import { MapCanvas } from "./MapCanvas";
import { AiBranchStoppedError } from "./mapAiApi";

const NOW = "2026-01-01T00:00:00.000Z";

function board(id: string): MapBoard {
  return {
    id,
    projectId: h.projectId,
    title: id,
    sortOrder: 0,
    mode: "free",
    viewportX: 0,
    viewportY: 0,
    viewportZoom: 1,
    showConfig: "{}",
    colorBy: "none",
    createdAt: NOW,
    updatedAt: NOW,
  } as MapBoard;
}

function position(
  boardId: string,
  kind: "sticky" | "ai_branch" | "scene",
  id: string,
) {
  return {
    id: `pos-${id}`,
    boardId,
    nodeRefType: kind,
    aiBranchId: kind === "ai_branch" ? id : null,
    stickyId: kind === "sticky" ? id : null,
    treeNodeId: kind === "scene" ? id : null,
    codexEntryId: null,
    snippetId: null,
    x: 100,
    y: 100,
    pinned: 0,
    zIndex: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function sticky(boardId: string, id: string, title: string): MapSticky {
  return {
    id,
    boardId,
    title,
    body: '{"type":"doc","content":[]}',
    previewText: null,
    paletteId: "default",
    colorSlot: 0,
    aiBranchId: null,
    aiDerived: 0,
    sourceChatMessageId: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as unknown as MapSticky;
}

/** 描画されている React Flow の node id。 */
function renderedNodeIds(): string[] {
  return Array.from(document.querySelectorAll(".react-flow__node")).map(
    (el) => el.getAttribute("data-id") ?? "",
  );
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const PROMPT = "無人駅の怪談";

function newBranchResult(boardId: string) {
  const branch = {
    id: "branch-new",
    boardId,
    prompt: PROMPT,
    seedNodeIds: "[]",
    sessionId: null,
    model: null,
    tokenUsage: null,
    createdAt: NOW,
    updatedAt: NOW,
  } as MapAiBranch;
  return {
    branch,
    stickies: [sticky(boardId, "sticky-new", "NEW-STICKY")],
    positions: [
      position(boardId, "ai_branch", "branch-new"),
      position(boardId, "sticky", "sticky-new"),
    ],
    edges: [],
    writeReceipt: {},
  };
}

async function openDialogAndType(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /AI Branch/ }));
  const textarea =
    await screen.findByPlaceholderText("アイデアを展開してください…");
  await user.type(textarea, PROMPT);
}

function toggles(bodyWrite: boolean, writes: boolean) {
  return {
    chat: true,
    bodyWrite,
    analysis: true,
    structureWrite: writes,
    knowledgeWrite: writes,
  };
}
/** 新しく作る作品の既定（構成と知識の書き込みはオフ）。 */
const NEW_PROJECT_POLICY = JSON.stringify({
  preset: "custom",
  toggles: toggles(true, false),
});
const ASSIST_OFF_POLICY = JSON.stringify({
  preset: "assist-off",
  toggles: toggles(false, true),
});
const BROKEN_POLICY = "{broken";

/** undefined は「一覧に無い（未読込の）作品」。 */
function setProjectPolicy(aiPolicy: string | null | undefined) {
  useProjectStore.setState({
    projects:
      aiPolicy === undefined ? [] : [{ id: h.projectId, aiPolicy } as Project],
  });
}

async function renderOnBoardA() {
  const user = userEvent.setup();
  render(
    <ReactFlowProvider>
      <MapCanvas />
    </ReactFlowProvider>,
  );
  // board A（先頭）が読み込まれ、その付箋が出る。
  await waitFor(() => expect(renderedNodeIds()).toContain("sticky:sa"));
  expect(useMapStore.getState().activeBoardId).toBe("board-a");
  return user;
}

beforeEach(() => {
  setProjectPolicy(NEW_PROJECT_POLICY);
  h.boards.clear();
  h.boards.set("board-a", board("board-a"));
  h.boards.set("board-b", board("board-b"));
  h.stickies.set("board-a", [sticky("board-a", "sa", "A-STICKY")]);
  h.stickies.set("board-b", [sticky("board-b", "sb", "B-STICKY")]);
  h.positions.set("board-a", [position("board-a", "sticky", "sa")]);
  h.positions.set("board-b", [position("board-b", "sticky", "sb")]);
  h.edges.clear();
  h.aiBranches.clear();
  h.boardBGate = null;
  vi.spyOn(toast, "error").mockImplementation(() => "");
  h.createAiBranch.mockReset();
  h.getAiBranchSnapshot.mockReset().mockResolvedValue(null);
  h.runAiBranchGeneration.mockReset();
  useGlobalHistoryStore.getState().clear();
  useMapStore.setState({ activeBoardId: null });
  useWorkspaceStore.setState({
    activeWorkspacePath: "/ws",
    workspaceSwitchInProgress: false,
  });
  setCurrentWorkspaceIdentity({ path: "/ws", openRevision: 1 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setCurrentWorkspaceIdentity(null);
});

it("AI Branch の確認画面を読み込む間に再起動しても最初の種を保つ", async () => {
  await renderOnBoardA();
  fireEvent.contextMenu(document.querySelector('[data-id="sticky:sa"]')!);
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: i18next.t("map.menu.generateAiBranch"),
    }),
  );
  // 初回の import が解決する前に、パレットからもう一度開く。
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /AI Branch/ }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("A-STICKY")).toBeInTheDocument();
});

it("一括削除の Undo は両端が残る線だけを画面に戻して件数を知らせる", async () => {
  const boardId = "board-a";
  const edge = (id: string, toPositionId: string): MapEdge => ({
    id,
    boardId,
    fromPositionId: "pos-sa",
    toPositionId,
    forwardLabel: id,
    backwardLabel: null,
    labels: "[]",
    style: "solid",
    direction: "none",
    color: "currentColor",
    createdAt: NOW,
    updatedAt: NOW,
  });
  const live = edge("live", "pos-peer");
  const missing = edge("missing", "pos-removed");
  h.positions
    .get(boardId)!
    .push(
      position(boardId, "sticky", "peer"),
      position(boardId, "sticky", "removed"),
    );
  h.stickies
    .get(boardId)!
    .push(
      sticky(boardId, "peer", "Peer"),
      sticky(boardId, "removed", "Removed"),
    );
  h.edges.set(boardId, [live, missing]);
  const warning = vi.spyOn(toast, "warning").mockImplementation(() => "");
  const edgesHook = vi.spyOn(mapEdges, "useMapEdges");
  vi.spyOn(mapApi, "deleteUserEdge").mockResolvedValue(undefined);
  h.createUserEdge.mockReset().mockImplementation(async ({ id }) => {
    if (id !== live.id) throw new Error("FOREIGN KEY constraint failed");
    return live;
  });

  let flowStore: ReturnType<typeof useStoreApi>;
  function CaptureFlowStore() {
    flowStore = useStoreApi();
    return null;
  }
  const { container } = render(
    <ReactFlowProvider>
      <MapCanvas />
      <CaptureFlowStore />
    </ReactFlowProvider>,
  );
  await waitFor(() => expect(flowStore.getState().edges).toHaveLength(2));
  const { edges, setEdges } = flowStore!.getState();
  act(() => setEdges(edges.map((e) => ({ ...e, selected: true }))));
  fireEvent.keyDown(container.firstElementChild!, { key: "Delete" });
  await waitFor(() =>
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1),
  );
  expect(edgesHook.mock.lastCall?.[0].userEdges).toEqual([]);
  h.positions.set(boardId, h.positions.get(boardId)!.slice(0, 2));

  await act(() => useGlobalHistoryStore.getState().undo());
  expect(h.createUserEdge).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: live.id }),
  );
  expect(edgesHook.mock.lastCall?.[0].userEdges).toEqual([live]);
  expect(flowStore!.getState().edges.map((e) => e.id)).toEqual(["user:live"]);
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    "つなぐ先が無くなった線は戻せませんでした（1 本）。",
  );
});

describe("MapCanvas sticky history guard routing", () => {
  function openNodeMenu(id: string) {
    const node = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    expect(node).not.toBeNull();
    fireEvent.contextMenu(node!);
  }

  const cases = [
    ["stickyCreate", "undo", "stickyCreateBlocked"],
    ["branchStickyCreate", "undo", "stickyCreateBlocked"],
    ["stickyDelete", "redo", "stickyRedoDeleteBlocked"],
    ["aiBranchGenerate", "undo", "aiBranchUndoBlocked"],
    ["aiBranchBulkDelete", "redo", "stickyRedoDeleteBlocked"],
  ] as const;
  it.each(
    cases.flatMap((testCase) =>
      (["refused", "erased"] as const).map(
        (outcome) => [...testCase, outcome] as const,
      ),
    ),
  )(
    "%s calls the %s guard before changing the canvas (%s, %s)",
    async (operation, replay, notice, outcome) => {
      const nodes = vi.spyOn(mapNodes, "useMapNodes");
      const positionIds = () =>
        nodes.mock.lastCall![0].positions.map((row) => row.id);
      const id = operation === "stickyDelete" ? "sa" : "sticky-new";
      const stickyRow = sticky("board-a", id, "STICKY");
      const stickyPosition = position("board-a", "sticky", id);
      h.createSticky.mockResolvedValue({
        sticky: stickyRow,
        position: stickyPosition,
      });
      h.getSticky.mockResolvedValue(stickyRow);
      h.deleteSticky.mockClear().mockResolvedValue(undefined);
      const edge = {
        id: "edge-new",
        fromPositionId: "pos-sa",
        toPositionId: stickyPosition.id,
      };
      h.createUserEdge.mockResolvedValue(edge);
      const receipt = {
        maintenanceTransactionId: "tx",
        undoJournalId: "journal",
      };
      const result = { ...newBranchResult("board-a"), writeReceipt: receipt };
      const snapshot = {
        branch: result.branch,
        branchPosition: result.positions[0],
        stickies: result.stickies,
        stickyPositions: [result.positions[1]],
        edges: [],
        spans: [],
      };
      const conflict = new Error("version conflict");
      h.deleteStickyForHistory.mockReset();
      h.eraseAiBranchForHistory.mockReset();
      if (outcome === "refused") {
        h.deleteStickyForHistory.mockRejectedValue(conflict);
        h.eraseAiBranchForHistory.mockRejectedValue(conflict);
      } else {
        h.deleteStickyForHistory.mockResolvedValue(undefined);
        h.eraseAiBranchForHistory.mockResolvedValue(new Set([id]));
      }
      h.eraseAiBranchSnapshot.mockClear().mockResolvedValue(receipt);
      h.restoreAiBranchSnapshot.mockResolvedValue(receipt);
      if (
        operation === "aiBranchGenerate" ||
        operation === "aiBranchBulkDelete"
      ) {
        h.getAiBranchSnapshot.mockResolvedValue(snapshot);
        h.runAiBranchGeneration.mockResolvedValue([
          { title: "NEW-STICKY", body: "{}" },
        ]);
        h.createAiBranch.mockResolvedValue(result);
      }
      if (operation === "aiBranchBulkDelete") {
        h.aiBranches.set("board-a", [result.branch]);
        h.positions.get("board-a")!.push(...result.positions);
        h.stickies.get("board-a")!.push(...result.stickies);
      }
      const user = await renderOnBoardA();
      if (operation === "stickyCreate") {
        await user.click(
          screen.getByRole("button", {
            name: i18next.t("map.palette.addSticky"),
          }),
        );
      } else if (operation === "branchStickyCreate") {
        openNodeMenu("sticky:sa");
        await user.click(
          await screen.findByRole("menuitem", {
            name: i18next.t("map.menu.branchFromHere"),
          }),
        );
      } else if (operation === "stickyDelete") {
        openNodeMenu("sticky:sa");
        await user.click(
          await screen.findByRole("menuitem", {
            name: i18next.t("common.delete"),
          }),
        );
      } else if (operation === "aiBranchGenerate") {
        await openDialogAndType(user);
        await user.click(screen.getByRole("button", { name: "生成" }));
      } else {
        openNodeMenu("ai_branch:branch-new");
        await user.click(
          await screen.findByRole("menuitem", {
            name: i18next.t("map.menu.deleteWithDerived"),
          }),
        );
        await user.click(
          await screen.findByRole("button", {
            name: i18next.t("common.delete"),
          }),
        );
      }
      await waitFor(() =>
        expect(useGlobalHistoryStore.getState().past.at(-1)?.label).toBe(
          i18next.t(`map.history.${operation}`),
        ),
      );
      if (replay === "redo")
        await act(() => useGlobalHistoryStore.getState().undo());

      const before = renderedNodeIds();
      const positionsBefore = positionIds();
      const branchResult =
        operation === "aiBranchGenerate" || operation === "aiBranchBulkDelete";
      expect(before).toContain(`sticky:${id}`);
      expect(positionsBefore).toContain(stickyPosition.id);
      await act(() => useGlobalHistoryStore.getState()[replay]());
      const removedNodes = new Set([
        `sticky:${id}`,
        ...(branchResult ? ["ai_branch:branch-new"] : []),
      ]);
      const removedPositions = new Set([
        stickyPosition.id,
        ...(branchResult ? [snapshot.branchPosition.id] : []),
      ]);
      expect(renderedNodeIds()).toEqual(
        outcome === "erased"
          ? before.filter((node) => !removedNodes.has(node))
          : before,
      );
      expect(positionIds()).toEqual(
        outcome === "erased"
          ? positionsBefore.filter((pos) => !removedPositions.has(pos))
          : positionsBefore,
      );
      if (
        operation === "aiBranchGenerate" ||
        operation === "aiBranchBulkDelete"
      ) {
        expect(h.eraseAiBranchForHistory).toHaveBeenCalledExactlyOnceWith(
          snapshot,
          expect.objectContaining({ origin: replay }),
          notice,
        );
        expect(h.eraseAiBranchSnapshot).toHaveBeenCalledTimes(
          operation === "aiBranchBulkDelete" ? 1 : 0,
        );
      } else {
        expect(h.deleteStickyForHistory).toHaveBeenCalledExactlyOnceWith(
          stickyRow,
          notice,
          ...(operation === "branchStickyCreate" ? [edge] : []),
        );
        expect(h.deleteSticky).toHaveBeenCalledTimes(
          operation === "stickyDelete" ? 1 : 0,
        );
      }
    },
  );
});

const branchRestoreEntries = [
  "Delete キー",
  "× ボタン",
  "一括削除",
  "生成のやり直し",
  "× ボタン（復元後の読み直し失敗）",
];

it.each(branchRestoreEntries)(
  "%s で枝を復元した後の線と通知を更新する",
  async (entry) => {
    const edgesHook = vi.spyOn(mapEdges, "useMapEdges");
    const notice = vi.spyOn(toast, "warning").mockImplementation(() => "");
    const canvasEdges = () => edgesHook.mock.lastCall?.[0].userEdges;
    const generate = entry === "生成のやり直し";
    const bulk = entry === "一括削除";
    const branchOnly = !generate && !bulk;
    const readFails = entry === "× ボタン（復元後の読み直し失敗）";
    const boardId = "board-a";
    const base = newBranchResult(boardId);
    const edge = (
      id: string,
      fromPositionId: string,
      toPositionId: string,
    ): MapEdge => ({
      id,
      boardId,
      fromPositionId,
      toPositionId,
      forwardLabel: "控えのラベル",
      backwardLabel: "逆向きのラベル",
      labels: "[]",
      style: "solid",
      direction: "bidirectional",
      color: "#333333",
      createdAt: NOW,
      updatedAt: NOW,
    });
    const incoming = edge("incoming", "pos-sa", base.positions[0].id);
    const surviving = edge("sticky-edge", base.positions[1].id, "pos-sa");
    const missing = edge("missing", base.positions[0].id, "pos-gone");
    const unrelated = edge("unrelated", "pos-sa", "pos-unrelated");
    const receipt = {
      maintenanceTransactionId: "tx",
      undoJournalId: "journal",
    };
    const result = {
      ...base,
      edges: [incoming, surviving, missing],
      writeReceipt: receipt,
    };
    const snapshot = {
      branch: result.branch,
      branchPosition: result.positions[0],
      stickies: result.stickies,
      stickyPositions: [result.positions[1]],
      edges: result.edges,
      spans: [],
    };
    h.edges.set(boardId, generate ? [unrelated] : [unrelated, ...result.edges]);
    if (generate) {
      h.runAiBranchGeneration.mockResolvedValue([
        { title: "NEW-STICKY", body: "{}" },
      ]);
      h.createAiBranch.mockResolvedValue(result);
    } else {
      h.aiBranches.set(boardId, [result.branch]);
      h.stickies.get(boardId)!.push(...result.stickies);
      h.positions.get(boardId)!.push(...result.positions);
    }
    h.getAiBranchSnapshot.mockResolvedValue(snapshot);
    h.deleteAiBranch.mockClear().mockResolvedValue(receipt);
    h.eraseAiBranchSnapshot.mockClear().mockResolvedValue(receipt);
    h.eraseAiBranchForHistory
      .mockClear()
      .mockResolvedValue(new Set(["sticky-new"]));
    h.restoreAiBranchSnapshot.mockClear().mockResolvedValue(receipt);
    h.deleteAiBranchForHistory.mockClear().mockResolvedValue(undefined);

    const user = await renderOnBoardA();
    if (readFails) {
      useGlobalHistoryStore.getState().push({
        kind: "map",
        label: "先に行った操作",
        undo: vi.fn(),
        redo: vi.fn(),
      });
    }
    if (generate) {
      await openDialogAndType(user);
      await user.click(screen.getByRole("button", { name: "生成" }));
    }
    const node = await waitFor(() => {
      const branchNode = document.querySelector(
        '[data-id="ai_branch:branch-new"]',
      );
      expect(branchNode).not.toBeNull();
      return branchNode!;
    });
    if (generate) {
      await waitFor(() =>
        expect(useGlobalHistoryStore.getState().canUndo).toBe(true),
      );
      await act(() => useGlobalHistoryStore.getState().undo());
    } else if (bulk) {
      fireEvent.contextMenu(node);
      await user.click(
        await screen.findByRole("menuitem", {
          name: i18next.t("map.menu.deleteWithDerived"),
        }),
      );
      await user.click(
        await screen.findByRole("button", { name: i18next.t("common.delete") }),
      );
    } else if (entry === "Delete キー") {
      fireEvent.keyDown(node, { key: "Enter" });
      fireEvent.keyDown(node, { key: "Delete" });
    } else {
      await user.hover(screen.getByText(PROMPT));
      fireEvent.click(
        await screen.findByTitle(i18next.t("map.tooltip.deleteAiBranch")),
      );
    }
    await waitFor(() =>
      expect(renderedNodeIds()).not.toContain("ai_branch:branch-new"),
    );
    if (branchOnly)
      expect(h.deleteAiBranch).toHaveBeenCalledExactlyOnceWith(
        result.branch.id,
      );
    const edgesAfterDelete = branchOnly ? [unrelated, surviving] : [unrelated];
    expect(canvasEdges()).toEqual(edgesAfterDelete);
    expect(notice).not.toHaveBeenCalled();

    const saved = { ...surviving, forwardLabel: "保存済みの新しいラベル" };
    h.edges.set(boardId, [unrelated, incoming, saved]);
    if (readFails) {
      vi.spyOn(mapApi, "updateUserEdge").mockResolvedValueOnce(saved);
      await act(() =>
        edgesHook.mock.lastCall![0].onUserEdgeLabelSave!(
          saved.id,
          "forwardLabel",
          saved.forwardLabel,
        ),
      );
      expect(canvasEdges()).toEqual([unrelated, saved]);
      vi.mocked(mapApi.listUserEdges).mockRejectedValueOnce(
        new Error("読み直せない"),
      );
    }
    const replay = generate ? "redo" : "undo";
    await act(() => useGlobalHistoryStore.getState()[replay]());
    expect(h.restoreAiBranchSnapshot).toHaveBeenCalledExactlyOnceWith(
      snapshot,
      expect.objectContaining({ origin: replay }),
    );
    expect(renderedNodeIds()).toContain("ai_branch:branch-new");
    expect(renderedNodeIds()).toContain("sticky:sticky-new");
    if (readFails) {
      expect(useGlobalHistoryStore.getState()).toMatchObject({
        canUndo: true,
        canRedo: true,
      });
      expect(canvasEdges()).toEqual([unrelated, saved, incoming, missing]);
      expect(edgesHook.mock.results.at(-1)?.value).toContainEqual(
        expect.objectContaining({ id: "user:incoming" }),
      );
      expect(notice).not.toHaveBeenCalled();
    } else {
      expect(canvasEdges()).toEqual([unrelated, incoming, saved]);
      expect(notice).toHaveBeenCalledExactlyOnceWith(
        "つなぐ先が無くなった線は戻せませんでした（1 本）。",
      );
    }

    await act(() =>
      useGlobalHistoryStore.getState()[generate ? "undo" : "redo"](),
    );
    expect(renderedNodeIds()).not.toContain("ai_branch:branch-new");
    expect(canvasEdges()).toEqual(
      branchOnly ? [unrelated, saved] : [unrelated],
    );
    if (branchOnly) {
      expect(h.deleteAiBranchForHistory).toHaveBeenCalledExactlyOnceWith(
        snapshot,
        expect.objectContaining({ origin: "redo" }),
      );
      expect(h.deleteAiBranch).toHaveBeenCalledOnce();
      expect(renderedNodeIds()).toContain("sticky:sticky-new");
    }
  },
);

it("付箋を元に戻した後で枝を元に戻すと、新しい付箋の配置だけを使う", async () => {
  const nodes = vi.spyOn(mapNodes, "useMapNodes");
  const boardId = "board-a";
  const result = newBranchResult(boardId);
  const [branchPosition, stickyPosition] = result.positions;
  const [orphan] = result.stickies;
  const snapshot = {
    branch: result.branch,
    branchPosition,
    stickies: [{ ...orphan, aiBranchId: result.branch.id }],
    stickyPositions: [stickyPosition],
    edges: [],
    spans: [],
  };
  const recreatedPosition = {
    ...stickyPosition,
    id: "pos-recreated",
    x: 300,
    y: 450,
  };
  const receipt = { maintenanceTransactionId: "tx", undoJournalId: "journal" };
  const canvasStickyPositions = () =>
    nodes.mock.lastCall![0].positions.filter((p) => p.stickyId === orphan.id);
  h.aiBranches.set(boardId, [result.branch]);
  h.stickies.get(boardId)!.push(...snapshot.stickies);
  h.positions.get(boardId)!.push(...result.positions);
  h.getAiBranchSnapshot.mockResolvedValue(snapshot);
  h.deleteAiBranch.mockResolvedValue(receipt);
  h.restoreAiBranchSnapshot.mockResolvedValue(receipt);
  h.getSticky.mockResolvedValue(orphan);
  h.deleteSticky.mockResolvedValue(undefined);
  h.createSticky.mockResolvedValue({
    sticky: orphan,
    position: recreatedPosition,
  });

  const user = await renderOnBoardA();
  await user.hover(screen.getByText(PROMPT));
  fireEvent.click(
    await screen.findByTitle(i18next.t("map.tooltip.deleteAiBranch")),
  );
  await waitFor(() =>
    expect(renderedNodeIds()).not.toContain("ai_branch:branch-new"),
  );

  const stickyNode = document.querySelector('[data-id="sticky:sticky-new"]');
  expect(stickyNode).not.toBeNull();
  fireEvent.contextMenu(stickyNode!);
  await user.click(
    await screen.findByRole("menuitem", { name: i18next.t("common.delete") }),
  );
  await waitFor(() =>
    expect(renderedNodeIds()).not.toContain("sticky:sticky-new"),
  );

  await act(() => useGlobalHistoryStore.getState().undo());
  expect(canvasStickyPositions()).toEqual([recreatedPosition]);
  await act(() => useGlobalHistoryStore.getState().undo());
  expect(renderedNodeIds()).toContain("ai_branch:branch-new");
  expect(canvasStickyPositions()).toEqual([recreatedPosition]);
});

describe("MapCanvas AI Branch — 確認画面の再起動", () => {
  async function openFromNode(
    user: ReturnType<typeof userEvent.setup>,
    id: string,
  ) {
    const node = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    fireEvent.contextMenu(node!);
    await user.click(
      await screen.findByRole("menuitem", {
        name: i18next.t("map.menu.generateAiBranch"),
      }),
    );
    await screen.findByRole("dialog");
  }

  const dialog = () => within(screen.getByRole("dialog"));
  const option = (name: string) => dialog().getByRole("button", { name });

  it("確認中は節点とパレットから再起動しても入力と種を保ち、盤を替えても注記を読み直さない", async ({
    onTestFinished,
  }) => {
    const { nodes } = useTreeStore.getState();
    onTestFinished(() => useTreeStore.setState({ nodes }));
    useTreeStore.setState({
      nodes: [{ id: "s1", nodeType: "scene", title: "場面 A" } as TreeNodeData],
    });
    h.positions.get("board-a")!.push(position("board-a", "scene", "s1"));
    const read = vi.spyOn(treeApi, "listNodes").mockResolvedValue([]);
    const user = await renderOnBoardA();
    await openFromNode(user, "scene:s1");
    await user.type(dialog().getByRole("textbox"), PROMPT);
    await user.click(option("8"));
    await user.click(option("大胆"));

    function expectDraft() {
      expect(dialog().getByRole("textbox")).toHaveValue(PROMPT);
      expect(option("8").style.fontWeight).toBe("600");
      expect(option("大胆").style.fontWeight).toBe("600");
      expect(dialog().getByText("場面 A")).toContainElement(
        dialog().getByTestId("ai-branch-chip-not-sent"),
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(h.runAiBranchGeneration).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    }

    await openFromNode(user, "scene:s1");
    expectDraft();
    await user.click(screen.getByRole("button", { name: /AI Branch/ }));
    expectDraft();
    act(() => useMapStore.getState().setActiveBoardId("board-b"));
    await waitFor(() => expect(renderedNodeIds()).toEqual(["sticky:sb"]));
    await openFromNode(user, "sticky:sb");
    expectDraft();

    await user.click(option(i18next.t("common.cancel")));
    await openFromNode(user, "sticky:sb");
    expect(dialog().getByRole("textbox")).toHaveValue("");
    expect(option("5").style.fontWeight).toBe("600");
    expect(option("標準").style.fontWeight).toBe("600");
    expect(dialog().getByText("B-STICKY")).toBeInTheDocument();
    expect(dialog().queryByText("場面 A")).toBeNull();
  });

  it("確認中の再起動では方針の変更を通知せず、確定後は別の種で開ける", async () => {
    const user = await renderOnBoardA();
    await openDialogAndType(user);
    act(() => setProjectPolicy(BROKEN_POLICY));
    await user.click(screen.getByRole("button", { name: /AI Branch/ }));
    expect(toast.error).not.toHaveBeenCalled();
    act(() => setProjectPolicy(NEW_PROJECT_POLICY));
    h.runAiBranchGeneration.mockResolvedValue([
      { title: "NEW-STICKY", body: "{}" },
    ]);
    h.createAiBranch.mockResolvedValue(newBranchResult("board-a"));
    await user.click(option("生成"));
    expect(h.runAiBranchGeneration).toHaveBeenCalledTimes(1);
    await openFromNode(user, "sticky:sa");
    expect(dialog().getByText("A-STICKY")).toBeInTheDocument();
    expect(dialog().getByRole("textbox")).toHaveValue("");
  });
});

describe("MapCanvas AI Branch — 確認中の board 切替", () => {
  it("生成中に board を切り替えても元 board に保存し、切替後の画面と履歴には反映しない", async () => {
    const generation = deferred<{ title: string; body: string }[]>();
    h.runAiBranchGeneration.mockReturnValue(generation.promise);
    const created = deferred<ReturnType<typeof newBranchResult>>();
    h.createAiBranch.mockReturnValue(created.promise);

    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() =>
      expect(h.runAiBranchGeneration).toHaveBeenCalledTimes(1),
    );

    // 生成の最中に board B へ切り替え、B の読み込みが終わるのを待つ。
    act(() => useMapStore.getState().setActiveBoardId("board-b"));
    await waitFor(() => expect(renderedNodeIds()).toEqual(["sticky:sb"]));

    await act(async () => {
      generation.resolve([{ title: "NEW-STICKY", body: "{}" }]);
    });
    await waitFor(() => expect(h.createAiBranch).toHaveBeenCalledTimes(1));

    // (1) 保存先は、生成を始めた board A（切替後の board B ではない）。
    expect(h.createAiBranch.mock.calls[0][0]).toBe("board-a");
    // (4) 送信は 1 回だけで、authority は board A。
    expect(h.runAiBranchGeneration).toHaveBeenCalledTimes(1);
    expect(h.runAiBranchGeneration.mock.calls[0][0].authority.resourceId).toBe(
      "board-a",
    );

    await act(async () => {
      created.resolve(newBranchResult("board-a"));
    });
    expect(renderedNodeIds()).toEqual(["sticky:sb"]);
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
  });
  it("board B の再読込後も board B に枝を表示しない", async () => {
    h.runAiBranchGeneration.mockResolvedValue([
      { title: "NEW-STICKY", body: "{}" },
    ]);
    const created = deferred<ReturnType<typeof newBranchResult>>();
    h.createAiBranch.mockReturnValue(created.promise);

    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() => expect(h.createAiBranch).toHaveBeenCalledTimes(1));

    act(() => useMapStore.getState().setActiveBoardId("board-b"));
    await waitFor(() => expect(renderedNodeIds()).toEqual(["sticky:sb"]));
    await act(async () => {
      created.resolve(newBranchResult("board-a"));
    });
    expect(renderedNodeIds()).toEqual(["sticky:sb"]);

    // board B の読み直し（boardDataVersion の更新）で、DB の内容（board B のもの）に戻る。
    act(() => useMapStore.getState().bumpBoardDataVersion());
    await waitFor(() => expect(renderedNodeIds()).toEqual(["sticky:sb"]));
  });

  it("board B の読み込みが createAiBranch の完了より後でも画面に反映しない", async () => {
    h.runAiBranchGeneration.mockResolvedValue([
      { title: "NEW-STICKY", body: "{}" },
    ]);
    const created = deferred<ReturnType<typeof newBranchResult>>();
    h.createAiBranch.mockReturnValue(created.promise);
    const gate = deferred<void>();

    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() => expect(h.createAiBranch).toHaveBeenCalledTimes(1));

    h.boardBGate = gate.promise;
    act(() => useMapStore.getState().setActiveBoardId("board-b"));
    await act(async () => {
      created.resolve(newBranchResult("board-a"));
    });
    expect(renderedNodeIds()).toEqual(["sticky:sa"]);
    await act(async () => {
      gate.resolve();
    });
    // 読み込みが終わると board B の内容で置き換わり、枝は消える。
    await waitFor(() => expect(renderedNodeIds()).toEqual(["sticky:sb"]));
    expect(h.createAiBranch.mock.calls[0][0]).toBe("board-a");
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
  });

  it("送信前に board を切り替えたら生成を止める", async () => {
    const beforeSend = deferred<void>();
    h.runAiBranchGeneration.mockImplementation(async (input) => {
      await beforeSend.promise;
      input.assertAuthority();
      return [{ title: "NEW-STICKY", body: "{}" }];
    });
    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() =>
      expect(h.runAiBranchGeneration).toHaveBeenCalledTimes(1),
    );
    act(() => useMapStore.getState().setActiveBoardId("board-b"));
    await waitFor(() => expect(renderedNodeIds()).toEqual(["sticky:sb"]));
    await act(async () => beforeSend.resolve());
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(h.createAiBranch).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        description: expect.stringContaining(
          "board changed before the confirmation completed",
        ),
      }),
    );
  });

  it("同じ board のまま生成した枝と付箋は画面に反映する", async () => {
    h.runAiBranchGeneration.mockResolvedValue([
      { title: "NEW-STICKY", body: "{}" },
    ]);
    h.createAiBranch.mockResolvedValue(newBranchResult("board-a"));
    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() =>
      expect(renderedNodeIds().sort()).toEqual(
        ["ai_branch:branch-new", "sticky:sa", "sticky:sticky-new"].sort(),
      ),
    );
  });

  it("(5) ダイアログを開いたまま board を切り替えてから確認すると、開始時の検査が拒み、送信も保存もしない", async () => {
    const user = await renderOnBoardA();
    await openDialogAndType(user);

    act(() => useMapStore.getState().setActiveBoardId("board-b"));
    await waitFor(() => expect(renderedNodeIds()).toEqual(["sticky:sb"]));
    await user.click(screen.getByRole("button", { name: "生成" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        description: expect.stringContaining(
          "board changed before the confirmation completed",
        ),
      }),
    );
    expect(h.runAiBranchGeneration).not.toHaveBeenCalled();
    expect(h.createAiBranch).not.toHaveBeenCalled();
    expect(renderedNodeIds()).toEqual(["sticky:sb"]);
  });
});

describe("MapCanvas AI Branch — 利用方針が壊れた作品と未読込の停止", () => {
  const cards = [{ title: "NEW-STICKY", body: "{}" }];
  const PLACEHOLDER = "アイデアを展開してください…";

  it.each([
    ["方針が壊れた作品", BROKEN_POLICY, "invalidPolicy"],
    ["未読込の作品", undefined, "projectUnavailable"],
  ])("%s では確認画面を開かない", async (_name, raw, reason) => {
    const user = await renderOnBoardA();
    act(() => setProjectPolicy(raw));
    await user.click(await screen.findByRole("button", { name: /AI Branch/ }));
    expect(screen.queryByPlaceholderText(PLACEHOLDER)).toBeNull();
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t(`aiPolicy.disabledReason.${reason}`),
    );
    expect(h.runAiBranchGeneration).not.toHaveBeenCalled();
  });

  it("確認画面を開いた後で壊れたら生成しない", async () => {
    h.runAiBranchGeneration.mockResolvedValue(cards);
    const user = await renderOnBoardA();
    await openDialogAndType(user);
    act(() => setProjectPolicy(BROKEN_POLICY));
    await user.click(screen.getByRole("button", { name: "生成" }));
    expect(h.runAiBranchGeneration).not.toHaveBeenCalled();
    expect(h.createAiBranch).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("aiPolicy.disabledReason.invalidPolicy"),
    );
  });

  it("生成の待ちの間に壊れたら保存せず、理由だけを出す", async () => {
    const generation = deferred<typeof cards>();
    h.runAiBranchGeneration.mockReturnValue(generation.promise);
    h.createAiBranch.mockResolvedValue(newBranchResult("board-a"));
    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() =>
      expect(h.runAiBranchGeneration).toHaveBeenCalledTimes(1),
    );
    act(() => setProjectPolicy(BROKEN_POLICY));
    await act(async () => {
      generation.resolve(cards);
    });
    expect(h.createAiBranch).not.toHaveBeenCalled();
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [i18next.t("aiPolicy.disabledReason.invalidPolicy")],
    ]);
  });

  it("送信の直前で止まった時は、失敗の文を重ねて出さない", async () => {
    // 理由は送信側の確認が知らせる（ここでは送信側を差し替えているので 0 回）。
    h.runAiBranchGeneration.mockRejectedValue(new AiBranchStoppedError());
    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() =>
      expect(h.runAiBranchGeneration).toHaveBeenCalledTimes(1),
    );
    expect(h.createAiBranch).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["新しく作る作品の既定", NEW_PROJECT_POLICY],
    ["チャットと分析のみの作品", ASSIST_OFF_POLICY],
    ["方針が未設定の作品", null],
  ])("%s は今どおり保存まで進む", async (_name, raw) => {
    setProjectPolicy(raw);
    h.runAiBranchGeneration.mockResolvedValue(cards);
    h.createAiBranch.mockResolvedValue(newBranchResult("board-a"));
    const user = await renderOnBoardA();
    await openDialogAndType(user);
    await user.click(screen.getByRole("button", { name: "生成" }));
    await waitFor(() => expect(h.createAiBranch).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalled();
  });
});
