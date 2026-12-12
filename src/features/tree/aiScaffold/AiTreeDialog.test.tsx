// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { fetchProjectContext } from "@/features/project/contextAtoms";
import { useWorkspaceStore } from "@/features/workspace/store";
import { generateAiTreePlan } from "./generate";
import { AiTreeDialog } from "./AiTreeDialog";
import { runAiTreeGeneration } from "./runAiTreeGeneration";
import type { AiTreePlan } from "./types";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  push: vi.fn(),
  reload: vi.fn(),
  nodes: [] as unknown[],
}));
vi.mock("@/lib/tauri", () => ({ invoke: h.invoke }));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  isAiFeatureBlockedByPolicy: () => false,
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock(
  "@/features/project/projectStore",
  () => import("@/application/project/currentProjectAuthority"),
);
vi.mock("@/features/project/contextAtoms", () => ({
  fetchProjectContext: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: { getState: () => ({ settings: { model: "m" } }) },
}));
vi.mock("../treeStore", () => ({
  useTreeStore: {
    getState: () => ({ nodes: h.nodes, reloadTreeOrThrow: h.reload }),
  },
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: { getState: () => ({ push: h.push }) },
}));
vi.mock("./generate", async (original) => ({
  ...(await original<typeof import("./generate")>()),
  generateAiTreePlan: vi.fn(),
}));

const input = {
  mode: "scaffold" as const,
  rootRef: null,
  instruction: "章立て",
  withSynopsis: true,
};
const plan: AiTreePlan = {
  kind: "scaffold",
  ops: [
    {
      op: "create",
      tempId: "tmp:f",
      parentRef: null,
      nodeType: "folder",
      title: "F",
    },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  publishCurrentProjectId("p");
  useWorkspaceStore.setState({ activeWorkspacePath: "/workspace" });
  h.nodes = [];
  vi.mocked(generateAiTreePlan).mockResolvedValue(plan);
  h.invoke.mockImplementation(async (_, { payload }) => ({
    versions: [
      ...payload.creates.map(({ id }: { id: string }) => ({ id, version: 1 })),
      ...payload.updates.map(
        ({ id, baseVersion }: { id: string; baseVersion: number }) => ({
          id,
          version: baseVersion + 1,
        }),
      ),
    ],
    changeEventUid: payload.requestId,
    maintenanceTransactionId: "tx",
    undoJournalId: "journal",
  }));
});

async function loseResponse() {
  h.invoke.mockRejectedValueOnce(new Error("no response"));
  await expect(runAiTreeGeneration(input)).rejects.toThrow("no response");
  expect(h.push).not.toHaveBeenCalled();
  return h.invoke.mock.calls[0][1].payload;
}

it("再押下は再生成せず同じ要求と作成 ID で受領と undo を回収する", async () => {
  const first = await loseResponse();
  const result = await runAiTreeGeneration(input);
  expect(generateAiTreePlan).toHaveBeenCalledTimes(1);
  expect(fetchProjectContext).toHaveBeenCalledTimes(1);
  expect(h.invoke.mock.calls[1]).toEqual([
    "ai_tree_dialog_apply",
    { payload: first },
  ]);
  expect(result.createdIds).toEqual([first.creates[0].id]);
  expect(result.undoId).toBe("journal");
  expect(h.reload).toHaveBeenCalledTimes(1);
  expect(h.push).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ undo: expect.any(Function) }),
  );
  await runAiTreeGeneration(input);
  expect(generateAiTreePlan).toHaveBeenCalledTimes(2);
});

it("再送の確定失敗後は新規生成する", async () => {
  const first = await loseResponse();
  h.invoke.mockRejectedValueOnce({ outcome: "failed" });
  await expect(runAiTreeGeneration(input)).rejects.toMatchObject({
    outcome: "failed",
  });
  await runAiTreeGeneration(input);
  expect(generateAiTreePlan).toHaveBeenCalledTimes(2);
  expect(h.invoke.mock.calls[1][1].payload).toEqual(first);
  expect(h.invoke.mock.calls[2][1].payload.requestId).not.toBe(first.requestId);
});

