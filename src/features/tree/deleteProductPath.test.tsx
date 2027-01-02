// @vitest-environment happy-dom
/**
 * 製品の経路を通す試験。installDeleteConfirmGate で登録した本物のゲート（遅延の確認）から、
 * treeStore の削除まで。件数の表示 → 確認は 1 回 → 削除、を見る。
 * 削除の本体の細部は treeStore.deleteNode.test.ts で扱う（ここは経路の結びつきだけ）。
 */
import { fireEvent, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as api from "./api";
import { useTreeStore } from "./treeStore";
import { installDeleteConfirmGate } from "./installDeleteConfirmGate";
import { _resetQuiescenceLeasesForTests } from "@/application/lifecycle/quiescenceLease";
import { __resetChatNavigationGuardForTests } from "@/lib/chatNavigationGuard";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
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
    sessionId: "product-path-session",
    eventUid: `${origin}-event`,
    origin,
    originalTransactionId: "product-path-transaction",
    undoJournalId: "product-path-journal",
  })),
  loadSceneContent: vi.fn().mockResolvedValue(""),
  loadTreeNodeRestoreSnapshot: vi.fn().mockResolvedValue(null),
  checkTreeNodeRestoreRows: vi.fn().mockResolvedValue(undefined),
  // 削除の取引が読んだ行の控え。行が無い時は空の Map（製品の既定と同じ）。
  takeDeletedRowSnapshots: vi.fn(() => new Map()),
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
  // 確認の描画（動きの設定）が hook として読む。既定の値だけを返す。
  useSettingsStore: Object.assign(
    (selector: (s: { getBoolean: () => boolean }) => boolean) =>
      selector({ getBoolean: () => false }),
    { getState: () => ({ getBoolean: () => false }) },
  ),
}));

vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: () => ({
      closeTab: vi.fn(),
      closeSecondaryTab: vi.fn(),
    }),
  },
}));

vi.mock("@/features/tree/codexQuickPinApi", () => ({
  listPinnedCodexIds: vi.fn().mockResolvedValue([]),
  addPinnedCodex: vi.fn(),
  removePinnedCodex: vi.fn(),
}));

vi.mock("@/features/codex/phaseStore", () => ({
  usePhaseStore: {
    getState: () => ({ recomputeSceneOrder: vi.fn() }),
  },
}));

const SCENE = {
  id: "scene-product",
  projectId: "proj-product",
  parentId: null,
  nodeType: "scene" as const,
  title: "S",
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

// 確認の画面は最初に使う時に読み込む。その時間を、画面を待つ時間に入れない。
beforeAll(async () => {
  await Promise.all([
    import("./deleteRevealGate"),
    import("./deleteRevealCount"),
  ]);
}, 60_000);

beforeEach(() => {
  listEventsMock.mockReset();
  vi.mocked(api.deleteNode).mockReset().mockResolvedValue({
    changeEventUid: "product-path-event",
    maintenanceTransactionId: "product-path-transaction",
    undoJournalId: "product-path-journal",
  });
  __resetChatNavigationGuardForTests();
  _resetQuiescenceLeasesForTests();
  useTreeStore.setState({
    nodes: [SCENE] as never,
    projectId: "proj-product",
    selectedIds: [],
    activeSceneId: "",
    expandedIds: [],
  });
  installDeleteConfirmGate();
});

afterEach(() => {
  __resetChatNavigationGuardForTests();
  _resetQuiescenceLeasesForTests();
});

describe("product delete path (gate, dialog, store)", () => {
  it("shows the count, asks once, and deletes after the confirm", async () => {
    listEventsMock.mockResolvedValue([
      { id: "e1", authorRevealSceneId: SCENE.id, revealSceneId: null },
    ]);
    const deletion = useTreeStore.getState().deleteNode(SCENE.id);

    // 混んだ機械では描画と役割の検索も遅いので、既定の上限より長く待つ。
    expect(
      await screen.findByRole("dialog", {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/1 件あります/)).toBeInTheDocument();
    expect(document.querySelectorAll("[role='dialog']")).toHaveLength(1);
    expect(api.deleteNode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await expect(deletion).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.deleteNode).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.deleteNode).mock.calls[0]?.[0]).toBe(SCENE.id);
  }, 60_000);

  it("deletes without a dialog when no event uses the scene", async () => {
    listEventsMock.mockResolvedValue([]);
    await expect(useTreeStore.getState().deleteNode(SCENE.id)).resolves.toBe(
      true,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.deleteNode).toHaveBeenCalledTimes(1);
  });
});
