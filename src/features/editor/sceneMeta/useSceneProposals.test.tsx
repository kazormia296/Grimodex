// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  narrativeExtractionListSceneProposals,
  type SceneProposalItem,
  type SceneProposalPage,
} from "@/application/narrative-extraction/nativeApi";
import {
  collectSceneProposals,
  useSceneProposals,
  type UseSceneProposalsArgs,
} from "./useSceneProposals";

vi.mock("@/application/narrative-extraction/nativeApi", () => ({
  narrativeExtractionListSceneProposals: vi.fn(),
}));

const list = vi.mocked(narrativeExtractionListSceneProposals);
const query = { projectId: "project-1", sceneId: "scene-1" };
const open = { ...query, enabled: true };

function proposal(
  proposalId: string,
  sceneId = query.sceneId,
): SceneProposalItem {
  return {
    proposalId,
    runId: "run-1",
    revisionId: `revision-${proposalId}`,
    title: "門が開いた",
    evidence: [{ sceneId, quote: "門が開いた。" }],
    evidenceTruncated: false,
    otherSceneIds: [],
    reviewState: "approved",
    rejectedBy: null,
    removedVia: null,
    rejectedAt: null,
    reapproval: { available: false, reason: "already-approved" },
    sourceState: "fresh",
    chronicleState: "not-applied",
    existingEvents: [],
    probableDuplicate: "none",
    relatedUse: { likely: true, reasons: [] },
  };
}

function page(
  items: readonly SceneProposalItem[],
  nextCursor: string | null = null,
): SceneProposalPage {
  return { items, nextCursor, limit: 20 };
}

