import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { upsertSceneBodyMentions } from "@/features/editor/beat/bodyMentionApi";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { codexEntries } from "@/db/schema";
import { invoke } from "@/lib/tauri";
import { createCodexEntry, updateCodexEntry } from "./api";
import { scheduleEditorAnalysisTask } from "@/lib/editorAnalysisScheduler";
import { flushQuiescenceProviderStage } from "@/lib/quiescenceProviders";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  listUnindexedBodyMentionScenes,
  recordBodyMentionScans,
} from "./bodyMentionIndexState";
import { listCodexMatchTargets } from "./codexMatchTargets";
import {
  ensureMentionBackfillOnOpen,
  scheduleMentionBackfill as schedule,
} from "./mentionBackfill";
import { enqueueRescan, useRescanStore } from "./mentionRescanQueue";

const fixtures = vi.hoisted(() => ({
  readEntry: vi.fn(),
  scenes: [] as {
    sceneId: string;
    version: number;
    updatedAt: string;
    content: string;
  }[],
}));

vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<object>()),
  invoke: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: (table: unknown) => ({
        where: async () =>
          table === codexEntries
            ? fixtures.readEntry()
            : fixtures.scenes.map(({ sceneId }) => ({ id: sceneId })),
      }),
    }),
  },
}));
vi.mock("./mentionRescanSource", async (importOriginal) => {
  const find = async (id: string) =>
    fixtures.scenes.find((scene) => scene.sceneId === id);
  return {
    ...(await importOriginal<typeof import("./mentionRescanSource")>()),
    readRescanScene: vi.fn(find),
    readRescanRevision: vi.fn(find),
  };
});
vi.mock("./codexMatchTargets", () => ({ listCodexMatchTargets: vi.fn() }));
// 実時間の digest（crypto.subtle）は fake timers の窓の外で終わるので、試験では
// 項目の組の指紋を同期の文字列に置き換える。指紋は組が同じなら同じ、違えば違う、だけ使う。
vi.mock("./bodyMentionIndexState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bodyMentionIndexState")>()),
  listUnindexedBodyMentionScenes: vi.fn(),
  recordBodyMentionScans: vi.fn(),
  readBodyMentionFingerprint: vi.fn(
    async (_projectId: string, entries: readonly unknown[]) =>
      JSON.stringify(entries),
  ),
}));
vi.mock("@/features/editor/beat/bodyMentionApi", () => ({
  upsertSceneBodyMentions: vi.fn(),
}));

const readMissing = vi.mocked(listUnindexedBodyMentionScenes);
const writeMarkers = vi.mocked(recordBodyMentionScans);
const scan = vi.mocked(upsertSceneBodyMentions);
const loadEntries = vi.mocked(listCodexMatchTargets);
const project = "project";
let workspace = { path: "/workspace", openRevision: 1 };
let testNumber = 0;
const alice = {
  id: "entry",
  name: "アリス",
  type: "character",
  aliases: null,
  excludedAliases: null,
};
const chloe = { ...alice, name: "クロエ" };

function makeScenes(count: number) {
  fixtures.scenes = Array.from({ length: count }, (_, index) => ({
    sceneId: `scene-${index + 1}`,
    version: 1,
    updatedAt: "2026-12-09",
    content: "アリスが来た。",
  }));
}

const start = () => ensureMentionBackfillOnOpen(project, workspace);
const scannedIds = () => scan.mock.calls.map(([id]) => id);
const recordedIds = () =>
  writeMarkers.mock.calls.map(([, , batch]) =>
    batch.map((scene) => scene.sceneId),
  );

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

beforeEach(() => {
  workspace = { path: `/workspace-${++testNumber}`, openRevision: 1 };
  setCurrentWorkspaceIdentity(workspace);
  publishCurrentProjectId(project);
  makeScenes(3);
  fixtures.readEntry.mockReset().mockResolvedValue([{ ...alice }]);
  loadEntries.mockReset().mockResolvedValue([alice]);
  readMissing.mockReset().mockImplementation(async () => fixtures.scenes);
  scan
    .mockReset()
    .mockImplementation(async (_id, _body, _entries, assertCanWrite) => {
      assertCanWrite?.();
    });
  writeMarkers.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  useEditorSessionStore.getState().resetForProject();
  vi.useRealTimers();
});

