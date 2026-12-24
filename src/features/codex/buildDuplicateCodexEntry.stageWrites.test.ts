import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitPendingEditorWrites,
  trackPendingEditorWrite,
} from "@/lib/editorQuiescence";
import {
  buildDuplicateCodexEntry,
  DuplicateSourceUnsettledError,
} from "./buildDuplicateCodexEntry";
import { updatePhase } from "./phaseApi";

const { read, invoke, notify, getCodexEntry, listPhasesByEntry } = vi.hoisted(
  () => ({
    read: vi.fn(),
    invoke: vi.fn(),
    notify: vi.fn(),
    getCodexEntry: vi.fn(),
    listPhasesByEntry: vi.fn(),
  }),
);

vi.mock("@/db/client", () => ({
  db: {
    select: (projection?: unknown) => ({
      from: () => ({
        where: () =>
          projection
            ? { limit: async () => [{ projectId: "project" }] }
            : read(),
      }),
    }),
  },
}));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/features/timelapse/genesisBarrier", () => ({
  captureTimelapseDegradedWrite: () => notify,
  runAfterTimelapseGenesis: (_: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("./impactBaselineVisibility", () => ({
  clearImpactBaselinePhaseDeletion: vi.fn(async () => {}),
  markImpactBaselinePhasesRestricted: vi.fn(async () => {}),
  markImpactBaselinePhaseVisible: vi.fn(async () => {}),
  markImpactBaselinePhaseVisibleDeleted: vi.fn(async () => {}),
}));
vi.mock("./api", () => ({ getCodexEntry }));
vi.mock("./phaseApi", async (original) => ({
  ...(await original<typeof import("./phaseApi")>()),
  listPhasesByEntry,
}));

const PROJECT = "project";

type WritePayload = { operation: string; contextModeOverride?: string | null };

// 試験ごとに別の項目を使う。段階の保存の印はモジュールに残るため、試験の間で混ざらないようにする。
let seq = 0;
let entryId = "";
let phaseRow: {
  id: string;
  entryId: string;
  contextModeOverride: string | null;
  version: number;
};

function applyWrite({ payload }: { payload: WritePayload }) {
  if (
    payload.operation === "phase.update" &&
    "contextModeOverride" in payload
  ) {
    phaseRow.contextModeOverride = payload.contextModeOverride ?? null;
  }
  phaseRow.version += 1;
  return { version: phaseRow.version };
}

// 試験の途中で止まっても保留を解けるように、後片付けを試験の後に行う。
const cleanups: Array<() => void> = [];

/** 次の段階の書込み（codex_mutate）を、解放されるまで保留する。 */
function holdNextWrite() {
  let release!: () => void;
  let failure: unknown;
  let cancelled = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  invoke.mockImplementationOnce(
    async (_command: string, args: { payload: WritePayload }) => {
      await gate;
      if (failure !== undefined) throw failure;
      // 後片付けの解放では書かない（次の試験の行を書き換えないため）。
      if (cancelled) return { version: 0 };
      return applyWrite(args);
    },
  );
  cleanups.push(() => {
    cancelled = true;
    release();
  });
  return {
    release,
    failWith(error: unknown) {
      failure = error;
      release();
    },
  };
}

function entryFixture(id: string) {
  return {
    id,
    projectId: PROJECT,
    type: "character",
    name: `名前 ${id}`,
    summary: "概要",
    aliases: [],
    excludedAliases: [],
    contextMode: "mentioned",
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.clearAllMocks();
  seq += 1;
  entryId = `entry-${seq}`;
  phaseRow = {
    id: `phase-${seq}`,
    entryId,
    contextModeOverride: null,
    version: 1,
  };
  read.mockImplementation(async () => [{ ...phaseRow }]);
  invoke.mockImplementation(
    async (_command: string, args: { payload: WritePayload }) =>
      applyWrite(args),
  );
  getCodexEntry.mockImplementation(async (_projectId: string, id: string) =>
    entryFixture(id),
  );
  listPhasesByEntry.mockImplementation(async (id: string) =>
    id === phaseRow.entryId ? [{ ...phaseRow }] : [],
  );
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  invoke.mockReset();
  read.mockReset();
});

describe("段階の書込みと項目の複製・切替の静止", () => {
  it("段階の保存が失敗しても、切替の静止は保留中に解決し、失敗の後も解決する", async () => {
    const write = holdNextWrite();
    const save = updatePhase(
      phaseRow.id,
      { contextModeOverride: "suppress" },
      { baseVersion: 1 },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));

    let quiesce: "pending" | "resolved" | "rejected" = "pending";
    void awaitPendingEditorWrites().then(
      () => {
        quiesce = "resolved";
      },
      () => {
        quiesce = "rejected";
      },
    );
    await flush();
    // 保存が保留の間も、切替の静止は段階の書込みを待たずに解決する。
    expect(quiesce).toBe("resolved");

    write.failWith(new Error("保存に失敗"));
    await expect(save).resolves.toBeInstanceOf(Error);
    await flush();
    expect(quiesce).toBe("resolved");
  });

  it("最後の段階の保存が失敗した項目は、複製を作らず、例外になる", async () => {
    invoke.mockImplementationOnce(async () => {
      throw new Error("保存に失敗");
    });
    await expect(
      updatePhase(
        phaseRow.id,
        { contextModeOverride: "suppress" },
        { baseVersion: 1 },
      ),
    ).rejects.toThrow("保存に失敗");

    await expect(
      buildDuplicateCodexEntry(PROJECT, entryId),
    ).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
    expect(getCodexEntry).not.toHaveBeenCalled();
  });

  it("ほかの項目は、ある項目の段階の書込みが保留・失敗している間も複製できる", async () => {
    const otherEntryId = `other-${seq}`;
    const write = holdNextWrite();
    const save = updatePhase(
      phaseRow.id,
      { contextModeOverride: "suppress" },
      { baseVersion: 1 },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));

    // 保存が保留の間も、ほかの項目の複製は待たずに作れる。
    await expect(
      buildDuplicateCodexEntry(PROJECT, otherEntryId),
    ).resolves.toMatchObject({
      type: "character",
      name: `名前 ${otherEntryId} (copy)`,
    });

    write.failWith(new Error("保存に失敗"));
    await expect(save).resolves.toBeInstanceOf(Error);
    // 保存が失敗した後も、ほかの項目は作れる。
    await expect(
      buildDuplicateCodexEntry(PROJECT, otherEntryId),
    ).resolves.toMatchObject({
      type: "character",
      name: `名前 ${otherEntryId} (copy)`,
    });
  });

  it("段階の書込みを保留すると、複製は待ち、書込みの後の値で作る（項目が分かる前と後の両方で待つ）", async () => {
    // 項目が分かる前の窓：最初の読み込みを保留する。
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    cleanups.push(() => releaseRead());
    read.mockImplementationOnce(async () => {
      await readGate;
      return [{ ...phaseRow }];
    });
    const write = holdNextWrite();
    const save = updatePhase(
      phaseRow.id,
      { contextModeOverride: "suppress" },
      { baseVersion: 1 },
    );

    let copied: unknown;
    let copyDone = false;
    const copy = buildDuplicateCodexEntry(PROJECT, entryId).then((data) => {
      copied = data;
      copyDone = true;
    });
    await flush();
    expect(getCodexEntry).not.toHaveBeenCalled();

    // 項目が分かった後：書込み（codex_mutate）がまだ保留の間は待つ。
    releaseRead();
    await flush();
    expect(copyDone).toBe(false);

    write.release();
    await save;
    await copy;
    expect(copied).toMatchObject({ contextMode: "suppress" });
  });

  it("段階を待つ間に始まった編集中の保存も、待ってから読む", async () => {
    const write = holdNextWrite();
    const save = updatePhase(
      phaseRow.id,
      { contextModeOverride: "suppress" },
      { baseVersion: 1 },
    );
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    let built = false;
    const duplicate = buildDuplicateCodexEntry(PROJECT, entryId).then(() => {
      built = true;
    });
    await flush();

    let finishEdit!: () => void;
    void trackPendingEditorWrite(
      new Promise<void>((resolve) => {
        finishEdit = resolve;
      }),
    );
    cleanups.push(() => finishEdit());
    write.release();
    await save;
    await flush();
    expect(built).toBe(false);
    expect(getCodexEntry).not.toHaveBeenCalled();

    finishEdit();
    await duplicate;
    expect(built).toBe(true);
  });
});
