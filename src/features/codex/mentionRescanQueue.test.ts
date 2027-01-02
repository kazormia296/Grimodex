import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { upsertSceneBodyMentions } from "@/features/editor/beat/bodyMentionApi";
import { flushQuiescenceProviderStage } from "@/lib/quiescenceProviders";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { recordBodyMentionScans } from "./bodyMentionIndexState";
import { readRescanRevision } from "./mentionRescanSource";
import { enqueueRescan, useRescanStore } from "./mentionRescanQueue";

const fixtures = vi.hoisted(() => ({
  scenes: [] as {
    id: string;
    content: string;
    version: number;
    updatedAt: string;
  }[],
}));

vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({ where: async () => fixtures.scenes }),
    }),
  },
}));
vi.mock("./mentionRescanSource", async (importOriginal) => {
  const find = async (id: string) =>
    fixtures.scenes.find((scene) => scene.id === id);
  return {
    ...(await importOriginal<typeof import("./mentionRescanSource")>()),
    readRescanScene: vi.fn(find),
    readRescanRevision: vi.fn(find),
  };
});
vi.mock("./codexMatchTargets", () => ({
  listCodexMatchTargets: async () => [
    { id: "entry", name: "アリス", type: "character" },
  ],
}));
const fingerprint = vi.hoisted(() => ({ current: "" }));
vi.mock("./bodyMentionIndexState", () => ({
  readBodyMentionFingerprint: async () => fingerprint.current,
  recordBodyMentionScans: vi.fn(),
}));
vi.mock("@/features/editor/beat/bodyMentionApi", () => ({
  upsertSceneBodyMentions: vi.fn(),
}));

