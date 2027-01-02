import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { extractMock, loadMock, saveMock, toastErrorMock, structureReviewFlag } =
  vi.hoisted(() => ({
    extractMock: vi.fn(),
    loadMock: vi.fn(),
    saveMock: vi.fn(),
    toastErrorMock: vi.fn(),
    structureReviewFlag: { enabled: true },
  }));

vi.mock("./candidateExtractor", () => ({
  extractCodexCandidatesResult: extractMock,
}));
vi.mock("./codexCandidateDismissals", () => ({
  loadDismissedCandidateKeys: loadMock,
  saveDismissedCandidateKeys: saveMock,
}));
vi.mock("sonner", () => ({ toast: { error: toastErrorMock } }));
vi.mock("./codexStructureExtractionFlag", () => ({
  isCodexStructureExtractionReviewEnabled: () => structureReviewFlag.enabled,
}));

import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  useCodexCandidateHostStore,
  selectCodexCandidateCount,
} from "./codexCandidateHostStore";
import type { CodexCandidate } from "./candidateExtractor";
import type { CodexCandidateScanResult } from "./candidateExtractor";

function candidate(surface: string): CodexCandidate {
  return {
    surface,
    lemma: surface,
    count: 2,
    firstSceneId: "scene-1",
    context: "",
    forAi: { surface, lemma: surface, count: 2, context: "" },
  };
}