// 実時間へ戻す前に、fake timers の上で連鎖を最後まで進める。途中で戻すと、
// 次の段の timer が捨てられて走査が止まる（連鎖の段の数は実装に合わせて多めに取る）。
async function drainFakeTimers() {
  for (let i = 0; i < 100; i++) await vi.advanceTimersByTimeAsync(50);
}

async function fireReservation() {
  vi.useFakeTimers();
  schedule(project);
  await vi.advanceTimersByTimeAsync(2500);
  await drainFakeTimers();
  vi.useRealTimers();
}

// 実時間の待ちは、CI の負荷で既定の 1 秒を超えることがあるので、期待はそのままに待つ時間だけ延ばす。
const WAIT_OPTIONS = { timeout: 10_000, interval: 20 };

it("作成が5回続くと最後の2.5秒後に各場面を1回だけ照合する", async () => {
  vi.useFakeTimers();
  for (let i = 0; i < 5; i++) {
    schedule(project);
    await vi.advanceTimersByTimeAsync(500);
  }
  await vi.advanceTimersByTimeAsync(1999);
  expect(loadEntries).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await drainFakeTimers();
  vi.useRealTimers();
  await vi.waitFor(
    () => expect(loadEntries).toHaveBeenCalledTimes(2),
    WAIT_OPTIONS,
  );
  expect(scannedIds()).toEqual(["scene-1", "scene-2", "scene-3"]);
  expect(recordedIds()).toEqual([scannedIds()]);
});

it.each(["作成", "open", "明示"])(
  "%s の照合中の作成は先行の後で新しい組だけを補う",
  async (kind) => {
    makeScenes(1);
    const first = deferred();
    scan.mockReturnValueOnce(first.promise);
    const entries = [alice, { ...chloe, id: "new" }];
    // 最新の組で印を付けた後は、次の不足確認では本文を読まない。
    writeMarkers.mockImplementation(async (_, fingerprint) => {
      if (fingerprint === JSON.stringify(entries))
        readMissing.mockResolvedValue([]);
      return true;
    });
    if (kind === "作成") await fireReservation();
    const run =
      kind === "明示" ? enqueueRescan() : kind === "open" ? start() : undefined;
    try {
      await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce(), WAIT_OPTIONS);
      loadEntries.mockResolvedValue(entries);
      await fireReservation();
      expect(scan).toHaveBeenCalledOnce();
    } finally {
      first.resolve();
      await run;
    }
    await vi.waitFor(
      () => expect(writeMarkers).toHaveBeenCalledTimes(2),
      WAIT_OPTIONS,
    );
    expect(scan.mock.calls.map((call) => call[2])).toEqual([[alice], entries]);
  },
);

it("走査の途中で改名が続いても、最後の呼び名で全場面を 1 回だけ照合し直す", async () => {
  const names = ["アリ", "アリサ", "アリシア", "アリシアン"];
  const entry = { ...alice, projectId: project, version: 1 };
  vi.mocked(invoke).mockResolvedValue({ version: 2 });
  fixtures.readEntry.mockImplementation(async () => [{ ...entry }]);
  const first = deferred();
  scan.mockReturnValueOnce(first.promise);
  const run = start();
  await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce(), WAIT_OPTIONS);

  vi.useFakeTimers();
  for (const name of names) {
    entry.name = name;
    loadEntries.mockResolvedValue([{ ...alice, name }]);
    await updateCodexEntry(project, alice.id, { name });
    first.resolve();
    await vi.advanceTimersByTimeAsync(2000);
  }
  // 前の呼び名の走査は止まり、予約の前には全場面を読み直さない。
  const before = [project, JSON.stringify([alice])];
  expect(readMissing.mock.calls).toEqual([before]);
  await vi.advanceTimersByTimeAsync(500);
  await drainFakeTimers();
  vi.useRealTimers();
  await run;
  await vi.waitFor(
    () => expect(recordedIds().at(-1)).toHaveLength(3),
    WAIT_OPTIONS,
  );
  const last = JSON.stringify([{ ...alice, name: names.at(-1) }]);
  expect(readMissing.mock.calls).toEqual([before, [project, last]]);
});

