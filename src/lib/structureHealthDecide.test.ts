import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import {
  decideStructureHealthFinding,
  NARRATIVE_STRUCTURE_HEALTH_DECIDE_COMMAND,
  type StructureHealthDecideInput,
} from "./structureHealth";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);
const FINDING_ID = "a".repeat(64);
const FAILURE = "Could not record the structure health decision.";

const base: StructureHealthDecideInput = {
  projectId: "project-1",
  findingId: FINDING_ID,
  expectedVersion: 3,
  expectedLineage: "lineage-1",
  decision: "confirm",
};

const SIX_KEYS_PLUS_ORIGIN = [
  "decision",
  "expectedLineage",
  "expectedVersion",
  "findingId",
  "origin",
  "projectId",
];

beforeEach(() => {
  invokeMock.mockReset();
});

describe("decideStructureHealthFinding の送る形", () => {
  it("uses the decide command and sends the payload with exactly the six decision fields and the human origin", async () => {
    invokeMock.mockResolvedValue({ outcome: "applied", version: 4 });

    await decideStructureHealthFinding(base);

    expect(NARRATIVE_STRUCTURE_HEALTH_DECIDE_COMMAND).toBe(
      "narrative_structure_health_decide",
    );
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [command, args] = invokeMock.mock.calls[0] ?? [];
    expect(command).toBe("narrative_structure_health_decide");
    const payload = (args as { payload: Record<string, unknown> }).payload;
    expect(Object.keys(payload).sort()).toEqual(SIX_KEYS_PLUS_ORIGIN);
    expect(payload).toEqual({
      projectId: "project-1",
      findingId: FINDING_ID,
      expectedVersion: 3,
      expectedLineage: "lineage-1",
      decision: "confirm",
      origin: "human",
    });
  });

  it("sends untilMs only for a snooze", async () => {
    invokeMock.mockResolvedValue({ outcome: "applied", version: 4 });

    await decideStructureHealthFinding({
      ...base,
      decision: "snooze",
      untilMs: 1_800_000_000_000,
    });

    const payload = (
      invokeMock.mock.calls[0]?.[1] as { payload: Record<string, unknown> }
    ).payload;
    expect(payload.untilMs).toBe(1_800_000_000_000);
    expect(Object.keys(payload).sort()).toEqual(
      [...SIX_KEYS_PLUS_ORIGIN, "untilMs"].sort(),
    );
  });

  it.each(["dismiss", "reopen"] as const)(
    "refuses a %s that carries a deadline, and sends nothing",
    async (decision) => {
      await expect(
        decideStructureHealthFinding({
          ...base,
          decision,
          untilMs: 1_800_000_000_000,
        }),
      ).rejects.toThrow(FAILURE);
      expect(invokeMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an uppercase finding id", { findingId: "A".repeat(64) }],
    ["a short finding id", { findingId: "a".repeat(63) }],
    ["a negative version", { expectedVersion: -1 }],
    ["a fractional version", { expectedVersion: 1.5 }],
    ["an empty lineage", { expectedLineage: "" }],
    ["an empty project", { projectId: "" }],
    ["an unknown decision", { decision: "archive" as never }],
  ])("refuses %s before it is sent", async (_label, patch) => {
    await expect(
      decideStructureHealthFinding({ ...base, ...patch }),
    ).rejects.toThrow(FAILURE);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each([
    ["zero", 0],
    ["negative", -5],
    ["not a number", Number.NaN],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
  ])("refuses a snooze whose deadline is %s", async (_label, untilMs) => {
    await expect(
      decideStructureHealthFinding({ ...base, decision: "snooze", untilMs }),
    ).rejects.toThrow(FAILURE);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("refuses a snooze without a deadline", async () => {
    await expect(
      decideStructureHealthFinding({ ...base, decision: "snooze" }),
    ).rejects.toThrow(FAILURE);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("decideStructureHealthFinding の結果", () => {
  it.each([
    [
      { outcome: "applied", version: 8 },
      { outcome: "applied", version: 8 },
    ],
    [{ outcome: "unchanged" }, { outcome: "unchanged" }],
    [{ outcome: "stale" }, { outcome: "stale" }],
  ])("returns only the outcome fields of %j", async (raw, expected) => {
    invokeMock.mockResolvedValue(raw);
    await expect(decideStructureHealthFinding(base)).resolves.toEqual(expected);
  });

  it("drops any extra field from the native answer, so no display text or match value passes through", async () => {
    invokeMock.mockResolvedValue({
      outcome: "stale",
      title: "private entry name",
      matchValue: "private alias",
    });

    const result = await decideStructureHealthFinding(base);

    expect(result).toStrictEqual({ outcome: "stale" });
  });

  it.each([
    ["a missing outcome", { version: 4 }],
    ["an unknown outcome", { outcome: "deleted" }],
    ["an applied answer without a version", { outcome: "applied" }],
    [
      "an applied answer with a bad version",
      { outcome: "applied", version: -1 },
    ],
    ["a non-object answer", "applied"],
    ["no answer", undefined],
  ])("rejects %s with the fixed message", async (_label, raw) => {
    invokeMock.mockResolvedValue(raw);
    await expect(decideStructureHealthFinding(base)).rejects.toThrow(FAILURE);
  });

  it("replaces an invoke error with the fixed message, which omits the finding id and any source value", async () => {
    invokeMock.mockRejectedValue(
      new Error(`stale ${FINDING_ID} private entry name`),
    );

    const error = await decideStructureHealthFinding(base).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(FAILURE);
    expect((error as Error).message).not.toContain(FINDING_ID);
    expect((error as Error).message).not.toContain("private entry name");
  });
});