function result(...surfaces: string[]): CodexCandidateScanResult {
  return { ok: true, candidates: surfaces.map(candidate) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const store = () => useCodexCandidateHostStore.getState();

beforeEach(() => {
  vi.resetAllMocks();
  setCurrentWorkspaceIdentity({ path: "/w", openRevision: 1 });
  store().reset();
  structureReviewFlag.enabled = true;
  useGlobalHistoryStore.getState().clear();
  loadMock.mockResolvedValue(new Set());
  saveMock.mockResolvedValue(undefined);
  extractMock.mockResolvedValue(result("空"));
});

afterEach(() => setCurrentWorkspaceIdentity(null));

describe("syncProject", () => {
  it("is idempotent, clears on change, and ignores an old dismissal read", async () => {
    const oldRead = deferred<Set<string>>();
    loadMock.mockImplementation((projectId: string) =>
      projectId === "p1" ? oldRead.promise : Promise.resolve(new Set(["雨"])),
    );

    store().syncProject("p1");
    const firstGeneration = store().generation;
    expect(extractMock).not.toHaveBeenCalled();
    store().syncProject("p1");
    expect(store().generation).toBe(firstGeneration);
    expect(loadMock).toHaveBeenCalledTimes(1);

    useCodexCandidateHostStore.setState({
      scan: { status: "done", candidates: [candidate("空")] },
      dismissed: new Set(["空"]),
      dismissedLoaded: true,
    });
    store().openStructureReview();
    store().syncProject("p2");
    expect(extractMock).not.toHaveBeenCalled();
    expect(store().generation).toBe(firstGeneration + 1);
    expect(store().scan).toEqual({ status: "idle", candidates: [] });
    expect(store().dismissed).toEqual(new Set());
    expect(store().dismissedLoaded).toBe(false);
    expect(store().structureOpen).toBe(false);
    expect(store().structureEverOpened).toBe(true);

    oldRead.resolve(new Set(["雲"]));
    await vi.waitFor(() => expect(store().dismissedLoaded).toBe(true));
    expect(store().dismissed).toEqual(new Set(["雨"]));
  });

  it("retries a failed dismissal read on the next sync of the same project, but not while one is running", async () => {
    const running = deferred<Set<string>>();
    loadMock
      .mockRejectedValueOnce(new Error("read failed"))
      .mockReturnValueOnce(running.promise);

    store().syncProject("p1");
    await vi.waitFor(() => expect(loadMock).toHaveBeenCalledTimes(1));
    // 失敗の後始末（catch → finally）が終わるのを待つ。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store().dismissedLoaded).toBe(false);

    store().syncProject("p1");
    expect(loadMock).toHaveBeenCalledTimes(2);
    store().syncProject("p1");
    expect(loadMock).toHaveBeenCalledTimes(2);

    running.resolve(new Set(["雨"]));
    await vi.waitFor(() => expect(store().dismissedLoaded).toBe(true));
    expect(store().dismissed).toEqual(new Set(["雨"]));

    store().syncProject("p1");
    expect(loadMock).toHaveBeenCalledTimes(2);
  });
});

describe("structure review state", () => {
  it("opens, closes without losing everOpened, and resets with the store", () => {
    store().setStructureOpen(true);
    expect(store().structureOpen).toBe(true);
    expect(store().structureEverOpened).toBe(true);

    store().setStructureOpen(false);
    expect(store().structureOpen).toBe(false);
    expect(store().structureEverOpened).toBe(true);

    store().reset();
    expect(store().structureOpen).toBe(false);
    expect(store().structureEverOpened).toBe(false);
  });

  it("ignores open requests while the review flag is disabled", () => {
    structureReviewFlag.enabled = false;

    store().setStructureOpen(true);
    expect(store().structureOpen).toBe(false);
    expect(store().structureEverOpened).toBe(false);

    store().openStructureReview();
    expect(store().structureOpen).toBe(false);
    expect(store().structureEverOpened).toBe(false);
  });
});

describe("requestScan", () => {
  it("coalesces concurrent scans and reuses a completed result", async () => {
    store().syncProject("p1");
    const pending = deferred<CodexCandidateScanResult>();
    extractMock.mockReturnValue(pending.promise);

    const first = store().requestScan();
    const second = store().requestScan();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(1));
    pending.resolve(result("空"));
    await Promise.all([first, second]);
    await store().requestScan();

    expect(extractMock).toHaveBeenCalledTimes(1);
    expect(store().scan).toEqual({
      status: "done",
      candidates: [candidate("空")],
    });
  });

  it("refresh joins a running scan, but rescans a completed one without bumping the generation", async () => {
    store().syncProject("p1");
    const running = deferred<CodexCandidateScanResult>();
    extractMock.mockReturnValue(running.promise);

    const first = store().requestScan({ refresh: true });
    const joined = store().requestScan({ refresh: true });
    expect(joined).toBe(first);
    await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(1));
    running.resolve(result("空"));
    await Promise.all([first, joined]);
    expect(store().scan.status).toBe("done");

    const generation = store().generation;
    extractMock.mockResolvedValue(result("空", "雨"));
    await store().requestScan({ refresh: true });

    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(store().generation).toBe(generation);
    expect(store().scan).toEqual({
      status: "done",
      candidates: [candidate("空"), candidate("雨")],
    });
  });

  it("coalesces repeated force requests into one trailing scan and keeps old candidates while scanning", async () => {
    store().syncProject("p1");
    useCodexCandidateHostStore.setState({
      scan: { status: "done", candidates: [candidate("空")] },
    });
    const firstRun = deferred<CodexCandidateScanResult>();
    const trailingRun = deferred<CodexCandidateScanResult>();
    extractMock
      .mockReturnValueOnce(firstRun.promise)
      .mockReturnValueOnce(trailingRun.promise);

    const initialGeneration = store().generation;
    const first = store().requestScan({ force: true });
    expect(store().generation).toBe(initialGeneration + 1);
    await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(1));
    const forced1 = store().requestScan({ force: true });
    const forced2 = store().requestScan({ force: true });
    const forced3 = store().requestScan({ force: true });
    expect(store().generation).toBe(initialGeneration + 4);
    expect(forced2).toBe(forced1);
    expect(forced3).toBe(forced1);
    expect(store().scan).toEqual({
      status: "scanning",
      candidates: [candidate("空")],
    });

    firstRun.resolve(result("雲"));
    await first;
    await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(2));
    expect(store().scan).toEqual({
      status: "scanning",
      candidates: [candidate("空")],
    });
    trailingRun.resolve(result("雨"));
    await Promise.all([forced1, forced2, forced3]);

    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(store().scan).toEqual({
      status: "done",
      candidates: [candidate("雨")],
    });
  });

  it("settles a discarded queued request at once, even while the running scan never finishes", async () => {
    store().syncProject("p1");
    const neverFinishes = deferred<CodexCandidateScanResult>();
    extractMock.mockReturnValue(neverFinishes.promise);
    void store().requestScan();
    await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(1));

    // 走査中に別の作品の要求が来て、待ちの task ができる。
    store().syncProject("p2");
    const queued = store().requestScan();
    expect(extractMock).toHaveBeenCalledTimes(1);

    // さらに作品が替わると、待ちの task は捨てられ、待っていた側が解決する。
    store().syncProject("p3");
    await expect(queued).resolves.toBeUndefined();
    expect(extractMock).toHaveBeenCalledTimes(1);
    expect(store().projectId).toBe("p3");
    expect(store().scan).toEqual({ status: "idle", candidates: [] });
  });

  it("drops a stale result and scans the newly selected project", async () => {
    store().syncProject("p1");
    const oldRun = deferred<CodexCandidateScanResult>();
    const newRun = deferred<CodexCandidateScanResult>();
    extractMock
      .mockReturnValueOnce(oldRun.promise)
      .mockReturnValueOnce(newRun.promise);
    const oldRequest = store().requestScan();
    await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(1));

    store().syncProject("p2");
    const newRequest = store().requestScan();
    expect(store().scan).toEqual({ status: "scanning", candidates: [] });
    oldRun.resolve(result("空"));
    await oldRequest;
    await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(2));
    expect(store().projectId).toBe("p2");
    expect(store().scan).toEqual({ status: "scanning", candidates: [] });
    newRun.resolve(result("雲"));
    await newRequest;

    expect(store().scan).toEqual({
      status: "done",
      candidates: [candidate("雲")],
    });
  });

  it("marks a failed scan unavailable with no candidates", async () => {
    store().syncProject("p1");
    extractMock.mockResolvedValue({ ok: false });

    await store().requestScan();

    expect(store().scan).toEqual({ status: "failed", candidates: [] });
  });
});