it("3巡目の途中の作成も、上限に達した補いの後で拾う", async () => {
  makeScenes(1);
  const third = deferred();
  const entries = [alice, { ...chloe, id: "new" }];
  loadEntries
    .mockResolvedValueOnce([alice])
    .mockResolvedValueOnce([chloe])
    .mockResolvedValueOnce([chloe])
    .mockResolvedValueOnce([alice]);
  scan
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(third.promise);
  const run = start();
  try {
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(3), WAIT_OPTIONS);
    loadEntries.mockResolvedValue(entries);
    await fireReservation();
    expect(scan).toHaveBeenCalledTimes(3);
  } finally {
    third.resolve();
    await run;
  }
  await vi.waitFor(
    () => expect(writeMarkers).toHaveBeenCalledTimes(4),
    WAIT_OPTIONS,
  );
  expect(scan.mock.calls.map((call) => call[2])).toEqual([
    [alice],
    [chloe],
    [alice],
    entries,
  ]);
});

it("open の最後の読み直し後、片付く前の作成も拾う", async () => {
  makeScenes(1);
  const entries = [alice, { ...chloe, id: "new" }];
  const lastRead = deferred();
  loadEntries
    .mockResolvedValueOnce([alice])
    .mockImplementationOnce(async () => {
      lastRead.resolve();
      return [alice];
    });
  const run = start();
  await lastRead.promise;
  loadEntries.mockResolvedValue(entries);
  await fireReservation();
  await run;
  await vi.waitFor(
    () => expect(writeMarkers).toHaveBeenCalledTimes(2),
    WAIT_OPTIONS,
  );
  expect(scan.mock.calls.map((call) => call[2])).toEqual([[alice], entries]);
});

it.each(["作品", "作業場", "閉じる", "別作品"])(
  "予約を破棄し、静止はタイマーを待たない: %s",
  async (kind) => {
    vi.useFakeTimers();
    schedule(kind === "別作品" ? "other" : project);
    await flushQuiescenceProviderStage("scene-writes");
    if (kind === "作品") {
      publishCurrentProjectId("other");
      publishCurrentProjectId(project);
    } else if (kind === "作業場") {
      setCurrentWorkspaceIdentity(null);
      setCurrentWorkspaceIdentity(workspace);
    } else if (kind === "閉じる") {
      const lease = acquireQuiescenceLease("window-close");
      try {
        await flushQuiescenceProviderStage("scene-writes");
      } finally {
        lease.release();
      }
    }
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2500);
    expect(loadEntries).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(writeMarkers).not.toHaveBeenCalled();
  },
);

it("作成自体の失敗では予約せず、確定後の読戻し失敗なら予約を残す", async () => {
  vi.useFakeTimers();
  const create = () => createCodexEntry({ ...alice, projectId: project });
  vi.mocked(invoke).mockRejectedValueOnce(new Error("未確定"));
  await expect(create()).rejects.toThrow("未確定");
  await vi.advanceTimersByTimeAsync(2500);
  expect(loadEntries).not.toHaveBeenCalled();
  vi.mocked(invoke).mockResolvedValueOnce({ entityId: alice.id });
  fixtures.readEntry.mockRejectedValueOnce(new Error("読戻し失敗"));
  await expect(create()).rejects.toThrow("読戻し失敗");
  loadEntries.mockResolvedValue([]);
  await vi.advanceTimersByTimeAsync(2500);
  expect(loadEntries).toHaveBeenCalledOnce();
});

