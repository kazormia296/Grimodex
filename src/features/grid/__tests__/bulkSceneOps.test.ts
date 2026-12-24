import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: vi.fn(),
  },
}));

import { useTreeStore } from "@/features/tree/treeStore";
import { moveScenesToChapter, deleteScenes } from "../bulkSceneOps";

const mockGetState = vi.mocked(useTreeStore.getState);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("moveScenesToChapter", () => {
  it("Grid 表示順を保ったまま各シーンを章末尾に移動する", async () => {
    const moveNode = vi.fn().mockResolvedValue(undefined);
    mockGetState.mockReturnValue({
      moveNode,
    } as unknown as ReturnType<typeof useTreeStore.getState>);

    await moveScenesToChapter(["s1", "s2", "s3"], "ch-target");

    expect(moveNode).toHaveBeenCalledExactlyOnceWith(
      ["s1", "s2", "s3"],
      "ch-target",
      undefined,
    );
  });

  it("空配列を渡した場合は何もしない", async () => {
    const moveNode = vi.fn().mockResolvedValue(undefined);
    mockGetState.mockReturnValue({
      moveNode,
    } as unknown as ReturnType<typeof useTreeStore.getState>);

    await moveScenesToChapter([], "ch-target");

    expect(moveNode).not.toHaveBeenCalled();
  });

  it("選択全体を同期的に渡し、完了まで待つ", async () => {
    const releasers: Array<() => void> = [];
    const moveNode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releasers.push(() => resolve());
        }),
    );
    mockGetState.mockReturnValue({
      moveNode,
    } as unknown as ReturnType<typeof useTreeStore.getState>);

    // 返り値の promise を await せず捕捉する。
    const pending = moveScenesToChapter(["s1", "s2", "s3"], "ch-target");

    expect(moveNode).toHaveBeenCalledExactlyOnceWith(
      ["s1", "s2", "s3"],
      "ch-target",
      undefined,
    );
    const done = vi.fn();
    void pending.then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();

    // deferred resolver を全て release してから返り値を await する
    // (unhandled rejection / 宙ぶらりんの pending promise を避ける)。
    releasers.forEach((release) => release());
    await pending;
  });
});

describe("deleteScenes", () => {
  it("各シーンを順番に削除する", async () => {
    const deleteNodes = vi.fn().mockResolvedValue(undefined);
    mockGetState.mockReturnValue({
      deleteNodes,
    } as unknown as ReturnType<typeof useTreeStore.getState>);

    await deleteScenes(["s1", "s2"]);

    expect(deleteNodes).toHaveBeenCalledTimes(1);
    expect(deleteNodes).toHaveBeenCalledWith(["s1", "s2"]);
  });

  it("空配列を渡した場合は何もしない", async () => {
    const deleteNodes = vi.fn().mockResolvedValue(undefined);
    mockGetState.mockReturnValue({
      deleteNodes,
    } as unknown as ReturnType<typeof useTreeStore.getState>);

    await deleteScenes([]);

    expect(deleteNodes).not.toHaveBeenCalled();
  });
});
