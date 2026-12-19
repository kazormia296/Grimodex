import { beforeEach, describe, expect, it, vi } from "vitest";

const readStructureHealthListMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/structureHealth", () => ({
  readStructureHealthList: readStructureHealthListMock,
}));

import { readStructureHealthListPage } from "./structureHealthList";

describe("readStructureHealthListPage", () => {
  beforeEach(() => {
    readStructureHealthListMock.mockReset();
  });

  it("passes the project id and after cursor directly to the wrapper", async () => {
    const result = { findings: [] };
    readStructureHealthListMock.mockResolvedValue(result);

    await expect(
      readStructureHealthListPage("project-1", "a".repeat(64)),
    ).resolves.toBe(result);
    expect(readStructureHealthListMock).toHaveBeenCalledExactlyOnceWith({
      projectId: "project-1",
      after: "a".repeat(64),
    });
  });
});