it("予約後の失敗を作成結果に返さず繰り返さない", async () => {
  vi.useFakeTimers();
  vi.mocked(invoke).mockResolvedValueOnce({
    entityId: alice.id,
    undoJournalId: "journal",
  });
  loadEntries.mockRejectedValueOnce(new Error("読込失敗"));
  const created = await createCodexEntry({ ...alice, projectId: project });
  expect(created.id).toBe(alice.id);
  expect(loadEntries).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(created.__writeReceipt.undoJournalId).toBe("journal");
  expect(loadEntries).toHaveBeenCalledOnce();
  expect(scan).not.toHaveBeenCalled();
  expect(writeMarkers).not.toHaveBeenCalled();
});

it("失敗した場面には印を進めず、照合と印の失敗を同じ起動中に繰り返さない", async () => {
  makeScenes(22);
  scan.mockRejectedValueOnce(new Error("照合の失敗"));
  writeMarkers.mockRejectedValueOnce(new Error("印の書き込み失敗"));
  await start();
  expect(scannedIds()).toHaveLength(22);
  expect(recordedIds()).toEqual([scannedIds().slice(1, 21), ["scene-22"]]);
  expect(useRescanStore.getState()).toEqual({
    isRunning: false,
    total: 0,
    progress: 0,
  });

  // 同じ作業場を開き直せば持ち主の世代は変わるが、失敗した版は同じ。
  workspace = { ...workspace, openRevision: 2 };
  setCurrentWorkspaceIdentity(workspace);
  readMissing.mockResolvedValueOnce(fixtures.scenes.slice(0, 21));
  await start();
  expect(scannedIds()).toHaveLength(22);
  expect(writeMarkers).toHaveBeenCalledTimes(2);

  fixtures.scenes[0]!.version = 2;
  await start();
  expect(scannedIds().slice(22)).toEqual(["scene-1", "scene-22"]);
  expect(writeMarkers.mock.calls.at(-1)?.[2][0]?.version).toBe(2);
});

it("一致した印の分を飛ばして続きだけを走査し、同じ持ち主の依頼をまとめる", async () => {
  readMissing.mockResolvedValueOnce(fixtures.scenes.slice(2));
  const run = start();
  expect(start()).toBe(run);
  await run;
  expect(readMissing).toHaveBeenCalledWith(project, JSON.stringify([alice]));
  expect(scannedIds()).toEqual(["scene-3"]);
  expect(recordedIds()).toEqual([["scene-3"]]);
});

it("打鍵と保存、静止の枠が終わるまで待ち、待機中は静止を止めない", async () => {
  makeScenes(1);
  vi.useFakeTimers();
  const listed = deferred();
  readMissing.mockImplementationOnce(async () => {
    listed.resolve();
    return fixtures.scenes;
  });
  const setDirty = useEditorSessionStore.getState().setDocumentDirty;
  setDirty("scene-1", true);
  const run = start();
  const save = deferred();
  const saving = vi.fn(() => save.promise);
  let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
  try {
    await listed.promise;
    // 各段階で実行可能な仕事をすべて進め、照合がまだ始まらないことを確かめる。
    await vi.runAllTimersAsync();
    expect(readMissing).toHaveBeenCalledOnce();
    await flushQuiescenceProviderStage("scene-writes");
    expect(scan).not.toHaveBeenCalled();

    scheduleEditorAnalysisTask({
      key: "test-save",
      kind: "save",
      delayMs: 0,
      run: saving,
    });
    setDirty("scene-1", false);
    await vi.runAllTimersAsync();
    expect(saving).toHaveBeenCalledOnce();
    expect(scan).not.toHaveBeenCalled();

    lease = acquireQuiescenceLease("workspace-open");
    save.resolve();
    await vi.runAllTimersAsync();
    await flushQuiescenceProviderStage("scene-writes");
    expect(scan).not.toHaveBeenCalled();
    expect(writeMarkers).not.toHaveBeenCalled();
  } finally {
    save.resolve();
    setDirty("scene-1", false);
    lease?.release();
    await vi.runAllTimersAsync();
    await run;
  }
  expect(scannedIds()).toEqual(["scene-1"]);
  expect(recordedIds()).toEqual([["scene-1"]]);
});