describe("selectCodexCandidateCount", () => {
  const entries = [{ name: "空", aliases: JSON.stringify(["雲"]) }];

  it("returns not-counted until both scan and dismissal reads are ready", () => {
    const state = store();
    expect(selectCodexCandidateCount(state, entries)).toEqual({
      status: "not-counted",
    });
    expect(
      selectCodexCandidateCount(
        { ...state, scan: { status: "done", candidates: [candidate("星")] } },
        entries,
      ),
    ).toEqual({ status: "not-counted" });
    expect(
      selectCodexCandidateCount(
        {
          ...state,
          scan: { status: "scanning", candidates: [candidate("星")] },
          dismissedLoaded: true,
        },
        entries,
      ),
    ).toEqual({ status: "not-counted" });
  });

  it("excludes registered names, aliases, and dismissed keys, including ready zero", () => {
    const ready = {
      ...store(),
      scan: {
        status: "done" as const,
        candidates: [
          candidate("空"),
          candidate("雲"),
          candidate("星"),
          candidate("川"),
        ],
      },
      dismissed: new Set(["星"]),
      dismissedLoaded: true,
    };
    expect(selectCodexCandidateCount(ready, entries)).toEqual({
      status: "ready",
      count: 1,
    });
    expect(
      selectCodexCandidateCount(
        { ...ready, scan: { ...ready.scan, candidates: [candidate("空")] } },
        entries,
      ),
    ).toEqual({ status: "ready", count: 0 });
    expect(
      selectCodexCandidateCount(
        { ...ready, scan: { status: "failed", candidates: [] } },
        entries,
      ),
    ).toEqual({ status: "unavailable" });
  });
});