const scanScene = vi.mocked(upsertSceneBodyMentions);
const writeMarkers = vi.mocked(recordBodyMentionScans);
const workspace = { path: "/workspace", openRevision: 1 };

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function setScenes(count: number, prefix = "scene") {
  fixtures.scenes = Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index + 1}`,
    content: "アリスが来た。",
    version: 1,
    updatedAt: "2026-12-09",
  }));
}

function scannedIds() {
  return scanScene.mock.calls.map(([id]) => id);
}

function recordedIds() {
  return writeMarkers.mock.calls.map(([, , scans]) =>
    scans.map((scan) => scan.sceneId),
  );
}

describe("本文の言及の再走査", () => {
  beforeEach(() => {
    setScenes(3);
    publishCurrentProjectId("project");
    setCurrentWorkspaceIdentity(workspace);
    scanScene
      .mockReset()
      .mockImplementation(async (_id, _content, _entries, assertCanWrite) => {
        assertCanWrite?.();
      });
    writeMarkers.mockReset().mockResolvedValue(true);
    fingerprint.current = "before";
  });

  it("走査の途中で指紋が変わっても、走査の前の指紋で印を書く", async () => {
    scanScene.mockImplementation(async () => {
      fingerprint.current = "later";
    });
    await enqueueRescan();
    expect(writeMarkers.mock.calls.map(([, used]) => used)).toEqual(["before"]);
  });

  afterEach(() => {
    publishCurrentProjectId(null);
    setCurrentWorkspaceIdentity(null);
  });

  it.each([
    [
      "同じ作業場を開き直した",
      () => setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 }),
    ],
    ["作品を切り替えた", () => publishCurrentProjectId("next-project")],
    ["作業場未確定から開いた", () => setCurrentWorkspaceIdentity(workspace)],
  ] as const)(
    "%sとき、処理中と後続の場面を書かない",
    async (label, changeOwner) => {
      if (label === "作業場未確定から開いた") setCurrentWorkspaceIdentity(null);
      const match = deferred();
      const wrote = vi.fn();
      scanScene.mockImplementationOnce(
        async (_id, _content, _entries, assertCanWrite) => {
          await match.promise;
          assertCanWrite?.();
          wrote();
        },
      );

      const running = enqueueRescan();
      try {
        await vi.waitFor(() => expect(scannedIds()).toEqual(["scene-1"]));
        changeOwner();
      } finally {
        match.resolve();
        await running;
      }

      expect(wrote).not.toHaveBeenCalled();
      expect(scannedIds()).toEqual(["scene-1"]);
      expect(writeMarkers).not.toHaveBeenCalled();
    },
  );

  it("静止中は実行中の一場面だけを待ち、解除後に同じ持ち主で続ける", async () => {
    setCurrentWorkspaceIdentity(null);
    const first = deferred();
    scanScene.mockReturnValueOnce(first.promise);
    const running = enqueueRescan();
    const finished = vi.fn();
    void running.then(finished);
    let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
    try {
      await vi.waitFor(() => expect(scannedIds()).toEqual(["scene-1"]));
      lease = acquireQuiescenceLease("workspace-open");
      const drained = vi.fn();
      const flush = flushQuiescenceProviderStage("scene-writes").then(drained);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(drained).not.toHaveBeenCalled();
      first.resolve();
      void flush.catch(() => {});
      await vi.waitFor(() => expect(drained).toHaveBeenCalledOnce());
      expect(drained).toHaveBeenCalledOnce();
      expect(finished).not.toHaveBeenCalled();
      expect(scannedIds()).toEqual(["scene-1"]);
      expect(writeMarkers).not.toHaveBeenCalled();
    } finally {
      first.resolve();
      lease?.release();
      await running;
    }
    expect(scannedIds()).toEqual(["scene-1", "scene-2", "scene-3"]);
    expect(recordedIds()).toEqual([["scene-1", "scene-2", "scene-3"]]);
  });

  it("持ち主が違う依頼は前の静止待ちを解き、同じ持ち主の依頼はまとめる", async () => {
    const first = deferred();
    scanScene.mockReturnValueOnce(first.promise);
    const old = enqueueRescan();
    const oldFinished = vi.fn();
    void old.then(oldFinished);
    expect(enqueueRescan()).toBe(old);

    let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
    let next: Promise<void> | undefined;
    const nextScene = deferred();
    try {
      await vi.waitFor(() => expect(scannedIds()).toEqual(["scene-1"]));
      lease = acquireQuiescenceLease("workspace-open");
      first.resolve();
      await vi.waitFor(() =>
        expect(useRescanStore.getState().progress).toBe(1),
      );

      setCurrentWorkspaceIdentity({ path: "/new-workspace", openRevision: 1 });
      setScenes(1, "new");
      scanScene.mockReturnValueOnce(nextScene.promise);
      next = enqueueRescan();
      expect(next).not.toBe(old);
      expect(enqueueRescan()).toBe(next);
      await vi.waitFor(() => expect(oldFinished).toHaveBeenCalledOnce());
      expect(scannedIds()).toEqual(["scene-1"]);
      expect(writeMarkers).not.toHaveBeenCalled();

      lease.release();
      await vi.waitFor(() =>
        expect(scannedIds()).toEqual(["scene-1", "new-1"]),
      );
      expect(enqueueRescan()).toBe(next);
      expect(useRescanStore.getState()).toEqual({
        isRunning: true,
        progress: 0,
        total: 1,
      });
    } finally {
      first.resolve();
      lease?.release();
      nextScene.resolve();
      await Promise.all([old, next]);
    }

    expect(recordedIds()).toEqual([["new-1"]]);
    expect(useRescanStore.getState()).toEqual({
      isRunning: false,
      progress: 0,
      total: 0,
    });
  });

  it("済んだ場面だけを二十件ずつ記録し、印の失敗後も残りを走査する", async () => {
    setScenes(22);
    scanScene.mockRejectedValueOnce(new Error("照合できません"));
    writeMarkers.mockRejectedValueOnce(new Error("印を書けません"));

    await expect(enqueueRescan()).resolves.toBeUndefined();

    expect(scannedIds()).toHaveLength(22);
    // 断られた束は手放さず、次の回でまとめて書く。
    expect(recordedIds()).toEqual([
      scannedIds().slice(1, 21),
      [...scannedIds().slice(1, 21), "scene-22"],
    ]);
  });

  it("静止の口は実行中の印を待ち、書けなくても静止を失敗させない", async () => {
    setScenes(21);
    const marker = deferred();
    writeMarkers.mockReturnValueOnce(marker.promise.then(() => false));
    const running = enqueueRescan();
    let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
    try {
      await vi.waitFor(() => expect(writeMarkers).toHaveBeenCalledOnce());
      lease = acquireQuiescenceLease("workspace-open");
      const drained = vi.fn();
      const flush = flushQuiescenceProviderStage("scene-writes").then(drained);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(drained).not.toHaveBeenCalled();

      marker.reject(new Error("印を書けません"));
      void flush.catch(() => {});
      await vi.waitFor(() => expect(drained).toHaveBeenCalledOnce());
      await expect(flush).resolves.toBeUndefined();
      expect(scannedIds()).toHaveLength(20);
    } finally {
      marker.resolve();
      lease?.release();
      await running;
    }
    expect(recordedIds()[1]).toEqual(scannedIds());
  });

  it("切り替える前の作品の依頼が遅れて届いても、今の走査を止めない", async () => {
    const match = deferred();
    scanScene.mockImplementationOnce(async () => match.promise);
    const running = enqueueRescan();
    try {
      await vi.waitFor(() => expect(scannedIds()).toEqual(["scene-1"]));
      await enqueueRescan(null, "previous-project");
    } finally {
      match.resolve();
      await running;
    }
    expect(scannedIds()).toEqual(["scene-1", "scene-2", "scene-3"]);
  });

  it("窓を閉じる枠が取られたら終え、解けても続けない", async () => {
    const match = deferred();
    scanScene.mockImplementationOnce(async () => match.promise);
    const running = enqueueRescan();
    let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
    try {
      await vi.waitFor(() => expect(scannedIds()).toEqual(["scene-1"]));
      lease = acquireQuiescenceLease("window-close");
      const flush = flushQuiescenceProviderStage("scene-writes");
      match.resolve();
      await flush;
      lease.release();
      await running;
    } finally {
      match.resolve();
      lease?.release();
    }
    expect(scannedIds()).toEqual(["scene-1"]);
    // 次の依頼は、打ち切った走査にまとめず、始め直す。
    await enqueueRescan();
    expect(scannedIds()).toEqual(["scene-1", "scene-1", "scene-2", "scene-3"]);
  });

  it("照合の間に保存された場面は、新しい本文でやり直して新しい版を記録する", async () => {
    scanScene.mockImplementationOnce(async () => {
      fixtures.scenes[0] = {
        ...fixtures.scenes[0]!,
        content: "クロエが来た。",
        version: 2,
      };
    });
    await enqueueRescan();

    expect(
      scanScene.mock.calls.slice(0, 2).map(([id, body]) => [id, body]),
    ).toEqual([
      ["scene-1", "アリスが来た。"],
      ["scene-1", "クロエが来た。"],
    ]);
    expect(writeMarkers.mock.calls[0]![2][0]).toMatchObject({
      sceneId: "scene-1",
      version: 2,
    });
  });

  it("版の読み直しが静止で断られた場面は、解けた後にやり直す", async () => {
    vi.mocked(readRescanRevision).mockRejectedValueOnce(
      Object.assign(new Error("読みを断りました"), {
        code: "IPC_READ_CANCELLED",
      }),
    );
    await enqueueRescan();

    expect(scannedIds()).toEqual(["scene-1", "scene-2", "scene-3", "scene-1"]);
    expect(recordedIds()).toEqual([["scene-2", "scene-3", "scene-1"]]);
  });

  it("別の枠がある時に閉じる枠が取られても、走査を終える", async () => {
    const match = deferred();
    scanScene.mockImplementationOnce(async () => match.promise);
    const running = enqueueRescan();
    const leases: ReturnType<typeof acquireQuiescenceLease>[] = [];
    try {
      await vi.waitFor(() => expect(scannedIds()).toEqual(["scene-1"]));
      leases.push(acquireQuiescenceLease("workspace-open"));
      leases.push(acquireQuiescenceLease("window-close"));
      const flush = flushQuiescenceProviderStage("scene-writes");
      match.resolve();
      await flush;
    } finally {
      match.resolve();
      for (const lease of leases) lease.release();
      await running;
    }
    expect(scannedIds()).toEqual(["scene-1"]);
  });
});
