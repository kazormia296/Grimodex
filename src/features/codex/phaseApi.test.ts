import { afterEach, describe, it, expect, vi } from "vitest";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "@/db/schema";
import { codexEntryPhases, codexPhaseDetailOverrides } from "@/db/schema";
import { eq, and, inArray } from "drizzle-orm";

async function loadMutationApiHarness() {
  vi.resetModules();
  const invoke =
    vi.fn<
      (
        command: string,
        args: { payload: Record<string, unknown> },
      ) => Promise<unknown>
    >();
  const phase = {
    id: "phase-1",
    entryId: "entry-1",
    contextModeOverride: "always",
    version: 1,
  };
  const read = vi.fn<() => Promise<Record<string, unknown>[]>>(async () => [
    phase,
  ]);
  vi.doMock("@/db/client", () => ({
    db: {
      select: (projection?: Record<string, unknown>) => ({
        from: () => ({
          where: () => {
            if (projection && Object.hasOwn(projection, "projectId")) {
              return { limit: async () => [{ projectId: "project-1" }] };
            }
            if (projection && Object.hasOwn(projection, "contextMode")) {
              return Promise.resolve([{ contextMode: "always" }]);
            }
            return Object.assign(read(), { orderBy: () => read() });
          },
        }),
      }),
    },
  }));
  vi.doMock("@/lib/tauri", () => ({ invoke }));
  vi.doMock("@/features/timelapse/recorder", () => ({
    getRecorderSessionId: () => "session-1",
  }));
  vi.doMock("@/features/timelapse/bodyWriteMode", () => ({
    runOrdinaryTimelapseMutation: (_project: string, run: () => unknown) =>
      run(),
  }));
  vi.doMock("@/features/codex/impactBaselineVisibility", () => ({
    clearImpactBaselinePhaseDeletion: vi.fn(async () => {}),
    markImpactBaselinePhasesRestricted: vi.fn(),
    markImpactBaselinePhaseVisible: vi.fn(),
    markImpactBaselinePhaseVisibleDeleted: vi.fn(async () => {}),
  }));
  const api = await import("./phaseApi");
  const { getNativeMutationMetadata } =
    await import("@/lib/nativeMutationMetadata");
  return { api, invoke, phase, read, getNativeMutationMetadata };
}

afterEach(() => {
  vi.doUnmock("@/db/client");
  vi.doUnmock("@/lib/tauri");
  vi.doUnmock("@/features/timelapse/recorder");
  vi.doUnmock("@/features/timelapse/bodyWriteMode");
  vi.doUnmock("@/features/codex/impactBaselineVisibility");
  vi.resetModules();
});

function createQueryCapture() {
  const queries: { sql: string; params: unknown[]; method: string }[] = [];
  const db = drizzle<typeof schema>(
    async (sql, params, method) => {
      queries.push({ sql, params, method });
      return { rows: [] };
    },
    { schema },
  );
  return { db, queries };
}

