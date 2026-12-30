// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorOrderRow } from "@/lib/chronicleAuthorOrders";
import type { AuthorOrderInputs } from "./chronicleAuthorOrderModel";
import { awaitPendingEditorWrites } from "@/lib/editorQuiescence";
import { tryAcquireChronicleAction } from "./chronicleActionLock";
import { useChronicleAuthorOrders } from "./useChronicleAuthorOrders";
import type { ChronicleTemporalView } from "./useChronicleTemporalInputs";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  cancel: vi.fn(),
  external: new Set<(events: unknown[]) => void>(),
}));
vi.mock("@/lib/chronicleAuthorOrders", () => ({
  listAuthorOrders: mocks.list,
  createAuthorOrder: mocks.create,
  cancelAuthorOrder: mocks.cancel,
}));
vi.mock("@/features/concurrency/externalWriteListReloads", () => ({
  subscribeExternalWrites: (listener: (events: unknown[]) => void) => {
    mocks.external.add(listener);
    return () => mocks.external.delete(listener);
  },
}));

const scope = { workspacePath: "/w", openRevision: 1, projectId: "p" };
const inputs = {
  projectId: "p",
  calendar: null,
  scenes: [],
  events: ["a", "b"].map((eventId) => ({
    eventId,
    ordinal: eventId,
    startTime: null,
    startMinute: null,
    startGranularity: "none",
    endTime: null,
    endMinute: null,
    endGranularity: "none",
    precision: "unknown",
    linkedSceneIds: [],
    version: 1,
    createdAt: "",
    updatedAt: "",
  })),
} satisfies AuthorOrderInputs;
const a = { kind: "event", eventId: "a" } as const;
const b = { kind: "event", eventId: "b" } as const;
const row: AuthorOrderRow = {
  orderId: "o",
  before: a,
  after: b,
  rowVersion: 0,
  seen: { before: 1, after: 1 },
};

function temporal(latest: AuthorOrderInputs = inputs): ChronicleTemporalView {
  return {
    inputs,
    relations: [],
    error: null,
    readLatest: vi.fn(async () => latest),
    reload: vi.fn(),
  };
}

function setup(view = temporal(), enabled = true) {
  const failed = vi.fn();
  const hook = renderHook(
    (props: { projectId: string }) =>
      useChronicleAuthorOrders(
        { ...scope, projectId: props.projectId },
        enabled,
        view,
        failed,
      ),
    { initialProps: { projectId: "p" } },
  );
  return { ...hook, failed, view };
}

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue([row]);
  mocks.create.mockReset().mockResolvedValue(undefined);
  mocks.cancel.mockReset().mockResolvedValue(undefined);
  mocks.external.clear();
});