it("持ち主が変わると打鍵待ちのまま終わり、戻れば中断した版を走査する", async () => {
  const setDirty = useEditorSessionStore.getState().setDocumentDirty;
  setDirty("scene-1", true);
  const run = start();
  await vi.waitFor(
    () => expect(readMissing).toHaveBeenCalledOnce(),
    WAIT_OPTIONS,
  );
  setCurrentWorkspaceIdentity({ path: "/other", openRevision: 1 });
  await run;
  expect(scan).not.toHaveBeenCalled();

  workspace = { ...workspace, openRevision: 2 };
  setCurrentWorkspaceIdentity(workspace);
  setDirty("scene-1", false);
  await start();
  expect(scannedIds()).toEqual(["scene-1", "scene-2", "scene-3"]);
});

it("窓を閉じると入力待ちを打ち切り、枠が解けても再開しない", async () => {
  useEditorSessionStore.getState().setDocumentDirty("scene-1", true);
  const run = start();
  await vi.waitFor(
    () => expect(readMissing).toHaveBeenCalledOnce(),
    WAIT_OPTIONS,
  );
  const lease = acquireQuiescenceLease("window-close");
  try {
    await flushQuiescenceProviderStage("scene-writes");
    await run;
  } finally {
    lease.release();
  }
  useEditorSessionStore.getState().setDocumentDirty("scene-1", false);
  expect(scan).not.toHaveBeenCalled();
  expect(writeMarkers).not.toHaveBeenCalled();
});

it("明示の再走査が始まると古い組の書き込みを止め、静止は両方の実行中の場面を待つ", async () => {
  makeScenes(1);
  const automatic = deferred();
  const explicit = deferred();
  const applyOld = vi.fn();
  scan
    .mockImplementationOnce(async (_id, _body, _entries, guard) => {
      await automatic.promise;
      guard?.();
      applyOld();
    })
    .mockReturnValueOnce(explicit.promise);
  const run = start();
  let rescan: Promise<void> | undefined;
  let lease: ReturnType<typeof acquireQuiescenceLease> | undefined;
  try {
    await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce(), WAIT_OPTIONS);
    loadEntries.mockResolvedValue([chloe]);
    rescan = enqueueRescan();
    await vi.waitFor(() => expect(scan).toHaveBeenCalledTimes(2), WAIT_OPTIONS);
    lease = acquireQuiescenceLease("workspace-open");
    const drained = vi.fn();
    const flush = flushQuiescenceProviderStage("scene-writes").then(drained);
    automatic.resolve();
    await automatic.promise;
    expect(drained).not.toHaveBeenCalled();
    explicit.resolve();
    await flush;
    expect(drained).toHaveBeenCalledOnce();
    expect(applyOld).not.toHaveBeenCalled();
    expect(writeMarkers).not.toHaveBeenCalled();
    expect(readMissing).toHaveBeenCalledOnce();
  } finally {
    automatic.resolve();
    explicit.resolve();
    lease?.release();
    await Promise.all([run, rescan]);
  }
  expect(readMissing.mock.calls).toEqual([
    [project, JSON.stringify([alice])],
    [project, JSON.stringify([chloe])],
  ]);
  expect(scan.mock.calls.map(([, , entries]) => entries[0]?.name)).toEqual([
    "アリス",
    "クロエ",
    "クロエ",
  ]);
});

it("項目の組が途中で変わったら対象を読み直し、項目が空なら照合も記録もしない", async () => {
  makeScenes(1);
  loadEntries
    .mockResolvedValueOnce([alice])
    .mockResolvedValueOnce([chloe])
    .mockResolvedValue([chloe]);
  await start();
  expect(scannedIds()).toEqual(["scene-1", "scene-1"]);
  expect(readMissing).toHaveBeenCalledTimes(2);

  loadEntries.mockResolvedValue([]);
  scan.mockClear();
  writeMarkers.mockClear();
  await start();
  expect(scan).not.toHaveBeenCalled();
  expect(writeMarkers).not.toHaveBeenCalled();
});
