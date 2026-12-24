import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerEntryCopySource } from "./entryCopySources";
import {
  buildDuplicateCodexEntry,
  DuplicateSourceUnsettledError,
} from "./buildDuplicateCodexEntry";

const { invoke, getCodexEntry, listPhasesByEntry } = vi.hoisted(() => ({
  invoke: vi.fn(),
  getCodexEntry: vi.fn(),
  listPhasesByEntry: vi.fn(),
}));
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
  awaitPendingEditorWrites: async () => {},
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
  summary: "概要",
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
});
afterEach(() => {
  for (const remove of removers.splice(0)) remove();
});
const register = (settle: () => Promise<{ name?: string }>) =>
  removers.push(registerEntryCopySource(entryId, settle));

describe("項目の複製", () => {
  it("写す欄の保存が済むまで元の項目を読まない", async () => {
    let release!: (value: { name: string }) => void;
    register(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const copy = buildDuplicateCodexEntry("project", entryId);
    await Promise.resolve();
    expect(getCodexEntry).not.toHaveBeenCalled();
    release({ name: "元の名前" });
    await expect(copy).resolves.toMatchObject({ name: "元の名前 (copy)" });
  });
  it("写す欄の保存が失敗した時は写しを作らない", async () => {
    register(async () => {
      throw new Error("保存失敗");
    });
    await expect(buildDuplicateCodexEntry("project", entryId)).rejects.toThrow(
      "保存失敗",
    );
    expect(getCodexEntry).not.toHaveBeenCalled();
  });
  it("画面の値が読んだ行と違う時は写しを作らない", async () => {
    register(async () => ({ name: "新しい名前" }));
    register(async () => ({ name: "元の名前" }));
    await expect(
      buildDuplicateCodexEntry("project", entryId),
    ).rejects.toBeInstanceOf(DuplicateSourceUnsettledError);
  });
  it("画面の値が読んだ行と同じなら写す", async () => {
    register(async () => ({ name: "元の名前" }));
    await expect(
      buildDuplicateCodexEntry("project", entryId),
    ).resolves.toMatchObject({ name: "元の名前 (copy)" });
  });
  it("外れた登録は待たない", async () => {
    const remove = registerEntryCopySource(entryId, async () => {
      throw new Error("保存失敗");
    });
    remove();
    await expect(
      buildDuplicateCodexEntry("project", entryId),
    ).resolves.toMatchObject({ name: "元の名前 (copy)" });
  });
});