function deferredPage() {
  let resolve!: (value: SceneProposalPage) => void;
  const promise = new Promise<SceneProposalPage>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function mount(
  initialProps: UseSceneProposalsArgs = open,
  reactStrictMode = false,
) {
  return renderHook(useSceneProposals, { initialProps, reactStrictMode });
}

beforeEach(() => {
  list.mockReset();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("collectSceneProposals", () => {
  it("reads all pages for the given scene and keeps the first revision of each proposal", async () => {
    const first = proposal("p1");
    const second = proposal("p2");
    list.mockResolvedValueOnce(page([first], "next"));
    list.mockResolvedValueOnce(
      page([{ ...first, revisionId: "repeat" }, second]),
    );
    await expect(collectSceneProposals(query, () => false)).resolves.toEqual([
      first,
      second,
    ]);
    expect(list.mock.calls).toEqual([[query], [{ ...query, cursor: "next" }]]);
  });

  it("stops before requesting another page when stopped during a read", async () => {
    const pending = deferredPage();
    list.mockReturnValueOnce(pending.promise);
    let stop = false;
    const scan = collectSceneProposals(query, () => stop);
    stop = true;
    pending.resolve(page([proposal("p1")], "next"));
    await expect(scan).resolves.toBeNull();
    expect(list).toHaveBeenCalledExactlyOnceWith(query);
  });
});

describe("useSceneProposals", () => {
  it("waits until opening, then retains the result while closed and on reopening", async () => {
    const items = [proposal("p1")];
    list.mockResolvedValue(page(items, "next"));
    const closed = { ...open, enabled: false };
    const { result, rerender } = mount(closed, true);

    expect(result.current.status).toBe("idle");
    await act(async () => {
      await result.current.reload();
      await result.current.loadMore();
    });
    expect(list).not.toHaveBeenCalled();

    rerender(open);
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(list).toHaveBeenCalledExactlyOnceWith(query);

    rerender(closed);
    expect(result.current).toMatchObject({
      status: "idle",
      items,
      hasMore: true,
    });
    await act(async () => {
      await result.current.reload();
      await result.current.loadMore();
    });
    rerender(open);
    expect(result.current).toMatchObject({
      status: "ready",
      items,
      hasMore: true,
    });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("refreshes the first page while closed after the initial read", async () => {
    const initialItems = [proposal("initial")];
    const refreshedItems = [...initialItems, proposal("new")];
    const refreshed = deferredPage();
    list
      .mockResolvedValueOnce(page(initialItems))
      .mockReturnValueOnce(refreshed.promise);
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.status).toBe("ready"));

    const closed = { ...open, enabled: false };
    rerender(closed);
    expect(list).toHaveBeenCalledTimes(1);
    rerender({ ...closed, refreshKey: 1 });
    await waitFor(() => expect(list.mock.calls).toEqual([[query], [query]]));
    expect(result.current).toMatchObject({
      status: "idle",
      items: initialItems,
    });

    await act(async () => refreshed.resolve(page(refreshedItems)));
    expect(result.current).toMatchObject({
      status: "idle",
      items: refreshedItems,
    });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it("ignores refreshKey changes while closed before the initial read", async () => {
    const closed = { ...open, enabled: false };
    const { result, rerender } = mount(closed);

    await act(async () => rerender({ ...closed, refreshKey: 1 }));
    expect(result.current).toMatchObject({ status: "idle", items: [] });
    expect(list).not.toHaveBeenCalled();
  });

  it.each(["projectId", "sceneId"] as const)(
    "stays idle with a null %s",
    async (id) => {
      const { result } = mount({ ...open, [id]: null });
      await act(async () => {
        await result.current.reload();
        await result.current.loadMore();
      });
      expect(result.current).toMatchObject({
        status: "idle",
        items: [],
        hasMore: false,
      });
      expect(list).not.toHaveBeenCalled();
    },
  );

  it("reads only once when mounted open in StrictMode", async () => {
    list.mockResolvedValue(page([]));
    const { result } = mount(open, true);
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(list).toHaveBeenCalledExactlyOnceWith(query);
  });

  it("coalesces concurrent loadMore calls and appends unique proposals in page order", async () => {
    const first = proposal("p1");
    const second = proposal("p2");
    const third = proposal("p3");
    const pending = deferredPage();
    list.mockResolvedValueOnce(page([first, first, second], "next"));
    list.mockReturnValueOnce(pending.promise);
    const { result } = mount();
    await waitFor(() =>
      expect(result.current).toMatchObject({
        items: [first, second],
        hasMore: true,
      }),
    );

    act(() => {
      void result.current.loadMore();
      void result.current.loadMore();
    });
    expect(result.current.loadingMore).toBe(true);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(list).toHaveBeenLastCalledWith({ ...query, cursor: "next" });

    await act(async () =>
      pending.resolve(
        page([{ ...second, revisionId: "duplicate" }, third, third]),
      ),
    );
    expect(result.current).toMatchObject({
      items: [first, second, third],
      hasMore: false,
      loadingMore: false,
    });
    await act(() => result.current.loadMore());
    expect(list).toHaveBeenCalledTimes(2);
  });

  it.each(["projectId", "sceneId"] as const)(
    "discards the previous %s's result and late response",
    async (id) => {
      const previous = deferredPage();
      const current = deferredPage();
      const next = { ...open, [id]: `${id}-2` };
      const items = [proposal("current", next.sceneId)];
      list.mockResolvedValueOnce(page([proposal("previous")], "next"));
      list
        .mockReturnValueOnce(previous.promise)
        .mockReturnValueOnce(current.promise);
      const { result, rerender } = mount();
      await waitFor(() => expect(result.current.status).toBe("ready"));
      act(() => void result.current.reload());
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));

      rerender(next);
      expect(result.current).toMatchObject({
        status: "loading",
        items: [],
        hasMore: false,
        error: null,
      });
      await act(async () => current.resolve(page(items)));
      expect(list).toHaveBeenLastCalledWith({
        projectId: next.projectId,
        sceneId: next.sceneId,
      });
      expect(result.current).toMatchObject({ status: "ready", items });

      await act(async () =>
        previous.resolve(page([proposal("late")], "stale")),
      );
      expect(result.current).toMatchObject({
        status: "ready",
        items,
        hasMore: false,
      });
      expect(list).toHaveBeenCalledTimes(3);
    },
  );

  it("coalesces signals during the initial read and keeps the result during refresh", async () => {
    const initial = deferredPage();
    const refreshed = deferredPage();
    const items = [proposal("initial")];
    list
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refreshed.promise);
    const closed = { ...open, enabled: false };
    const { result, rerender } = mount(closed);

    rerender({ ...closed, refreshKey: 1 });
    expect(list).not.toHaveBeenCalled();
    rerender({ ...open, refreshKey: 1 });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(result.current.status).toBe("loading");
    rerender({ ...open, refreshKey: 2 });
    rerender({ ...open, refreshKey: 3 });
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => initial.resolve(page(items, "next")));
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith(query);
    expect(result.current).toMatchObject({
      status: "ready",
      items,
      hasMore: true,
      loadingMore: false,
    });
    const newItems = [proposal("refreshed")];
    await act(async () => refreshed.resolve(page(newItems)));
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({
      status: "ready",
      items: newItems,
      hasMore: false,
    });
  });

  it("reports the initial failure and keeps loaded items on refresh failure until a success", async () => {
    const initialError = new Error("initial read failed");
    const refreshError = new Error("refresh failed");
    const items = [proposal("loaded")];
    const newItems = [proposal("updated")];
    list
      .mockRejectedValueOnce(initialError)
      .mockResolvedValueOnce(page(items, "next"))
      .mockRejectedValueOnce(refreshError)
      .mockResolvedValueOnce(page(newItems));
    const { result, rerender } = mount();
    await waitFor(() =>
      expect(result.current).toMatchObject({
        status: "error",
        items: [],
        error: initialError,
      }),
    );
    rerender({ ...open, refreshKey: 1 });
    await waitFor(() =>
      expect(result.current).toMatchObject({
        status: "ready",
        items,
        error: null,
      }),
    );
    rerender({ ...open, refreshKey: 2 });
    await waitFor(() =>
      expect(result.current).toMatchObject({
        status: "ready",
        items,
        hasMore: true,
        error: refreshError,
      }),
    );

    await act(() => result.current.reload());
    expect(result.current).toMatchObject({
      status: "ready",
      items: newItems,
      error: null,
    });
  });

  it("retains the page and cursor when loadMore fails, and clears the error on retry", async () => {
    const first = proposal("p1");
    const second = proposal("p2");
    const error = new Error("next page failed");
    list
      .mockResolvedValueOnce(page([first], "next"))
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(page([second]));
    const { result } = mount();
    await waitFor(() => expect(result.current.status).toBe("ready"));

    await act(() => result.current.loadMore());
    expect(result.current).toMatchObject({
      status: "ready",
      items: [first],
      hasMore: true,
      loadingMore: false,
      error,
    });
    await act(() => result.current.loadMore());
    expect(list).toHaveBeenLastCalledWith({ ...query, cursor: "next" });
    expect(result.current).toMatchObject({
      status: "ready",
      items: [first, second],
      hasMore: false,
      error: null,
    });
  });

  it("queues one refresh behind loadMore and follows the new cursors for all visible pages", async () => {
    const next = deferredPage();
    const refreshed = deferredPage();
    list
      .mockResolvedValueOnce(page([proposal("p1")], "second"))
      .mockReturnValueOnce(next.promise)
      .mockReturnValueOnce(refreshed.promise)
      .mockResolvedValueOnce(page([proposal("new-p2")]));
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.status).toBe("ready"));

    act(() => void result.current.loadMore());
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    act(() => void result.current.reload());
    rerender({ ...open, refreshKey: 1 });
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve(page([proposal("p2")], "third")));
    expect(list).toHaveBeenCalledTimes(3);
    expect(list).toHaveBeenLastCalledWith(query);
    expect(result.current.items.map((item) => item.proposalId)).toEqual([
      "p1",
      "p2",
    ]);

    await act(async () =>
      refreshed.resolve(page([proposal("new-p1")], "new-second")),
    );
    expect(list).toHaveBeenCalledTimes(4);
    expect(list).toHaveBeenLastCalledWith({ ...query, cursor: "new-second" });
    expect(result.current).toMatchObject({
      status: "ready",
      items: [proposal("new-p1"), proposal("new-p2")],
      hasMore: false,
      loadingMore: false,
    });
  });

  it("discards a response after unmount without rendering again or warning", async () => {
    const pending = deferredPage();
    list.mockReturnValueOnce(pending.promise);
    const render = vi.fn(useSceneProposals);
    const { result, unmount } = renderHook(render, { initialProps: open });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const previous = result.current;
    const renderCount = render.mock.calls.length;
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");

    unmount();
    await act(async () => {
      pending.resolve(page([proposal("late")]));
      await previous.reload();
    });
    expect(render).toHaveBeenCalledTimes(renderCount);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
  });
});