it.each(["instruction", "projectId"])(
  "%s が異なれば新規生成する",
  async (field) => {
    const first = await loseResponse();
    if (field === "projectId") publishCurrentProjectId("p2");
    await runAiTreeGeneration(
      field === "instruction" ? { ...input, instruction: "別案" } : input,
    );
    expect(generateAiTreePlan).toHaveBeenCalledTimes(2);
    expect(h.invoke.mock.calls[1][1].payload.requestId).not.toBe(
      first.requestId,
    );
    publishCurrentProjectId("p");
    await runAiTreeGeneration(input);
    expect(h.invoke.mock.calls[2][1].payload).toEqual(first);
  },
);

it("未確定がなければ一度で生成と適用が完了する", async () => {
  await expect(runAiTreeGeneration(input)).resolves.toMatchObject({
    undoId: "journal",
  });
  expect(generateAiTreePlan).toHaveBeenCalledTimes(1);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.push).toHaveBeenCalledTimes(1);
});

const reorganize = { ...input, mode: "reorganize" as const, rootRef: "F" };
const rename = { op: "rename", nodeId: "x", title: "X" } as const;
const move = { op: "move", nodeId: "x", newParentRef: "F" } as const;

function tree(parentId: string, version = 1) {
  const common = { projectId: "p", version: 1, title: "scene" };
  return [
    { ...common, id: "F", nodeType: "folder", parentId: null, sortOrder: "a0" },
    { ...common, id: "G", nodeType: "folder", parentId: null, sortOrder: "a1" },
    {
      ...common,
      id: "x",
      nodeType: "scene",
      parentId,
      sortOrder: "a0",
      version,
    },
    { ...common, id: "y", nodeType: "scene", parentId: "F", sortOrder: "a1" },
  ];
}

it.each<[string, AiTreePlan["ops"], string, string]>([
  ["rename", [rename], "F", "G"],
  ["move", [move], "F", "G"],
  ["有効な対象を含む計画全体", [{ ...rename, nodeId: "y" }, rename], "F", "G"],
  ["生成時に範囲外だった対象", [rename], "G", "F"],
])("生成待ち中の移動で %s を書込み前に拒否する", async (_, ops, from, to) => {
  h.nodes = tree(from);
  vi.mocked(generateAiTreePlan).mockImplementationOnce(async () => {
    h.nodes = tree(to, 2);
    return { kind: "reorganize", ops };
  });
  await expect(runAiTreeGeneration(reorganize)).rejects.toMatchObject({
    errors: [{ code: "out_of_scope", opIndex: ops.length - 1 }],
  });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.push).not.toHaveBeenCalled();
});

it("配下に残った対象は改名・移動できる", async () => {
  h.nodes = tree("F");
  vi.mocked(generateAiTreePlan).mockResolvedValueOnce({
    kind: "reorganize",
    ops: [rename, move],
  });
  await expect(runAiTreeGeneration(reorganize)).resolves.toMatchObject({
    renamedIds: ["x"],
    movedIds: ["x"],
  });
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it("未確定後に対象が範囲外に移っても初回の版と配置で再送する", async () => {
  h.nodes = tree("F");
  vi.mocked(generateAiTreePlan).mockResolvedValue({
    kind: "reorganize",
    ops: [move],
  });
  h.invoke.mockRejectedValueOnce(new Error("no response"));
  await expect(runAiTreeGeneration(reorganize)).rejects.toThrow("no response");
  h.nodes = tree("G", 3);
  await expect(runAiTreeGeneration(reorganize)).resolves.toMatchObject({
    undoId: "journal",
  });
  expect(generateAiTreePlan).toHaveBeenCalledTimes(1);
  expect(h.invoke.mock.calls[1]).toEqual(h.invoke.mock.calls[0]);
  expect(h.push).toHaveBeenCalledTimes(1);
});

it("AiTreeDialog の生成ボタンを再度押すと同じ要求で完了する", async () => {
  const onClose = vi.fn();
  h.invoke.mockRejectedValueOnce(new Error("no response"));
  render(
    <AiTreeDialog open onClose={onClose} mode="scaffold" rootRef={null} />,
  );
  const button = screen.getByRole("button", {
    name: /^(生成|aiTree\.generate)$/,
  });
  fireEvent.click(button);
  await waitFor(() => {
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(button.hasAttribute("disabled")).toBe(false);
  });
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(generateAiTreePlan).toHaveBeenCalledTimes(1);
  expect(h.invoke.mock.calls[1]).toEqual(h.invoke.mock.calls[0]);
});