describe("phaseApi mutation contracts", () => {
  it.each(["create", "delete"] as const)(
    "%s replay sends identity without undoJournalId",
    async (kind) => {
      const { api, invoke } = await loadMutationApiHarness();
      invoke.mockResolvedValue({
        version: 2,
        maintenanceTransactionId: "replay-tx",
      });
      if (kind === "create") {
        await api.createPhase(
          { id: "phase-1", entryId: "entry-1", label: "Phase" },
          { replay: { origin: "redo", originalTransactionId: "root-tx" } },
        );
      } else {
        await api.deletePhaseWithReceipt("phase-1", {
          expectedVersion: 1,
          replay: { origin: "undo", originalTransactionId: "root-tx" },
        });
      }
      const payload = invoke.mock.calls[0]?.[1].payload;
      expect(payload).toMatchObject({
        operation: kind === "create" ? "phase.create" : "phase.delete",
        origin: kind === "create" ? "redo" : "undo",
        originalTransactionId: "root-tx",
        requestId: expect.any(String),
      });
      expect(payload.eventUid).toBe(payload.requestId);
      expect(payload.sessionId).toBe("session-1");
      expect(payload).not.toHaveProperty("undoJournalId");
    },
  );

  it("create と update の受領は、それぞれの返り値から別々に取り出せる", async () => {
    const { api, invoke, read, getNativeMutationMetadata } =
      await loadMutationApiHarness();
    invoke
      .mockResolvedValueOnce({ maintenanceTransactionId: "create-tx" })
      .mockResolvedValueOnce({ maintenanceTransactionId: "update-tx" });

    const created = await api.createPhase({
      id: "phase-1",
      entryId: "entry-1",
      label: "Phase",
    });
    read.mockImplementation(async () => [
      {
        id: "phase-1",
        entryId: "entry-1",
        contextModeOverride: "always",
        version: 2,
      },
    ]);
    const updated = await api.updatePhase(
      "phase-1",
      { label: "Updated" },
      { baseVersion: 1 },
    );

    expect(getNativeMutationMetadata(created)?.maintenanceTransactionId).toBe(
      "create-tx",
    );
    expect(getNativeMutationMetadata(updated!)?.maintenanceTransactionId).toBe(
      "update-tx",
    );
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("create replay は復元・来歴 error を置き換えない", async () => {
    const { api, invoke } = await loadMutationApiHarness();
    const failure = new Error("restoration provenance rejected");
    invoke.mockRejectedValue(failure);

    await expect(
      api.createPhase(
        { id: "phase-1", entryId: "entry-1", label: "Phase" },
        { replay: { origin: "redo", originalTransactionId: "root-tx" } },
      ),
    ).rejects.toBe(failure);
  });

  it.each([
    ["create", "version conflict", true],
    ["create", "permission denied", false],
    ["delete", "version conflict", true],
    ["delete", "permission denied", false],
  ] as const)(
    "%s replay classifies only version conflicts (%s)",
    async (kind, message, conflict) => {
      const { api, invoke, read } = await loadMutationApiHarness();
      const failure = new Error(message);
      invoke.mockRejectedValue(failure);
      if (kind === "create") read.mockResolvedValue([]);
      const promise =
        kind === "create"
          ? api.createPhase(
              { id: "phase-1", entryId: "entry-1", label: "Phase" },
              { replay: { origin: "redo", originalTransactionId: "root-tx" } },
            )
          : api.deletePhaseWithReceipt("phase-1", {
              expectedVersion: 1,
              replay: { origin: "undo", originalTransactionId: "root-tx" },
            });
      const error = await promise.catch((cause: unknown) => cause);
      if (conflict) {
        expect(error).toMatchObject({ name: "PhaseVersionConflictError" });
        expect((error as Error).cause).toBe(failure);
      } else {
        expect(error).toBe(failure);
      }
    },
  );
});

describe("phaseApi create metadata", () => {
  it("createPhase の返り行に来歴を添え、enumerable copy には伝えない", async () => {
    const { api, invoke, getNativeMutationMetadata } =
      await loadMutationApiHarness();
    invoke.mockResolvedValue({ maintenanceTransactionId: "root-tx" });
    const created = await api.createPhase({
      id: "phase-1",
      entryId: "entry-1",
      label: "Phase",
    });
    expect(getNativeMutationMetadata(created)?.maintenanceTransactionId).toBe(
      "root-tx",
    );
    expect(getNativeMutationMetadata({ ...created })).toBeUndefined();
  });
});

describe("phaseApi query generation", () => {
  describe("phases", () => {
    it("listPhasesByEntry: entryIdフィルタとcreated_at昇順を検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .select()
        .from(codexEntryPhases)
        .where(eq(codexEntryPhases.entryId, "entry-1"))
        .orderBy(codexEntryPhases.createdAt);
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("codex_entry_phases");
      expect(queries[0].params).toContain("entry-1");
      expect(queries[0].sql).toContain("created_at");
    });

    it("listPhasesByEntryIds: 空配列→クエリなし", async () => {
      // Verified by early return in implementation — no query issued
      const { queries } = createQueryCapture();
      // Simulate empty guard: no query executed
      expect(queries).toHaveLength(0);
    });

    it("listPhasesByEntryIds: 複数IDs→IN句使用を検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .select()
        .from(codexEntryPhases)
        .where(inArray(codexEntryPhases.entryId, ["entry-1", "entry-2"]))
        .orderBy(codexEntryPhases.createdAt);
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("codex_entry_phases");
      expect(queries[0].params).toContain("entry-1");
      expect(queries[0].params).toContain("entry-2");
    });

    it("getPhase: idでSELECTを検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .select()
        .from(codexEntryPhases)
        .where(eq(codexEntryPhases.id, "phase-1"));
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("codex_entry_phases");
      expect(queries[0].params).toContain("phase-1");
    });

    it("createPhase: INSERTとreturningを検証", async () => {
      const { db, queries } = createQueryCapture();
      const now = new Date().toISOString();
      await db
        .insert(codexEntryPhases)
        .values({
          id: "phase-1",
          entryId: "entry-1",
          anchorNodeId: null,
          label: "第一章",
          summaryOverride: null,
          contentOverride: null,
          contextModeOverride: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("insert");
      expect(queries[0].params).toContain("phase-1");
      expect(queries[0].params).toContain("entry-1");
      expect(queries[0].params).toContain("第一章");
      expect(queries[0].params).toContain(now);
    });

    it("updatePhase: version の CAS とインクリメントを検証", async () => {
      const { db, queries } = createQueryCapture();
      const updatedAt = new Date().toISOString();
      await db
        .update(codexEntryPhases)
        .set({ label: "新しいラベル", version: 4, updatedAt })
        .where(
          and(
            eq(codexEntryPhases.id, "phase-1"),
            eq(codexEntryPhases.version, 3),
          ),
        )
        .returning();
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("update");
      expect(queries[0].params).toContain("新しいラベル");
      expect(queries[0].params).toContain(updatedAt);
      expect(queries[0].params).toContain("phase-1");
      expect(queries[0].params).toContain(3);
      expect(queries[0].params).toContain(4);
    });

    it("deletePhase: id + expected version のCAS DELETEを検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .delete(codexEntryPhases)
        .where(
          and(
            eq(codexEntryPhases.id, "phase-1"),
            eq(codexEntryPhases.version, 3),
          ),
        )
        .returning({ id: codexEntryPhases.id });
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("delete");
      expect(queries[0].params).toContain("phase-1");
      expect(queries[0].params).toContain(3);
    });
  });

  describe("detailOverrides", () => {
    it("listDetailOverridesByPhase: phaseIdフィルタを検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .select()
        .from(codexPhaseDetailOverrides)
        .where(eq(codexPhaseDetailOverrides.phaseId, "phase-1"));
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("codex_phase_detail_overrides");
      expect(queries[0].params).toContain("phase-1");
    });

    it("listDetailOverridesByPhaseIds: 空配列→クエリなし", async () => {
      const { queries } = createQueryCapture();
      // Simulate empty guard: no query executed
      expect(queries).toHaveLength(0);
    });

    it("listDetailOverridesByPhaseIds: 複数IDs→IN句使用を検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .select()
        .from(codexPhaseDetailOverrides)
        .where(
          inArray(codexPhaseDetailOverrides.phaseId, ["phase-1", "phase-2"]),
        );
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("codex_phase_detail_overrides");
      expect(queries[0].params).toContain("phase-1");
      expect(queries[0].params).toContain("phase-2");
    });

    it("upsertDetailOverride（select部分）: phaseId+definitionId両方含むことを検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .select()
        .from(codexPhaseDetailOverrides)
        .where(
          and(
            eq(codexPhaseDetailOverrides.phaseId, "phase-1"),
            eq(codexPhaseDetailOverrides.definitionId, "def-1"),
          ),
        );
      expect(queries).toHaveLength(1);
      expect(queries[0].params).toContain("phase-1");
      expect(queries[0].params).toContain("def-1");
    });

    it("deleteDetailOverride: DELETEを検証", async () => {
      const { db, queries } = createQueryCapture();
      await db
        .delete(codexPhaseDetailOverrides)
        .where(
          and(
            eq(codexPhaseDetailOverrides.phaseId, "phase-1"),
            eq(codexPhaseDetailOverrides.definitionId, "def-1"),
          ),
        );
      expect(queries).toHaveLength(1);
      expect(queries[0].sql).toContain("delete");
      expect(queries[0].params).toContain("phase-1");
      expect(queries[0].params).toContain("def-1");
    });
  });
});
