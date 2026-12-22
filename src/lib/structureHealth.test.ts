import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import {
  NARRATIVE_STRUCTURE_HEALTH_LIST_COMMAND,
  readStructureHealthList,
  STRUCTURE_HEALTH_LIST_PAGE_SIZE,
} from "./structureHealth";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);
const findingId = "a".repeat(64);

const finding = {
  findingId,
  kind: "ambiguous-identity",
  subjectKind: "entry",
  subjectId: "entry-1",
  otherRuleId: null,
  state: "active",
  version: 2,
  disposition: null,
  snoozedUntilMs: null,
  relatedEntryIds: ["entry-1", "entry-2"],
};

const list = {
  lineage: "snapshot-1",
  uncheckedEntryCount: 0,
  relatedComplete: true,
  unrecordedCount: 0,
  findings: [finding],
  nextCursor: null,
};

beforeEach(() => {
  invokeMock.mockReset();
});

describe("readStructureHealthList", () => {
  it("sends the fixed page size and omits an absent after cursor", async () => {
    invokeMock.mockResolvedValue(list);

    await expect(
      readStructureHealthList({ projectId: "project-1" }),
    ).resolves.toEqual(list);

    expect(STRUCTURE_HEALTH_LIST_PAGE_SIZE).toBe(200);
    // 契約は { payload } の形の引数だけを受け取る（平らな形は main で拒まれる）。
    expect(invokeMock).toHaveBeenCalledExactlyOnceWith(
      NARRATIVE_STRUCTURE_HEALTH_LIST_COMMAND,
      { payload: { projectId: "project-1", limit: 200 } },
    );
  });

  it("omits a null after cursor and includes a provided cursor", async () => {
    invokeMock.mockResolvedValue(list);

    await readStructureHealthList({ projectId: "project-1", after: null });
    expect(invokeMock).toHaveBeenLastCalledWith(
      NARRATIVE_STRUCTURE_HEALTH_LIST_COMMAND,
      { payload: { projectId: "project-1", limit: 200 } },
    );

    await readStructureHealthList({
      projectId: "project-1",
      after: "b".repeat(64),
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      NARRATIVE_STRUCTURE_HEALTH_LIST_COMMAND,
      {
        payload: {
          projectId: "project-1",
          limit: 200,
          after: "b".repeat(64),
        },
      },
    );
  });

  it.each(["snoozed", "confirmed", "dismissed", null] as const)(
    "accepts disposition %s",
    async (disposition) => {
      invokeMock.mockResolvedValue({
        ...list,
        findings: [{ ...finding, disposition }],
      });

      await expect(
        readStructureHealthList({ projectId: "project-1" }),
      ).resolves.toMatchObject({ findings: [{ disposition }] });
    },
  );

  it("rejects a disposition outside the response contract", async () => {
    invokeMock.mockResolvedValue({
      ...list,
      findings: [{ ...finding, disposition: "waiting" }],
    });

    await expect(
      readStructureHealthList({ projectId: "project-1" }),
    ).rejects.toThrow("Could not read structure health list.");
  });

  it.each([
    null,
    { ...list, findings: "not-an-array" },
    { ...list, relatedComplete: 1 },
    { ...list, findings: [{ ...finding, findingId: "bad-id" }] },
    { ...list, findings: [{ ...finding, relatedEntryIds: ["entry-1", 2] }] },
    { ...list, nextCursor: 4 },
  ])(
    "rejects malformed response shapes without echoing values",
    async (raw) => {
      invokeMock.mockResolvedValue(raw);

      await expect(
        readStructureHealthList({ projectId: "project-1" }),
      ).rejects.toThrow("Could not read structure health list.");
    },
  );

  it("replaces invoke errors with a fixed message that omits the finding id and source value", async () => {
    const sourceValue = `secret-${findingId}`;
    invokeMock.mockRejectedValue(new Error(sourceValue));

    const error = await readStructureHealthList({
      projectId: "project-1",
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Could not read structure health list.",
    );
    expect((error as Error).message).not.toContain(findingId);
    expect((error as Error).message).not.toContain(sourceValue);
  });
});
