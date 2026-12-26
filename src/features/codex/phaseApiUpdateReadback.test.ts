import { beforeEach, expect, it, vi } from "vitest";
import { updatePhase } from "./phaseApi";
import { getNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import {
  isPhaseUnverified,
  PhaseEntryWriteUnverifiedError,
} from "./phaseExclusion";

const { read, invoke, notify, visible } = vi.hoisted(() => ({
  read: vi.fn(),
  invoke: vi.fn(),
  notify: vi.fn(),
  visible: vi.fn(),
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
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/features/timelapse/genesisBarrier", () => ({
  captureTimelapseDegradedWrite: () => notify,
  runAfterTimelapseGenesis: (_: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("./impactBaselineVisibility", () => ({
  markImpactBaselinePhasesRestricted: vi.fn(),
  markImpactBaselinePhaseVisible: visible,
}));

const before = {
  id: "S",
  entryId: "entry",
  contextModeOverride: "hidden",
  version: 1,
};
const written = { ...before, contextModeOverride: "always", version: 2 };
const first = new Error("初回の読込失敗");
const save = () =>
  updatePhase(
    before.id,
    { contextModeOverride: "always" },
    { baseVersion: before.version },
  );

beforeEach(() => {
  vi.clearAllMocks();
  read.mockReset().mockResolvedValueOnce([before]);
  visible.mockResolvedValue(undefined);
  invoke.mockImplementation(async () => {
    read.mockClear();
    return {
      version: written.version,
      maintenanceTransactionId: "committed-update",
    };
  });
});

function failBoth() {
  read
    .mockRejectedValueOnce(first)
    .mockRejectedValueOnce(new Error("再試行の読込失敗"));
  return save().catch((error: unknown) => error);
}

it("確定後の読み直しが 2 回とも失敗した時は、版を持つ型で失敗する", async () => {
  const error = await failBoth();
  expect(invoke).toHaveBeenCalledExactlyOnceWith(
    "codex_mutate",
    expect.anything(),
  );
  expect.soft(read).toHaveBeenCalledTimes(2);
  expect(visible).not.toHaveBeenCalled();
  expect(error).toBeInstanceOf(PhaseEntryWriteUnverifiedError);
  expect(error).toMatchObject({ id: before.id, version: written.version });
  expect((error as Error).cause).toBe(first);
  expect(
    getNativeMutationMetadata(error as object)?.maintenanceTransactionId,
  ).toBe("committed-update");
});

it("読み直しの 1 回目だけ失敗し、再試行で行が返る時は、通常の結果を返す（印は付かない）", async () => {
  read.mockRejectedValueOnce(first).mockResolvedValueOnce([written]);
  await expect(save()).resolves.toEqual(written);
  expect(read).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledOnce();
  expect(visible).toHaveBeenCalledOnce();
  expect(isPhaseUnverified(before.id)).toBe(false);
});

it("読み直しが行を返さない時は、今までどおり undefined を返す", async () => {
  read.mockResolvedValueOnce([]);
  await expect(save()).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledOnce();
  expect(notify).not.toHaveBeenCalled();
});

it("確定後の読み直しが 2 回とも失敗した時、通知（notify）はちょうど 1 回で、PhaseEntryWriteUnverifiedError で失敗する", async () => {
  const error = await failBoth();
  expect.soft(notify).toHaveBeenCalledOnce();
  expect(error).toBeInstanceOf(PhaseEntryWriteUnverifiedError);
});

it("再生の更新 payload は来歴と request identity を渡し、journal id は渡さない", async () => {
  read.mockResolvedValueOnce([before]);
  invoke.mockImplementationOnce(async () => {
    read.mockResolvedValueOnce([written]);
    return { version: written.version, maintenanceTransactionId: "redo-tx" };
  });
  await updatePhase(
    before.id,
    { contextModeOverride: "always" },
    {
      baseVersion: before.version,
      replay: { origin: "redo", originalTransactionId: "root-tx" },
    },
  );
  const payload = invoke.mock.calls[0]?.[1].payload;
  expect(payload).toMatchObject({
    origin: "redo",
    originalTransactionId: "root-tx",
  });
  expect(payload.requestId).toEqual(expect.any(String));
  expect(payload.eventUid).toBe(payload.requestId);
  expect(payload).not.toHaveProperty("undoJournalId");
});

it("通常の version conflict は conflict error に cause を付けない", async () => {
  const conflict = new Error("version conflict");
  invoke.mockRejectedValueOnce(conflict);
  const error = await save().catch((cause: unknown) => cause);
  expect(error).toMatchObject({ name: "PhaseVersionConflictError" });
  expect((error as Error).cause).toBeUndefined();
});

it("確定しなかった失敗（codex_mutate の reject）は、通知（notify）を 0 回、今と同じ例外（同じ参照）で失敗する", async () => {
  const failure = new Error("書込失敗");
  invoke.mockRejectedValueOnce(failure);
  const error = await save().catch((cause: unknown) => cause);
  expect(error).toBe(failure);
  expect(error).not.toBeInstanceOf(PhaseEntryWriteUnverifiedError);
  expect(notify).not.toHaveBeenCalled();
});
