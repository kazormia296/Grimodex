import { beforeEach, describe, expect, it, vi } from "vitest";
import { IpcInvokeError } from "@/lib/tauri";
import {
  saveSceneBodyBundle,
  type SaveSceneBodyBundlePayload,
} from "./sceneBodyBundleApi";
import {
  handOffBaseline,
  isHandedOffFrom,
  saveSceneBodyBundleWithRetry,
  type SceneBodyBaseline,
} from "./sceneBodySaveRetry";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: read }) }) }) },
}));
vi.mock("./sceneBodyBundleApi", () => ({ saveSceneBodyBundle: vi.fn() }));

const save = vi.mocked(saveSceneBodyBundle);
const baseline: SceneBodyBaseline = {
  version: 3,
  contentJson: "old body",
  unplacedBeatsDoc: "old beats",
};
const row = {
  version: 4,
  content: baseline.contentJson,
  unplacedBeatsDoc: baseline.unplacedBeatsDoc,
  sourceUri: null,
  updatedAt: "2099-01-01T00:00:00.000Z",
};
const payload: SaveSceneBodyBundlePayload = {
  sceneId: "scene-1",
  projectId: "project-1",
  requestId: "request",
  eventUid: "event",
  sessionId: "session",
  updatedAt: "2026-01-01T00:00:00.000Z",
  origin: "human",
  baseVersion: 3,
  includeSidecars: true,
  contentJson: "new body",
  unplacedBeatsDoc: "new beats",
  charCount: 8,
  placedBeatPreview: null,
  unplacedBeatPreview: null,
  authorshipSpans: [],
  foreshadowSetups: [],
  foreshadowPayoffs: [],
  foreshadowBaseVersions: { f1: 7 },
  annotationAnchors: [],
  beatMentions: [],
  beatPovOverrides: [],
  docContentSize: 10,
};
const result = {
  contentVersion: 5,
  contentUpdatedAt: "2026-01-01T00:00:00.001Z",
  placedBeatPreview: null,
  unplacedBeatPreview: null,
  foreshadowRows: [],
  dbTransactionCount: 1,
};
const firstError = new IpcInvokeError("save_scene_body_bundle", {
  code: "UNKNOWN",
  message: "first attempt rejected",
  retryable: false,
  outcome: "failed",
});