describe("mutateDismissed", () => {
  it("serializes writes", async () => {
    store().syncProject("p1");
    const firstWrite = deferred<void>();
    saveMock
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValue(undefined);
    const empty = new Set<string>();
    const first = new Set(["空"]);
    const second = new Set(["空", "雲"]);

    store().mutateDismissed(first, empty, "dismiss", () => "保存失敗");
    store().mutateDismissed(second, first, "dismiss", () => "保存失敗");
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(saveMock).toHaveBeenNthCalledWith(1, "p1", first);
    firstWrite.resolve();
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
    expect(saveMock).toHaveBeenNthCalledWith(2, "p1", second);
  });

  it("reloads on the current write failure", async () => {
    loadMock
      .mockResolvedValueOnce(new Set())
      .mockResolvedValueOnce(new Set(["雨"]));
    saveMock.mockRejectedValueOnce(new Error("write failed"));
    store().syncProject("p1");
    await vi.waitFor(() => expect(store().dismissedLoaded).toBe(true));

    store().mutateDismissed(
      new Set(["空"]),
      new Set(),
      "dismiss",
      () => "保存失敗",
    );
    await vi.waitFor(() => expect(store().dismissed).toEqual(new Set(["雨"])));

    expect(toastErrorMock).toHaveBeenCalledWith("保存失敗", {
      description: "Error: write failed",
    });
    expect(loadMock).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer dismissal when an older write fails", async () => {
    store().syncProject("p1");
    await vi.waitFor(() => expect(store().dismissedLoaded).toBe(true));
    const firstWrite = deferred<void>();
    saveMock
      .mockReturnValueOnce(firstWrite.promise)
      .mockResolvedValue(undefined);
    const first = new Set(["空"]);
    const second = new Set(["空", "雲"]);

    store().mutateDismissed(first, new Set(), "dismiss", () => "保存失敗");
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    store().mutateDismissed(second, first, "dismiss", () => "保存失敗");
    firstWrite.reject(new Error("write failed"));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));

    expect(store().dismissed).toBe(second);
    expect(loadMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  describe("workspace of the write", () => {
    /** 1 件目の保存を終わらせずに待たせ、その後ろに 2 件目の却下を並べる。 */
    async function queueSecondWrite() {
      store().syncProject("p1");
      await vi.waitFor(() => expect(store().dismissedLoaded).toBe(true));
      const firstWrite = deferred<void>();
      saveMock
        .mockReturnValueOnce(firstWrite.promise)
        .mockResolvedValue(undefined);
      const first = new Set(["空"]);
      const second = new Set(["空", "雲"]);
      store().mutateDismissed(first, new Set(), "dismiss", () => "保存失敗");
      await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
      store().mutateDismissed(second, first, "dismiss", () => "保存失敗");
      return { firstWrite, second };
    }

    it.each([
      { label: "another path", next: { path: "/copy", openRevision: 1 } },
      { label: "a reopen", next: { path: "/w", openRevision: 2 } },
    ])(
      "skips a queued write after a switch to $label and shows what is stored, without a notice",
      async ({ next }) => {
        const { firstWrite } = await queueSecondWrite();
        setCurrentWorkspaceIdentity(next);
        loadMock.mockResolvedValueOnce(new Set(["雨"]));
        firstWrite.resolve();
        await vi.waitFor(() =>
          expect(store().dismissed).toEqual(new Set(["雨"])),
        );
        expect(saveMock).toHaveBeenCalledTimes(1);
        expect(toastErrorMock).not.toHaveBeenCalled();
        expect(loadMock).toHaveBeenCalledTimes(2);

        // 替わった後に呼ばれた書き込みは、いまの作業場の物として書く。
        const later = new Set(["風"]);
        store().mutateDismissed(later, new Set(), "dismiss", () => "保存失敗");
        await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
        expect(saveMock).toHaveBeenLastCalledWith("p1", later);
      },
    );

    it("does not send a write pressed mid-switch, even while there is still no workspace", async () => {
      store().syncProject("p1");
      await vi.waitFor(() => expect(store().dismissedLoaded).toBe(true));
      setCurrentWorkspaceIdentity(null);
      const value = new Set(["空"]);
      store().mutateDismissed(value, new Set(), "dismiss", () => "保存失敗");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(saveMock).not.toHaveBeenCalled();

      loadMock.mockResolvedValueOnce(new Set(["雨"]));
      setCurrentWorkspaceIdentity({ path: "/copy", openRevision: 1 });
      await vi.waitFor(() =>
        expect(store().dismissed).toEqual(new Set(["雨"])),
      );
      expect(saveMock).not.toHaveBeenCalled();
      expect(toastErrorMock).not.toHaveBeenCalled();
    });

    it("waits for the next workspace before reading back a write skipped mid-switch", async () => {
      const { firstWrite, second } = await queueSecondWrite();
      setCurrentWorkspaceIdentity(null);
      loadMock.mockResolvedValueOnce(new Set(["雨"]));
      firstWrite.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(saveMock).toHaveBeenCalledTimes(1);
      expect(loadMock).toHaveBeenCalledTimes(1);
      expect(store().dismissed).toBe(second);

      setCurrentWorkspaceIdentity({ path: "/w", openRevision: 2 });
      await vi.waitFor(() =>
        expect(store().dismissed).toEqual(new Set(["雨"])),
      );
      expect(loadMock).toHaveBeenCalledTimes(2);

      // 読み戻しは 1 回だけ。
      setCurrentWorkspaceIdentity({ path: "/w", openRevision: 3 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(loadMock).toHaveBeenCalledTimes(2);
    });

    it("writes the queued value once in the same workspace", async () => {
      const { firstWrite, second } = await queueSecondWrite();
      firstWrite.resolve();
      await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
      expect(saveMock).toHaveBeenLastCalledWith("p1", second);
    });
  });

  it("undo after a project switch writes only to the captured project", async () => {
    store().syncProject("p1");
    await vi.waitFor(() => expect(store().dismissedLoaded).toBe(true));
    store().mutateDismissed(
      new Set(["空"]),
      new Set(),
      "dismiss",
      () => "保存失敗",
    );
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));

    store().syncProject("p2");
    await useGlobalHistoryStore.getState().undo();

    expect(saveMock.mock.calls.map(([projectId]) => projectId)).toEqual([
      "p1",
      "p1",
    ]);
    expect(store().projectId).toBe("p2");
    expect(store().dismissed).toEqual(new Set());
  });
});
