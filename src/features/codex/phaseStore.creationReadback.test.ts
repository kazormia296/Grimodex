import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import * as api from "./api";
import { useCodexStore } from "./codexStore";
import {
  codexSettingsStamp,
  shouldBlockCodexSend,
} from "./context/codexExclusionCheck";
import * as phaseApi from "./phaseApi";
import { PhaseVersionConflictError } from "./phaseOcc";
import { usePhaseStore } from "./phaseStore";
import * as typeApi from "./typeApi";

const { invoke, read } = vi.hoisted(() => ({ invoke: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/application/project/currentProjectAuthority", async (actual) => ({
  ...(await actual<object>()),
  getCurrentProjectId: () => "project",
}));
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
vi.mock("./impactBaselineVisibility", () => ({
  markImpactBaselinePhasesRestricted: vi.fn(),
  clearImpactBaselinePhaseDeletion: vi.fn(async () => {}),
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({ capture: vi.fn(), restore: vi.fn() }),
}));

const entry = {
  id: "entry",
  name: "項目",
  type: "character",
  aliases: null,
  excludedAliases: null,
  contextMode: "mentioned",
};
const phase = {
  id: "phase",
  entryId: entry.id,
  label: "時期",
  anchorNodeId: "scene",
  contextModeOverride: "hidden",
  summaryOverride: null,
  contentOverride: null,
  version: 1,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};
const store = usePhaseStore.getState;
const history = useGlobalHistoryStore.getState;
const stamp = () => codexSettingsStamp([entry.id]);
const failure = new Error("失敗");

beforeEach(() => {
  useCodexStore.setState({ completionTargets: [entry] });
  invoke.mockReset().mockResolvedValue({
    version: phase.version,
    maintenanceTransactionId: "phase-write",
  });
  read.mockReset().mockImplementation(async () => [{ ...phase }]);
  vi.spyOn(phaseApi, "deletePhase").mockResolvedValue(true);
  vi.spyOn(phaseApi, "deletePhaseWithReceipt").mockResolvedValue({
    deleted: true,
    maintenanceTransactionId: "phase-delete",
  });
  vi.spyOn(phaseApi, "listPhasesByEntry").mockResolvedValue([phase]);
  vi.spyOn(phaseApi, "listDetailOverridesByPhaseIds").mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  history().clear();
  store().resetForProject();
  useCodexStore.setState({ completionTargets: [] });
});

it.each([failure, new PhaseVersionConflictError(phase.id)])(
  "削除の取り消しで時期を戻してから独自項目の復元が失敗しても、削除後の印では送れない（%s）",
  async (error) => {
    const override = { phaseId: phase.id, definitionId: "field", value: "値" };
    usePhaseStore.setState({
      phasesByEntry: { entry: [{ ...phase, version: 0 }] },
      detailOverrides: { phase: [override] },
    });
    await store().deletePhase(phase.id);
    const before = stamp();
    vi.spyOn(phaseApi, "filterOverridesWithDefinition").mockResolvedValue([
      override,
    ]);
    let during: phaseApi.CodexEntryPhase[] | undefined;
    vi.spyOn(phaseApi, "patchPhaseAggregate").mockImplementationOnce(
      async () => {
        during = store().phasesByEntry.entry;
        throw error;
      },
    );
    await expect(history().past.at(-1)!.undo()).rejects.toBe(error);
    expect.soft(shouldBlockCodexSend(before, stamp())).toBe(true);
    expect(during).toEqual([phase]);
    if (error === failure) expect(store().phasesByEntry.entry).toEqual([phase]);
    else expect(stamp()).toBeNull();
    await store().loadPhasesForEntry(entry.id);
    expect(shouldBlockCodexSend(stamp(), stamp())).toBe(false);
  },
);

