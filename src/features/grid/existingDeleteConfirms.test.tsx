// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  renderHook,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const listEventsMock = vi.fn();
vi.mock("@/features/chronicle/api", () => ({
  listEvents: (...args: unknown[]) => listEventsMock(...args),
}));

import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";
import { DeleteConfirmDialog } from "@/features/tree/DeleteConfirmDialog";
import { useTreeStore } from "@/features/tree/treeStore";
import { countBeforeConfirm } from "@/features/tree/deleteRevealText";
import { isBlockingConfirmOpen } from "@/lib/blockingConfirm";
import { ChapterColumnDeleteDialog } from "./ChapterColumnDeleteDialog";
import { useChapterColumnMenu } from "./useChapterColumnMenu";

const originalDeleteNodes = useTreeStore.getState().deleteNodes;
let deleteNodesSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  listEventsMock.mockReset();
  deleteNodesSpy = vi.fn(async () => true);
  useTreeStore.setState({
    projectId: "proj-existing",
    nodes: [
      { id: "folder-1", parentId: null, nodeType: "folder", title: "第一章" },
      { id: "scene-1", parentId: "folder-1", nodeType: "scene", title: "場面" },
    ] as never,
    deleteNodes: deleteNodesSpy as never,
  });
});

afterEach(() => {
  useTreeStore.setState({ deleteNodes: originalDeleteNodes });
});

describe("existing sidebar confirm (DeleteConfirmDialog)", () => {
  it("shows the count line and confirms through the token with the project", async () => {
    const onConfirm = vi.fn();
    render(
      <DeleteConfirmDialog
        ids={["scene-1"]}
        childMap={{}}
        nodeMap={{}}
        reveal={{ kind: "count", count: 3 }}
        projectId="proj-existing"
        onCancel={vi.fn()}
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByText(/3 件あります/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await waitFor(() => expect(deleteNodesSpy).toHaveBeenCalledTimes(1));
    expect(deleteNodesSpy).toHaveBeenCalledWith(["scene-1"], {
      confirmed: CONFIRMED_IN_EXISTING_DIALOG,
      projectId: "proj-existing",
    });
    expect(onConfirm).toHaveBeenCalled();
  });
});

describe("existing chapter column confirm (useChapterColumnMenu + ChapterColumnDeleteDialog)", () => {
  it("counts before opening, shows the count line, and confirms through the token", async () => {
    listEventsMock.mockResolvedValue([
      { id: "e1", authorRevealSceneId: "scene-1", revealSceneId: null },
    ]);
    const { result } = renderHook(() => useChapterColumnMenu("folder-1"));

    act(() => {
      result.current.requestDelete();
    });
    await waitFor(() => expect(result.current.deleteOpen).toBe(true));
    expect(result.current.reveal).toEqual({ kind: "count", count: 1 });

    render(
      <ChapterColumnDeleteDialog
        open={result.current.deleteOpen}
        onOpenChange={result.current.setDeleteOpen}
        folderTitle="第一章"
        busy={false}
        reveal={result.current.reveal}
        onConfirm={() => void result.current.commitDelete()}
      />,
    );
    expect(screen.getByText(/1 件あります/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "削除" }));
    await waitFor(() => expect(deleteNodesSpy).toHaveBeenCalledTimes(1));
    expect(deleteNodesSpy).toHaveBeenCalledWith(["folder-1"], {
      confirmed: CONFIRMED_IN_EXISTING_DIALOG,
      projectId: "proj-existing",
    });
  });
});

describe("existing confirms carry the blocking mark and handle stale counts", () => {
  it("marks the sidebar and chapter confirms as blocking while open", () => {
    render(
      <DeleteConfirmDialog
        ids={["scene-1"]}
        childMap={{}}
        nodeMap={{}}
        reveal={null}
        projectId="proj-existing"
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );
    expect(isBlockingConfirmOpen()).toBe(true);
  });

  it("marks the chapter column confirm as blocking while open", () => {
    render(
      <ChapterColumnDeleteDialog
        open
        onOpenChange={vi.fn()}
        folderTitle="第一章"
        busy={false}
        reveal={null}
        onConfirm={vi.fn()}
      />,
    );
    expect(
      document.querySelector("[data-blocking-confirm='data-delete']"),
    ).not.toBeNull();
  });

  it("counts once while a count is in progress (a second request is ignored)", async () => {
    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { result } = renderHook(() => useChapterColumnMenu("folder-1"));
    act(() => {
      result.current.requestDelete();
      result.current.requestDelete();
    });
    // 件数は遅延の読込の後に数える。二度目の要求は数えを増やさない。
    await waitFor(() => expect(listEventsMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      finish([]);
    });
    await waitFor(() => expect(result.current.deleteOpen).toBe(true));
  });

  it("opens no dialog when the chapter menu unmounts during the count", async () => {
    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { result, unmount } = renderHook(() =>
      useChapterColumnMenu("folder-1"),
    );
    act(() => {
      result.current.requestDelete();
    });
    unmount();
    await act(async () => {
      finish([
        { id: "e1", authorRevealSceneId: "scene-1", revealSceneId: null },
      ]);
    });
    expect(result.current.deleteOpen).toBe(false);
  });

  it("countBeforeConfirm gives null when the project changes while counting", async () => {
    let finish: (value: unknown[]) => void = () => {};
    listEventsMock.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const pending = countBeforeConfirm(["scene-1"]);
    useTreeStore.setState({ projectId: "proj-other" });
    finish([]);
    await expect(pending).resolves.toBeNull();
  });
});
