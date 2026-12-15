// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useChronicleStore } from "./chronicleStore";
import { useChronicleEventTitles } from "./useChronicleEventTitles";

const listEventsMock = vi.hoisted(() => vi.fn().mockResolvedValue([]));

vi.mock("./api", () => ({ listEvents: listEventsMock }));

type Row = { readonly id: string; readonly title: string };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  listEventsMock.mockReset().mockResolvedValue([]);
  publishCurrentProjectId("project-a");
  setCurrentWorkspaceIdentity({ path: "/workspace-a", openRevision: 1 });
  useChronicleStore.setState({ revisionCounter: 0 });
});

afterEach(() => {
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

describe("useChronicleEventTitles", () => {
  it("reads nothing without a project or without numbers", () => {
    const noNumbers = renderHook(() =>
      useChronicleEventTitles("project-a", []),
    );
    const noProject = renderHook(() => useChronicleEventTitles(null, ["e1"]));
    expect(noNumbers.result.current).toBeNull();
    expect(noProject.result.current).toBeNull();
    expect(listEventsMock).not.toHaveBeenCalled();
  });

  it("maps the numbers the timeline has, in the given order, and leaves out the rest", async () => {
    listEventsMock.mockResolvedValue([
      { id: "e2", title: "撤退命令" },
      { id: "e1", title: "教会砲撃" },
    ] satisfies Row[]);
    const { result } = renderHook(() =>
      useChronicleEventTitles("project-a", ["e1", "gone", "e2"]),
    );
    await waitFor(() => expect(result.current).not.toBeNull());
    expect([...(result.current ?? new Map()).entries()]).toEqual([
      ["e1", "教会砲撃"],
      ["e2", "撤退命令"],
    ]);
    expect(listEventsMock).toHaveBeenCalledExactlyOnceWith("project-a");
  });

  it("keeps the newer read when an older read returns later", async () => {
    const first = deferred<Row[]>();
    const second = deferred<Row[]>();
    listEventsMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(
      ({ ids }) => useChronicleEventTitles("project-a", ids),
      { initialProps: { ids: ["e1"] } },
    );
    // A newer read starts when the candidate sequence changes.
    rerender({ ids: ["e1", "e2"] });
    await act(async () => {
      second.resolve([
        { id: "e1", title: "新しい題" },
        { id: "e2", title: "別の題" },
      ]);
    });
    await waitFor(() => expect(result.current?.get("e1")).toBe("新しい題"));
    await act(async () => {
      first.resolve([{ id: "e1", title: "古い題" }]);
    });
    expect(result.current?.get("e1")).toBe("新しい題");
    expect(listEventsMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "workspace",
      () =>
        setCurrentWorkspaceIdentity({ path: "/workspace-b", openRevision: 2 }),
    ],
    ["project", () => publishCurrentProjectId("project-b")],
  ])(
    "drops a read that returns after the %s changed while the inputs stayed the same",
    async (_kind, change) => {
      const pending = deferred<Row[]>();
      listEventsMock.mockReturnValueOnce(pending.promise);
      const { result } = renderHook(() =>
        useChronicleEventTitles("project-a", ["e1"]),
      );
      change();
      await act(async () => {
        pending.resolve([{ id: "e1", title: "前の作品の題" }]);
      });
      expect(result.current).toBeNull();
    },
  );

  it("reads again with the same numbers when the timeline revision changes", async () => {
    listEventsMock
      .mockResolvedValueOnce([{ id: "e1", title: "題" }])
      .mockResolvedValueOnce([{ id: "e1", title: "題（改）" }]);
    const { result } = renderHook(() =>
      useChronicleEventTitles("project-a", ["e1"]),
    );
    await waitFor(() => expect(result.current?.get("e1")).toBe("題"));
    act(() => {
      useChronicleStore.getState().bumpRevision();
    });
    await waitFor(() => expect(result.current?.get("e1")).toBe("題（改）"));
    expect(listEventsMock).toHaveBeenCalledTimes(2);
  });

  it("shows nothing from the old revision while the read for the new one is pending", async () => {
    const second = deferred<Row[]>();
    listEventsMock
      .mockResolvedValueOnce([{ id: "e1", title: "題" }])
      .mockReturnValueOnce(second.promise);
    const { result } = renderHook(() =>
      useChronicleEventTitles("project-a", ["e1"]),
    );
    await waitFor(() => expect(result.current?.get("e1")).toBe("題"));
    act(() => {
      useChronicleStore.getState().bumpRevision();
    });
    expect(result.current).toBeNull();
    await act(async () => {
      second.resolve([{ id: "e1", title: "題（改）" }]);
    });
    expect(result.current?.get("e1")).toBe("題（改）");
  });

  it("reads again only when the numbers change in sequence", async () => {
    listEventsMock.mockResolvedValue([
      { id: "e1", title: "a" },
      { id: "e2", title: "b" },
    ] satisfies Row[]);
    const { result, rerender } = renderHook(
      ({ ids }) => useChronicleEventTitles("project-a", ids),
      { initialProps: { ids: ["e1"] } },
    );
    await waitFor(() => expect(result.current).not.toBeNull());
    rerender({ ids: ["e1"] });
    expect(listEventsMock).toHaveBeenCalledTimes(1);
    rerender({ ids: ["e2", "e1"] });
    await waitFor(() => expect(listEventsMock).toHaveBeenCalledTimes(2));
  });

  it("gives nothing when the read fails", async () => {
    const pending = deferred<Row[]>();
    listEventsMock.mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() =>
      useChronicleEventTitles("project-a", ["e1"]),
    );
    await act(async () => {
      pending.reject(new Error("IPC"));
    });
    expect(result.current).toBeNull();
  });
});
