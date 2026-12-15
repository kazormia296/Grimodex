// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { agentApplyTreePlan } from "@/features/agent-writes/tree";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { generateAiTreePlan } from "./generate";
import { AiTreeDialog } from "./AiTreeDialog";
import { runAiTreeGeneration } from "./runAiTreeGeneration";
import type { AiTreePlan } from "./types";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  get past() {
    return useGlobalHistoryStore.getState().past;
  },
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
vi.mock("../api", () => ({ listNodes: async () => h.nodes }));
vi.mock("../treeStore", () => ({
  useTreeStore: {
    getState: () => ({ nodes: h.nodes, reloadTreeOrThrow: h.reload }),
  },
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
  useGlobalHistoryStore.getState().clear();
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

it("未確定がなければ一度で生成と適用が完了する", async () => {
  await expect(runAiTreeGeneration(input)).resolves.toMatchObject({
    undoId: "journal",
  });
  expect(generateAiTreePlan).toHaveBeenCalledTimes(1);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.past).toHaveLength(1);
});

it("agent-writes の入口でも再読込中の undo を止め、agent 用の結果を返す", async () => {
  const history = useGlobalHistoryStore.getState();
  const undo = vi.fn(async () => {});
  history.push({ kind: "scenes", label: "先行編集", undo, redo: vi.fn() });
  h.reload.mockImplementationOnce(() => history.undo());
  await expect(agentApplyTreePlan(plan)).resolves.toMatchObject({
    undoId: "journal",
  });
  expect(h.invoke).toHaveBeenCalledExactlyOnceWith(
    "ai_tree_plan_apply",
    expect.anything(),
  );
  expect(h.reload).toHaveBeenCalledOnce();
  expect(undo).not.toHaveBeenCalled();
  expect(h.past).toHaveLength(2);
});

it("生成結果を待つ間は undo と redo が動く", async () => {
  const history = useGlobalHistoryStore.getState();
  const undo = vi.fn(async () => {});
  const redo = vi.fn(async () => {});
  history.push({ kind: "scenes", label: "先行編集", undo, redo });
  let finish!: (value: AiTreePlan) => void;
  const generating = new Promise<AiTreePlan>((resolve) => {
    finish = resolve;
  });
  vi.mocked(generateAiTreePlan).mockReturnValueOnce(generating);
  const pending = runAiTreeGeneration(input);
  await waitFor(() => expect(generateAiTreePlan).toHaveBeenCalledOnce());
  await history.undo();
  await history.redo();
  expect(undo).toHaveBeenCalledOnce();
  expect(redo).toHaveBeenCalledOnce();
  expect(h.invoke).not.toHaveBeenCalled();
  finish(plan);
  await expect(pending).resolves.toMatchObject({ undoId: "journal" });
  expect(h.past).toHaveLength(2);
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
  expect(h.past).toHaveLength(0);
});

function treeWithNote(contextMode: string) {
  return tree("F").map((node) =>
    node.id === "x" ? { ...node, nodeType: "note", contextMode } : node,
  );
}

it.each<[string, AiTreePlan["ops"], string | null]>([
  ["rename", [rename], "F"],
  ["move", [{ ...move, newParentRef: "G" }], null],
  ["有効な対象を含む計画全体", [{ ...rename, nodeId: "y" }, move], "F"],
])(
  "生成待ち中にメモが hidden になったら %s を拒否する",
  async (_, ops, rootRef) => {
    h.nodes = treeWithNote("mentioned");
    vi.mocked(generateAiTreePlan).mockImplementationOnce(
      async ({ outline }) => {
        expect(outline.map((node) => node.id)).toContain("x");
        h.nodes = treeWithNote("hidden");
        return { kind: "reorganize", ops };
      },
    );
    await expect(
      runAiTreeGeneration({ ...reorganize, rootRef }),
    ).rejects.toMatchObject({
      errors: [{ code: "out_of_scope", opIndex: ops.length - 1 }],
    });
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.past).toHaveLength(0);
  },
);

it("生成時に hidden だったメモを表示に戻しても編集対象に加えない", async () => {
  h.nodes = treeWithNote("hidden");
  vi.mocked(generateAiTreePlan).mockImplementationOnce(async () => {
    h.nodes = treeWithNote("mentioned");
    return { kind: "reorganize", ops: [rename] };
  });
  await expect(runAiTreeGeneration(reorganize)).rejects.toMatchObject({
    errors: [{ code: "out_of_scope" }],
  });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.past).toHaveLength(0);
});

it("suppress のメモは編集でき、hidden の兄弟は配置の基準に残る", async () => {
  h.nodes = [
    ...treeWithNote("suppress"),
    {
      id: "z",
      nodeType: "note",
      projectId: "p",
      parentId: "F",
      sortOrder: "a2",
      contextMode: "hidden",
    },
  ];
  vi.mocked(generateAiTreePlan).mockResolvedValueOnce({
    kind: "reorganize",
    ops: [rename, { ...move, pos: { afterRef: "z" } }],
  });
  await expect(runAiTreeGeneration(reorganize)).resolves.toMatchObject({
    renamedIds: ["x"],
    movedIds: ["x"],
  });
  const [update] = h.invoke.mock.calls[0][1].payload.updates;
  expect(update.placement.sortOrder).toBe("a3");
});

it("agent の編集範囲にダイアログの hidden 除外を適用しない", async () => {
  h.nodes = treeWithNote("hidden");
  await expect(
    agentApplyTreePlan({ kind: "reorganize", ops: [rename] }),
  ).resolves.toMatchObject({ renamedIds: ["x"] });
  expect(h.invoke).toHaveBeenCalledExactlyOnceWith(
    "ai_tree_plan_apply",
    expect.anything(),
  );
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

it("応答が返らないエラーの後に生成ボタンを再度押すと新しい計画を生成し、新しい requestId で適用する", async () => {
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
  expect(h.past).toHaveLength(0);
  fireEvent.click(button);
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(generateAiTreePlan).toHaveBeenCalledTimes(2);
  expect(h.invoke).toHaveBeenCalledTimes(2);
  const [[, first], [command, second]] = h.invoke.mock.calls;
  expect(command).toBe("ai_tree_dialog_apply");
  expect(second.payload.requestId).toEqual(expect.any(String));
  expect(second.payload.requestId).not.toBe(first.payload.requestId);
  expect(h.past).toHaveLength(1);
});
