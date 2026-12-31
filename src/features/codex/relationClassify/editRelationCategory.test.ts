import { beforeEach, expect, it, vi } from "vitest";
import { editRelationCategory } from "./editRelationCategory";

const io = vi.hoisted(() => ({
  project: "p",
  revision: 1,
  workspaceOpenRevision: 1,
  workspaceSwitchInProgress: false,
  read: vi.fn(),
  write: vi.fn(),
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => io.project,
  getProjectRevision: () => io.revision,
}));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: { getState: () => io },
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelations: io.read,
  setCodexRelationCategories: io.write,
}));
const expected = { category: "家族", source: "human", name: "姉妹" } as const;
const row = {
  id: "r",
  label: "姉妹",
  category: "家族",
  categorySource: "human",
  version: 7,
};
beforeEach(() => {
  Object.assign(io, {
    project: "p",
    revision: 1,
    workspaceOpenRevision: 1,
    workspaceSwitchInProgress: false,
  });
  io.read.mockReset().mockResolvedValue([row]);
  io.write.mockReset().mockResolvedValue({ appliedIds: ["r"], skippedIds: [] });
});

it.each([
  ["分類", { category: "親族" }],
  ["付けた人", { categorySource: "ai" }],
  ["関係名", { label: "兄弟" }],
] as const)("作者の編集の照合：%s", async (_, patch) => {
  io.read.mockResolvedValueOnce([{ ...row, ...patch }]);
  await expect(
    editRelationCategory("p", "r", "親友", expected),
  ).rejects.toThrow();
  expect(io.write).not.toHaveBeenCalled();
});

it.each([
  ["作品", { project: "別" }],
  ["作品の版", { revision: 2 }],
  ["作業場の切替", { workspaceSwitchInProgress: true }],
  ["作業場の版", { workspaceOpenRevision: 2 }],
] as const)("作者の編集の範囲：%s", async (_, patch) => {
  io.read.mockImplementationOnce(async () => {
    Object.assign(io, patch);
    return [row];
  });
  await expect(
    editRelationCategory("p", "r", "親友", expected),
  ).rejects.toThrow();
  expect(io.write).not.toHaveBeenCalled();
});

it("作者の編集の照合：適用した関係", async () => {
  io.write.mockResolvedValueOnce({ appliedIds: [], skippedIds: ["r"] });
  await expect(
    editRelationCategory("p", "r", "親友", expected),
  ).rejects.toThrow();
  expect(io.write).toHaveBeenCalledExactlyOnceWith("p", "human", [
    { id: "r", category: "親友", baseVersion: 7 },
  ]);
});

it("作者の編集の照合：分類と付けた人", async () => {
  await editRelationCategory("p", "r", "親友", {
    category: "家族",
    source: "human",
  });
  expect(io.write).toHaveBeenCalledExactlyOnceWith("p", "human", [
    { id: "r", category: "親友", baseVersion: 7 },
  ]);
});