describe("saveSceneBodyBundleWithRetry", () => {
  beforeEach(() => {
    save
      .mockReset()
      .mockRejectedValueOnce(firstError)
      .mockResolvedValue(result);
    read.mockReset().mockResolvedValue([row]);
  });

  it("does not read when the initial save succeeds", async () => {
    save.mockReset().mockResolvedValueOnce(result);
    await expect(
      saveSceneBodyBundleWithRetry(payload, baseline, null),
    ).resolves.toBe(result);
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it("retries once with the observed version, keeping sidecar OCC and replay steps", async () => {
    const write = { ...payload, timelapseSteps: [{ stepType: "replace" }] };
    await expect(
      saveSceneBodyBundleWithRetry(write, baseline, null),
    ).resolves.toEqual({ ...result, rebasedBaseVersion: 4 });
    expect(read).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledTimes(2);
    const retry = save.mock.calls[1]![0];
    expect(retry).toEqual({
      ...write,
      baseVersion: 4,
      requestId: expect.any(String),
      eventUid: expect.any(String),
      updatedAt: expect.any(String),
    });
    expect(retry.requestId).not.toBe(write.requestId);
    expect(retry.eventUid).not.toBe(write.eventUid);
    expect(retry.updatedAt > row.updatedAt).toBe(true);
  });

  it.each([
    { baseVersion: undefined },
    { baseVersion: 2 },
    { includeSidecars: false },
  ])("rejects an ineligible save without reading (%j)", async (patch) => {
    await expect(
      saveSceneBodyBundleWithRetry({ ...payload, ...patch }, baseline, null),
    ).rejects.toBe(firstError);
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it.each([
    { version: 3 },
    { version: undefined },
    { content: "old body " },
    { unplacedBeatsDoc: "old beats " },
    {
      content: payload.contentJson,
      unplacedBeatsDoc: payload.unplacedBeatsDoc,
    },
    { sourceUri: "file:///scene.md" },
  ])(
    "requires a new version, the exact baseline columns and database storage (%j)",
    async (patch) => {
      read.mockResolvedValueOnce([{ ...row, ...patch }]);
      await expect(
        saveSceneBodyBundleWithRetry(payload, baseline, null),
      ).rejects.toBe(firstError);
      expect(read).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledOnce();
    },
  );

  it("preserves the original rejection when the read fails", async () => {
    read.mockRejectedValueOnce(new Error("read failed"));
    await expect(
      saveSceneBodyBundleWithRetry(payload, baseline, null),
    ).rejects.toBe(firstError);
    expect(read).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
  });

  it("preserves the original rejection when the retry fails", async () => {
    save.mockRejectedValueOnce(new Error("retry failed"));
    await expect(
      saveSceneBodyBundleWithRetry(payload, baseline, null),
    ).rejects.toBe(firstError);
    expect(read).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("leaves an indeterminate IPC outcome to the original caller", async () => {
    const ambiguous = new IpcInvokeError("save_scene_body_bundle", {
      code: "IPC_TIMEOUT",
      message: "timeout",
      retryable: false,
      outcome: "unknown",
    });
    save.mockReset().mockRejectedValueOnce(ambiguous);
    await expect(
      saveSceneBodyBundleWithRetry(payload, baseline, null),
    ).rejects.toBe(ambiguous);
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });
  it("does not retry a rejected IPC transport with no Native response", async () => {
    const transportError = new IpcInvokeError(
      "save_scene_body_bundle",
      {
        code: "UNKNOWN",
        message: "bridge disconnected",
        retryable: false,
        outcome: "failed",
      },
      new Error("bridge disconnected"),
    );
    save.mockReset().mockRejectedValueOnce(transportError);
    await expect(
      saveSceneBodyBundleWithRetry(payload, baseline, null),
    ).rejects.toBe(transportError);
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });
});

describe("handed-off baselines", () => {
  const start = { version: 1, contentJson: "c", unplacedBeatsDoc: "[]" };

  it("recognizes only baselines advanced by handoffs from the start", () => {
    const once = handOffBaseline(start, 2, "[1]");
    const twice = handOffBaseline(once, 3, "[2]");
    expect(once).toMatchObject({ version: 2, contentJson: "c" });
    expect(isHandedOffFrom(once, start)).toBe(true);
    expect(isHandedOffFrom(twice, start)).toBe(true);
    // 開始のままの土台、読み直しで置き直した土台、捨てた土台は含まない。
    expect(isHandedOffFrom(start, start)).toBe(false);
    expect(isHandedOffFrom({ ...start, version: 9 }, start)).toBe(false);
    expect(isHandedOffFrom(null, start)).toBe(false);
    expect(isHandedOffFrom(once, null)).toBe(false);
  });
});

import { SCENE_BODY_NOT_DISPATCHED } from "./sceneBodyDispatch";

describe("本文の再発行の判定", () => {
  let open: boolean;
  const canDispatch = vi.fn(() => open);
  const run = (write = payload) =>
    saveSceneBodyBundleWithRetry(write, baseline, null, canDispatch);

  beforeEach(() => {
    open = true;
    canDispatch.mockClear();
    save
      .mockReset()
      .mockRejectedValueOnce(firstError)
      .mockResolvedValue(result);
    read.mockReset().mockResolvedValue([row]);
  });

  it("初回が未発行なら読み直さずに返す", async () => {
    save.mockReset().mockResolvedValueOnce(SCENE_BODY_NOT_DISPATCHED as never);
    await expect(run()).resolves.toBe(SCENE_BODY_NOT_DISPATCHED);
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("確定の拒否の後に判定が閉じたら読み直さない", async () => {
    const pending = run();
    open = false;
    await expect(pending).resolves.toBe(SCENE_BODY_NOT_DISPATCHED);
    expect(read).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
  });

  async function closeDuringRead(rows: (typeof row)[] | Error) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    read.mockImplementationOnce(async () => {
      await gate;
      if (rows instanceof Error) throw rows;
      return rows;
    });
    const pending = run();
    await Promise.resolve();
    expect.soft(read).toHaveBeenCalledOnce();
    open = false;
    release();
    return pending;
  }

  it("読み直しの間に判定が閉じたら再発行しない", async () => {
    await expect(closeDuringRead([row])).resolves.toBe(
      SCENE_BODY_NOT_DISPATCHED,
    );
    expect(save).toHaveBeenCalledOnce();
  });

  it("再発行が未発行なら、元の失敗にも成功にも替えない", async () => {
    save.mockResolvedValueOnce(SCENE_BODY_NOT_DISPATCHED as never);
    await expect(run()).resolves.toBe(SCENE_BODY_NOT_DISPATCHED);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it.each(["unknown", "cause あり", "sidecar なし"])(
    "再試行の対象でない失敗は、判定が閉じていても元の失敗を返す（%s）",
    async (kind) => {
      const error = new IpcInvokeError(
        "save_scene_body_bundle",
        {
          code: "UNKNOWN",
          message: "rejected",
          retryable: false,
          outcome: kind === "unknown" ? "unknown" : "failed",
        },
        kind === "cause あり" ? new Error("transport") : undefined,
      );
      save.mockReset().mockRejectedValueOnce(error);
      const pending = run({
        ...payload,
        includeSidecars: kind !== "sidecar なし",
      });
      open = false;
      await expect(pending).rejects.toBe(error);
      expect(canDispatch).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
    },
  );

  it.each<[string, (typeof row)[] | Error]>([
    ["行なし", []],
    ["本文が違う", [{ ...row, content: "other" }]],
    ["未配置の列が違う", [{ ...row, unplacedBeatsDoc: "other" }]],
    ["版が同じ", [{ ...row, version: baseline.version }]],
    ["読みの失敗", new Error("read")],
  ])(
    "読んだ行が条件に合わなければ、判定が閉じても元の失敗を返す（%s）",
    async (_, rows) => {
      await expect(closeDuringRead(rows)).rejects.toBe(firstError);
      expect(save).toHaveBeenCalledOnce();
    },
  );

  it("判定が開いたままなら、確認した版で一度だけ再発行する", async () => {
    await expect(run()).resolves.toEqual({ ...result, rebasedBaseVersion: 4 });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenNthCalledWith(1, payload, canDispatch);
    expect(save).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ baseVersion: row.version }),
      canDispatch,
    );
  });
});