describe("useChronicleAuthorOrders", () => {
  it("閉じている間は何も読まない", () => {
    const { result } = setup(temporal(), false);
    expect(result.current.orders).toBeNull();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.external.size).toBe(0);
  });

  it("作品を切り替えたら、前の作品の一覧を返さない", async () => {
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    let resolve!: (rows: AuthorOrderRow[]) => void;
    mocks.list.mockReturnValueOnce(
      new Promise<AuthorOrderRow[]>((done) => (resolve = done)),
    );
    rerender({ projectId: "q" });
    expect(result.current.orders).toBeNull();
    await act(async () => resolve([]));
    expect(result.current.orders).toEqual([]);
  });

  it("読み込みの失敗を示し、再試行で読み直す", async () => {
    mocks.list.mockRejectedValueOnce(new Error("broken"));
    const { result } = setup();
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    expect(result.current.loadFailed).toBe(false);
  });

  it("別の窓の前後の書き込みだけで読み直す", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    act(() =>
      mocks.external.forEach((listener) =>
        listener([{ projectId: "p", entityType: "event" }]),
      ),
    );
    expect(mocks.list).toHaveBeenCalledTimes(1);
    act(() =>
      mocks.external.forEach((listener) =>
        listener([{ projectId: "p", entityType: "author-order" }]),
      ),
    );
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
  });

  it("登録は直前に読んだ版を送り、終わったら一覧を読み直す", async () => {
    const latest = {
      ...inputs,
      events: inputs.events.map((event) => ({ ...event, version: 5 })),
    };
    const { result, failed } = setup(temporal(latest));
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    await act(async () => {
      expect(await result.current.add(a, b)).toBe(true);
    });
    expect(mocks.create).toHaveBeenCalledWith(
      { projectId: "p", before: a, after: b, seen: { before: 5, after: 5 } },
      { allow: expect.any(Function) },
    );
    expect(failed).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
  });

  it("日付が画面と違っていれば登録せず、読み直して失敗を知らせる", async () => {
    const latest = {
      ...inputs,
      events: inputs.events.map((event) => ({ ...event, startTime: 3 })),
    };
    const { result, failed, view } = setup(temporal(latest));
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    await act(async () => {
      expect(await result.current.add(a, b)).toBe(false);
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(view.reload).toHaveBeenCalledTimes(1);
  });

  it("取り消しは一覧を読み直した値で送る", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    mocks.list.mockResolvedValueOnce([
      { ...row, seen: { before: 4, after: 1 } },
    ]);
    await act(async () => {
      expect(await result.current.remove(row)).toBe(true);
    });
    expect(mocks.cancel).toHaveBeenCalledWith(
      {
        projectId: "p",
        orderId: "o",
        rowVersion: 0,
        seen: { before: 4, after: 1 },
      },
      { allow: expect.any(Function) },
    );
  });

  it("既に無い組は取り消しを送らずに読み直す", async () => {
    const { result, failed } = setup();
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    mocks.list.mockResolvedValue([]);
    await act(async () => {
      await result.current.remove(row);
    });
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    await waitFor(() => expect(result.current.orders).toEqual([]));
  });

  it("年表の別の書き込みの間は送らない", async () => {
    const { result } = setup();
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    const release = tryAcquireChronicleAction("p")!;
    await act(async () => {
      expect(await result.current.add(a, b)).toBe(false);
      expect(await result.current.remove(row)).toBe(false);
    });
    release();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("直前の読み取りの間に作品を切り替えたら、登録を送らない", async () => {
    let resolve!: (value: AuthorOrderInputs) => void;
    const view = temporal();
    view.readLatest = vi.fn(
      () => new Promise<AuthorOrderInputs>((done) => (resolve = done)),
    );
    const { result, rerender, failed } = setup(view);
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    let added!: Promise<boolean>;
    act(() => {
      added = result.current.add(a, b);
    });
    rerender({ projectId: "q" });
    await act(async () => {
      resolve(inputs);
      await added;
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });

  it("一覧の読み直しの間に作品を切り替えたら、取り消しを送らない", async () => {
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    let resolve!: (rows: AuthorOrderRow[]) => void;
    mocks.list.mockReturnValueOnce(
      new Promise<AuthorOrderRow[]>((done) => (resolve = done)),
    );
    let removed!: Promise<boolean>;
    act(() => {
      removed = result.current.remove(row);
    });
    rerender({ projectId: "q" });
    await act(async () => {
      resolve([row]);
      await removed;
    });
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it("送った書き込みは切り替えで許可を失い、終わりを待てる", async () => {
    let finish!: () => void;
    let allow!: () => boolean;
    mocks.create.mockImplementation(
      (_input: unknown, guard: { allow: () => boolean }) => {
        allow = guard.allow;
        return new Promise<void>((done) => (finish = done));
      },
    );
    const { result, rerender } = setup();
    await waitFor(() => expect(result.current.orders).toEqual([row]));
    let added!: Promise<boolean>;
    act(() => {
      added = result.current.add(a, b);
    });
    await waitFor(() => expect(mocks.create).toHaveBeenCalled());
    expect(result.current.busy).toBe(true);
    expect(allow()).toBe(true);
    let drained = false;
    const drain = awaitPendingEditorWrites().then(() => (drained = true));
    rerender({ projectId: "q" });
    expect(allow()).toBe(false);
    await Promise.resolve();
    expect(drained).toBe(false);
    await act(async () => {
      finish();
      await added;
      await drain;
    });
    expect(drained).toBe(true);
  });
});