it.each(["作成", "作成のやり直し", "削除の取り消し"])(
  "%sの確定後に行を読めなければ、項目一覧ではなく時期の再読込で送信を再開する",
  async (route) => {
    let create: () => Promise<unknown> = () => store().createPhase(phase);
    if (route === "作成のやり直し") {
      await create();
      await history().undo();
      create = history().future.at(-1)!.redo;
    } else if (route === "削除の取り消し") {
      usePhaseStore.setState({ phasesByEntry: { entry: [phase] } });
      await store().deletePhase(phase.id);
      create = history().past.at(-1)!.undo;
    }
    const before = stamp();
    read.mockRejectedValue(failure);
    read.mockClear();
    await expect(create()).rejects.toThrow();
    expect(read).toHaveBeenCalled();
    expect.soft(shouldBlockCodexSend(before, stamp())).toBe(true);
    vi.spyOn(api, "listCodexEntries").mockResolvedValue([]);
    vi.spyOn(typeApi, "listCodexTypes").mockResolvedValue([]);
    vi.spyOn(api, "listCodexMatchTargets").mockResolvedValue([entry]);
    await useCodexStore.getState().loadEntries({ propagateError: true });
    expect.soft(stamp()).toBeNull();
    expect.soft(codexSettingsStamp()).toBeNull();
    expect(codexSettingsStamp(["other"])).not.toBeNull();
    vi.mocked(phaseApi.listPhasesByEntry).mockRejectedValueOnce(failure);
    await store().loadPhasesForEntry(entry.id);
    expect.soft(stamp()).toBeNull();
    await store().loadPhasesForEntry(entry.id);
    expect(shouldBlockCodexSend(before, stamp())).toBe(true);
    expect(shouldBlockCodexSend(stamp(), stamp())).toBe(false);
  },
);

it.each(["削除の取り消し", "作成のやり直し"])(
  "%sで時期の読み戻しが一度失敗しても、その段だけを外して前後の履歴を残す",
  async (route) => {
    const earlier = {
      kind: "tags" as const,
      label: "前",
      undo: vi.fn(),
      redo: vi.fn(),
    };
    const later = { ...earlier, label: "後" };
    history().push(earlier);
    if (route === "削除の取り消し") {
      usePhaseStore.setState({ phasesByEntry: { entry: [phase] } });
      await store().deletePhase(phase.id);
    } else {
      await store().createPhase(phase);
    }
    history().push(later);
    await history().undo();
    if (route === "作成のやり直し") await history().undo();

    read.mockRejectedValueOnce(failure);
    const replay = route === "削除の取り消し" ? history().undo : history().redo;
    await expect.soft(replay()).resolves.toBeUndefined();
    expect(stamp()).toBeNull();
    expect(history().past).toEqual([earlier]);
    expect(history().future).toEqual([later]);
    expect(history().canUndo).toBe(true);
    expect(history().canRedo).toBe(true);
  },
);

it("作成が確定しても行が返らなければ未確認のままにする", async () => {
  read.mockResolvedValue([]);
  await expect(store().createPhase(phase)).rejects.toThrow();
  expect(stamp()).toBeNull();
});

it("作成中に読み始めた古い時期一覧では未確認を解除しない", async () => {
  let finish!: () => void;
  const oldRows = new Promise<[]>((resolve) => {
    finish = () => resolve([]);
  });
  vi.mocked(phaseApi.listPhasesByEntry)
    .mockReturnValueOnce(oldRows)
    .mockRejectedValueOnce(failure);
  let loading!: Promise<void>;
  invoke.mockImplementationOnce(async () => {
    loading = store().loadPhasesForEntry(entry.id);
    return { version: phase.version };
  });
  read.mockRejectedValue(failure);
  await expect(store().createPhase(phase)).rejects.toThrow();
  finish();
  await loading;
  expect(stamp()).toBeNull();
});

it("作成自体が拒まれた時は送信を止めない", async () => {
  const before = stamp();
  invoke.mockRejectedValueOnce(failure);
  read.mockResolvedValue([]);
  await expect(store().createPhase(phase)).rejects.toBe(failure);
  expect(shouldBlockCodexSend(before, stamp())).toBe(false);
});
