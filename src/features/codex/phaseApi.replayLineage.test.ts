import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
let selectQueue: unknown[][] = [];

vi.mock("@/lib/tauri", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@/db/client", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Promise.resolve(selectQueue.shift() ?? []),
          then: (
            resolve: (value: unknown[]) => void,
            reject: (reason: unknown) => void,
          ) => Promise.resolve(selectQueue.shift() ?? []).then(resolve, reject),
        }),
      }),
    }),
  },
}));

import { getNativeMutationMetadata } from "@/../electron/shared/readDomain/lib/nativeMutationMetadata";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { patchPhaseAggregate } from "./phaseApi";
import { PhaseVersionConflictError } from "./phaseOcc";

const phase = {
  id: "phase-1",
  entryId: "entry-1",
  version: 4,
  contextModeOverride: null,
};
const overrides = [
  { phaseId: "phase-1", definitionId: "detail-1", value: "x" },
];

beforeEach(() => {
  invokeMock
    .mockReset()
    .mockResolvedValue({ maintenanceTransactionId: "txn-1" });
  selectQueue = [];
  publishCurrentProjectId("project-1");
});

afterEach(() => publishCurrentProjectId(null));

describe("patchPhaseAggregate replay lineage", () => {
  it("sends replay lineage without an undo journal id and attaches receipt metadata", async () => {
    selectQueue.push(
      [phase],
      [{ projectId: "project-1" }],
      [{ ...phase, version: 5 }],
      overrides,
    );

    const result = await patchPhaseAggregate({
      phaseId: "phase-1",
      baseVersion: 4,
      detailOverrides: [],
      replay: { origin: "undo", originalTransactionId: "original-1" },
    });

    const payload = invokeMock.mock.calls[0]?.[1].payload;
    expect(payload).toMatchObject({
      operation: "phase.aggregate",
      origin: "undo",
      originalTransactionId: "original-1",
      requestId: expect.any(String),
      eventUid: expect.any(String),
      sessionId: expect.anything(),
    });
    expect(payload).not.toHaveProperty("undoJournalId");
    expect(payload.eventUid).toBe(payload.requestId);
    expect(getNativeMutationMetadata(result)).toEqual({
      maintenanceTransactionId: "txn-1",
    });
    expect({ ...result }).not.toHaveProperty("maintenanceTransactionId");
  });

  it("再生の版の拒否は原因を残した専用の競合になる", async () => {
    const error = new Error("codex_mutate", {
      cause: new Error("phase version conflict"),
    });
    invokeMock.mockRejectedValueOnce(error);
    const result = patchPhaseAggregate({
      phaseId: phase.id,
      baseVersion: -1,
      detailOverrides: [],
      replay: { origin: "undo", originalTransactionId: "original-1" },
    });
    await expect(result).rejects.toBeInstanceOf(PhaseVersionConflictError);
    await expect(result).rejects.toMatchObject({
      phaseId: phase.id,
      cause: error,
    });
  });

  it("leaves ordinary writes on their existing canonical context", async () => {
    selectQueue.push(
      [phase],
      [{ projectId: "project-1" }],
      [{ ...phase, version: 5 }],
      [],
    );

    await patchPhaseAggregate({
      phaseId: "phase-1",
      baseVersion: 4,
      detailOverrides: [],
    });

    const payload = invokeMock.mock.calls[0]?.[1].payload;
    expect(payload).toMatchObject({
      origin: "human",
      originalTransactionId: null,
    });
  });

  it("replays a missing phase against the current project with base version -1", async () => {
    selectQueue.push([{ ...phase, version: 0 }], []);

    const result = await patchPhaseAggregate({
      phaseId: "phase-1",
      baseVersion: 8,
      detailOverrides: [],
      contextMode: null,
      replay: { origin: "redo", originalTransactionId: "original-2" },
    });

    expect(invokeMock).toHaveBeenCalledOnce();
    expect(invokeMock.mock.calls[0]?.[1].payload).toMatchObject({
      projectId: "project-1",
      baseVersion: -1,
      contextModeOverride: null,
      origin: "redo",
    });
    expect(result.phase.version).toBe(0);
  });

  it("keeps the existing missing-phase error without replay", async () => {
    selectQueue.push([]);

    await expect(
      patchPhaseAggregate({
        phaseId: "phase-1",
        baseVersion: 0,
        detailOverrides: [],
      }),
    ).rejects.toThrow("Phase 'phase-1' not found");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("does not fail when the native receipt has no transaction id", async () => {
    invokeMock.mockResolvedValueOnce(undefined);
    selectQueue.push(
      [phase],
      [{ projectId: "project-1" }],
      [{ ...phase, version: 5 }],
      [],
    );

    await expect(
      patchPhaseAggregate({
        phaseId: "phase-1",
        baseVersion: 4,
        detailOverrides: [],
      }),
    ).resolves.toMatchObject({ phase: { version: 5 }, overrides: [] });
  });
});
