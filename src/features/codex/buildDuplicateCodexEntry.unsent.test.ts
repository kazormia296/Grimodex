import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdDetachedDraft } from "@/hooks/detachedDrafts";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import type { AutoSaveStatus } from "@/hooks/useAutoSave";
import {
  registerExternalEditConflict,
  unregisterExternalEditConflict,
} from "@/lib/externalEditConflictRegistry";
import {
  summaryDraftFromPlain,
  summaryDraftFromStored,
} from "./components/summaryDraft";
import {
  registerEntryCopySource,
  type EntryCopySource,
} from "./entryCopySources";
import {
  buildDuplicateCodexEntry,
  DUPLICATE_SOURCE_WAIT_MS,
  DuplicateSourceUnsettledError,
} from "./buildDuplicateCodexEntry";
import {
  clearEntryContextModeUnsaved,
  markEntryContextModeUnsaved,
} from "./entryExclusion";

const { invoke, getCodexEntry, listPhasesByEntry, awaitWrites } = vi.hoisted(
  () => ({
    invoke: vi.fn(),
    getCodexEntry: vi.fn(),
    listPhasesByEntry: vi.fn(),
    awaitWrites: vi.fn(),
  }),
);
vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ projectId: "project" }] }),
      }),
    }),
  },
}));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/lib/editorQuiescence", () => ({
  awaitPendingEditorWrites: awaitWrites,
  trackPendingEditorWrite: (write: Promise<unknown>) => write,
}));
vi.mock("@/features/timelapse/genesisBarrier", () => ({
  captureTimelapseDegradedWrite: () => vi.fn(),
  runAfterTimelapseGenesis: (_: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("./impactBaselineVisibility", () => ({
  clearImpactBaselinePhaseDeletion: vi.fn(),
  markImpactBaselinePhasesRestricted: vi.fn(),
  markImpactBaselinePhaseVisible: vi.fn(),
  markImpactBaselinePhaseVisibleDeleted: vi.fn(),
}));
vi.mock("./api", () => ({ getCodexEntry }));
vi.mock("./phaseApi", async (original) => ({
  ...(await original<typeof import("./phaseApi")>()),
  listPhasesByEntry,
}));

let entryId = "";
const removers: Array<() => void> = [];
const fixture = () => ({
  id: entryId,
  projectId: "project",
  type: "character",
  name: "元の名前",
  summary: summaryDocFromPlain("概要"),
  aliases: [],
  excludedAliases: [],
  contextMode: "mentioned",
});
beforeEach(() => {
  vi.clearAllMocks();
  entryId = `copy-${Math.random()}`;
  getCodexEntry.mockResolvedValue(fixture());
  listPhasesByEntry.mockResolvedValue([]);
  invoke.mockResolvedValue({ version: 1 });
  awaitWrites.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  for (const remove of removers.splice(0)) remove();
  unregisterExternalEditConflict(entryId);
});
const register = (source: EntryCopySource) =>
  removers.push(registerEntryCopySource(entryId, source));
const build = () => buildDuplicateCodexEntry("project", entryId);
const later = () => new Promise((resolve) => setTimeout(resolve, 20));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** 欄の外に預かった概要の下書き。保存が通ると clean になる。 */
function holdSummary(
  value: string,
  {
    base = summaryDraftFromStored(summaryDocFromPlain("概要")),
    status = "unsaved" as AutoSaveStatus,
    save = async () => {},
  } = {},
) {
  let current = status;
  const flush = vi.fn(async () => {
    await save();
    current = "clean";
  });
  holdDetachedDraft(`codex:${entryId}:summary`, {
    read: () => ({ value, base }),
    status: () => current,
    flush,
    cancel: () => {},
  });
  return flush;
}

describe("項目の複製", () => {
  it("写す欄の保存が済むまで元の項目を読まない", async () => {
    const saving = deferred();
    register({ read: () => ({}), flush: () => saving.promise });
    const copy = build();
    await later();
    expect(getCodexEntry).not.toHaveBeenCalled();
    saving.resolve();
    await expect(copy).resolves.toMatchObject({ name: "元の名前 (copy)" });
  });
  it("写す欄の保存が失敗した時は写しを作らない", async () => {
    register({
      read: () => ({ name: "新しい名前" }),
      flush: async () => {
        throw new Error("保存失敗");
      },
    });
    await expect(build()).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });
  it("画面の値が読んだ行と違う時は写しを作らない", async () => {
    register({ read: () => ({ name: "新しい名前" }) });
    register({ read: () => ({ name: "元の名前" }) });
    await expect(build()).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });
  it("画面の値が読んだ行と同じなら写す", async () => {
    register({ read: () => ({ name: "元の名前" }) });
    await expect(build()).resolves.toMatchObject({ name: "元の名前 (copy)" });
  });
  it("外れた登録は待たない", async () => {
    const remove = registerEntryCopySource(entryId, {
      read: () => {
        throw new Error("保存失敗");
      },
    });
    remove();
    await expect(build()).resolves.toMatchObject({ name: "元の名前 (copy)" });
  });

  it.each([
    { pressed: "欄の値が無い", first: {} },
    { pressed: "欄の値が行と同じ", first: { name: "元の名前" } },
  ])("押した時に$pressed項目は、押した後の値で断らない", async ({ first }) => {
    let value: { name?: string } = first;
    register({ read: () => value });
    const copy = build();
    value = { name: "別の名前" };
    await expect(copy).resolves.toMatchObject({ name: "元の名前 (copy)" });
  });
  it("待つ間に別の値へ変えて、行と違うままなら断る", async () => {
    let value = { name: "一つ目" };
    register({ read: () => value });
    const copy = build();
    value = { name: "二つ目" };
    await expect(copy).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });
  it("一覧などの書込みの待ちは、上限で断る", async () => {
    vi.useFakeTimers();
    const writing = deferred();
    awaitWrites.mockReturnValueOnce(writing.promise);
    let settled = false;
    const refused = expect(
      build().finally(() => {
        settled = true;
      }),
    ).rejects.toMatchObject({ reason: "updateFailed" });
    await vi.advanceTimersByTimeAsync(DUPLICATE_SOURCE_WAIT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    writing.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });
  it("概要の保存の待ちも、同じ上限で断る", async () => {
    vi.useFakeTimers();
    const saving = deferred();
    register({ read: () => ({}), flush: () => saving.promise });
    const refused = expect(build()).rejects.toMatchObject({
      reason: "updateFailed",
    });
    await vi.advanceTimersByTimeAsync(DUPLICATE_SOURCE_WAIT_MS);
    await refused;
    saving.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });
  it("AI への指定が未保存の項目は、保存の失敗の区分で断る", async () => {
    markEntryContextModeUnsaved(entryId);
    try {
      await expect(build()).rejects.toMatchObject({ reason: "updateFailed" });
    } finally {
      clearEntryContextModeUnsaved(entryId);
    }
  });

  it("欄が出ていて打ってある時は、預かりの下書きを送らない", async () => {
    const flush = holdSummary("預かりの下書き");
    register({
      read: () => ({}),
      flush: async () => {},
      summaryEdited: () => true,
    });
    await expect(build()).resolves.toMatchObject({
      summary: summaryDocFromPlain("概要"),
    });
    expect(flush).not.toHaveBeenCalled();
  });
  it("欄が無い時は、新しい下書きだけ送り直す", async () => {
    let stored = summaryDocFromPlain("概要");
    getCodexEntry.mockImplementation(async () => ({
      ...fixture(),
      summary: stored,
    }));
    const older = holdSummary("古い下書き");
    const newer = holdSummary("新しい下書き", {
      save: async () => {
        stored = summaryDocFromPlain("新しい下書き");
      },
    });
    await expect(build()).resolves.toMatchObject({
      summary: summaryDocFromPlain("新しい下書き"),
    });
    expect(older).not.toHaveBeenCalled();
    expect(newer).toHaveBeenCalledOnce();
  });
  it("文書の形の土台と保存が同じなら、預かりを送る（平文に直して比べない）", async () => {
    let stored = summaryDocFromPlain("概要");
    getCodexEntry.mockImplementation(async () => ({
      ...fixture(),
      summary: stored,
    }));
    const flush = holdSummary(summaryDraftFromPlain("預かり"), {
      base: summaryDraftFromStored(stored),
      save: async () => {
        stored = summaryDocFromPlain("預かり");
      },
    });
    await expect(build()).resolves.toMatchObject({
      summary: summaryDocFromPlain("預かり"),
    });
    expect(flush).toHaveBeenCalledOnce();
  });
  it("送り直しが失敗すれば断る", async () => {
    const flush = holdSummary("預かりの下書き", {
      save: async () => {
        throw new Error("保存失敗");
      },
    });
    await expect(build()).rejects.toMatchObject({ reason: "updateFailed" });
    expect(flush).toHaveBeenCalledOnce();
  });
  it("保存先が下書きの土台から動いていれば送らない", async () => {
    const flush = holdSummary("預かりの下書き", { base: "土台の概要" });
    await expect(build()).rejects.toMatchObject({ reason: "updateFailed" });
    expect(flush).not.toHaveBeenCalled();
  });
  it("保存の途中の下書きを待ってから、欄の概要を送る", async () => {
    const saving = deferred();
    holdSummary("預かりの下書き", {
      status: "saving",
      save: () => saving.promise,
    });
    const flush = vi.fn(async () => {});
    register({ read: () => ({}), flush, summaryEdited: () => true });
    const copy = build();
    await later();
    expect(flush).not.toHaveBeenCalled();
    saving.resolve();
    await expect(copy).resolves.toMatchObject({
      summary: summaryDocFromPlain("概要"),
    });
    expect(flush).toHaveBeenCalledOnce();
  });

  it.each([
    { conflict: true, restored: false, reason: "editConflict" },
    { conflict: false, restored: false, reason: "updateFailed" },
    { conflict: true, restored: true, reason: "updateFailed" },
  ])(
    "衝突の帯 $conflict、受け取った下書き $restored の区分は $reason",
    async ({ conflict, restored, reason }) => {
      register({
        read: () => ({ name: "新しい名前" }),
        restoredDraft: () => restored,
      });
      if (conflict) {
        registerExternalEditConflict(entryId, {
          documentId: entryId,
          documentKind: "codex",
        });
      }
      await expect(build()).rejects.toMatchObject({ reason });
    },
  );
});
