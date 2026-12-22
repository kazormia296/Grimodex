import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// L1: runtime policy gate lives at the top of runAiTreeGeneration, independent of
// the React dialog. These tests drive it directly via a mocked policyGuard.
const h = vi.hoisted(() => ({
  blocked: new Set<string>(),
  nodes: [] as TreeNodeData[],
}));

vi.mock("@/features/ai-policy/policyGuard", () => ({
  isAiFeatureBlockedByPolicy: (f: string) => h.blocked.has(f),
}));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "proj-1",
}));
vi.mock("@/features/project/contextAtoms", () => ({
  fetchProjectContext: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: { getState: () => ({ settings: { model: "m" } }) },
}));
vi.mock("../api", () => ({
  listNodes: async () =>
    h.nodes.map((n) =>
      n.id === "saved-hidden" ? { ...n, contextMode: "hidden" } : n,
    ),
}));
vi.mock("../treeStore", () => ({
  useTreeStore: {
    getState: () => ({ nodes: h.nodes, reloadTreeOrThrow: vi.fn() }),
  },
}));

import { runAiTreeGeneration } from "./runAiTreeGeneration";
import { invoke } from "@/lib/tauri";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { useWorkspaceStore } from "@/features/workspace/store";
import type { TreeNodeData } from "../treeStore";
import * as generate from "./generate";
import * as apply from "./applyPlan";

beforeEach(() => {
  h.blocked.clear();
  h.nodes = [];
  vi.mocked(invoke).mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runAiTreeGeneration — runtime policy gate (L1 / double-gate #11)", () => {
  it("throws and never calls invoke when structureWrite is blocked", async () => {
    h.blocked = new Set(["structureWrite"]);
    await expect(
      runAiTreeGeneration({
        mode: "scaffold",
        rootRef: null,
        instruction: "x",
        withSynopsis: false,
      }),
    ).rejects.toThrow(/structureWrite/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("requires bodyWrite too when withSynopsis (structureWrite allowed, bodyWrite blocked)", async () => {
    h.blocked = new Set(["bodyWrite"]);
    await expect(
      runAiTreeGeneration({
        mode: "scaffold",
        rootRef: null,
        instruction: "x",
        withSynopsis: true,
      }),
    ).rejects.toThrow(/bodyWrite/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("does NOT block on bodyWrite when withSynopsis is false", async () => {
    h.blocked = new Set(["bodyWrite"]);
    // bodyWrite off but no synopsis requested -> the gate must NOT reject for bodyWrite;
    // it proceeds past the gate (and fails later inside generate, which is fine here).
    await expect(
      runAiTreeGeneration({
        mode: "scaffold",
        rootRef: null,
        instruction: "x",
        withSynopsis: false,
      }),
    ).rejects.not.toThrow(/policy is disabled/);
  });
});

it("excludes hidden notes from generation and editing and rejects their rename", async () => {
  vi.spyOn(useWorkspaceStore, "getState").mockReturnValue({
    ...useWorkspaceStore.getState(),
    activeWorkspacePath: "dummy-workspace",
  });
  const folder = makeNodeData({
    id: "dummy-folder",
    nodeType: "folder",
    projectId: "proj-1",
  });
  const note = makeNodeData({
    id: "dummy-private",
    nodeType: "note",
    projectId: folder.projectId,
    parentId: folder.id,
    contextMode: "hidden",
  });
  const manual = {
    ...note,
    id: "dummy-manual",
    contextMode: "suppress",
    sortOrder: "a1",
  };
  h.nodes = [
    folder,
    note,
    manual,
    { ...note, id: "unknown", contextMode: "unknown" },
    { ...manual, id: "saved-hidden" },
  ];
  const generatePlan = vi
    .spyOn(generate, "generateAiTreePlan")
    .mockResolvedValue({
      kind: "reorganize",
      ops: [{ op: "rename", nodeId: note.id, title: "dummy-new" }],
    });
  const applyPlan = vi.spyOn(apply, "applyAiTreeDialogPlan");

  await expect(
    runAiTreeGeneration({
      mode: "reorganize",
      rootRef: folder.id,
      instruction: "dummy",
      withSynopsis: false,
    }),
  ).rejects.toMatchObject({ errors: [{ code: "out_of_scope" }] });
  const { outline } = generatePlan.mock.calls[0][0];
  const { scope } = applyPlan.mock.calls[0][1];
  expect(outline.map((n) => n.id)).toEqual([manual.id]);
  expect(scope.editableIds).toEqual(new Set([manual.id]));
});
