// @vitest-environment happy-dom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

import { installDeleteConfirmGate } from "./installDeleteConfirmGate";
import { requestDeleteConfirm } from "./deleteConfirmGate";
import { useTreeStore } from "./treeStore";

// 確認の本体は遅延の読込み。混んだ機械では 1 回目が確認を待つ上限を超えるので、
// 先に読んでおく。
beforeAll(async () => {
  await import("./deleteRevealGate");
}, 60_000);

beforeEach(() => {
  listEventsMock.mockReset();
  useTreeStore.setState({
    projectId: "proj-install",
    nodes: [{ id: "scene-x", parentId: null, nodeType: "scene" }] as never,
  });
});

describe("installDeleteConfirmGate (product registration path)", () => {
  it("shows the count once, and the confirm resolves the request", async () => {
    installDeleteConfirmGate();
    listEventsMock.mockResolvedValue([
      { id: "e1", authorRevealSceneId: "scene-x", revealSceneId: null },
      { id: "e2", authorRevealSceneId: null, revealSceneId: "scene-x" },
    ]);

    const answer = requestDeleteConfirm({
      ids: ["scene-x"],
      projectId: "proj-install",
    });
    // 混んだ機械では描画と役割の検索も遅いので、既定の上限より長く待つ。
    expect(
      await screen.findByRole("dialog", {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/2 件あります/)).toBeInTheDocument();
    // 同じ対象の二度目の要求は、新しい確認を開かず、開いている確認の結果を待つ。
    const second = requestDeleteConfirm({
      ids: ["scene-x"],
      projectId: "proj-install",
    });
    expect(document.querySelectorAll("[role='dialog']")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await expect(answer).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }, 60_000);

  it("continues without a dialog when no events use the scene", async () => {
    installDeleteConfirmGate();
    listEventsMock.mockResolvedValue([]);
    await expect(
      requestDeleteConfirm({ ids: ["scene-x"], projectId: "proj-install" }),
    ).resolves.toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
