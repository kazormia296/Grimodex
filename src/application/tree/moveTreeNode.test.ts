import { describe, expect, it, vi } from "vitest";
import { moveTreeNode, type MoveTreeNodePorts } from "./moveTreeNode";
import type { TreeNodeData } from "@/features/tree/treeStore";
import type { HistoryCommand } from "@/store/globalHistoryStore";
import { cmpKeys, generateKeyBetween } from "@/features/tree/fractionalIndex";

function node(id: string, sortOrder: string): TreeNodeData {
  return {
    id,
    projectId: "project-a",
    parentId: null,
    nodeType: "scene",
    title: id,
    synopsis: null,
    intent: null,
    sortOrder,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function harness(nodes: TreeNodeData[]): MoveTreeNodePorts & {
  currentNodes: TreeNodeData[];
  history: HistoryCommand[];
} {
  const state = { nodes: [...nodes] };
  const history: HistoryCommand[] = [];
  return {
    get currentNodes() {
      return state.nodes;
    },
    history,
    tryAcquireNavigationAuthority: () => ({ release: vi.fn() }),
    getNodes: () => state.nodes,
    applyNodes: (next) => {
      state.nodes = next;
    },
    persist: vi.fn().mockResolvedValue(undefined),
    recomputeSceneOrder: vi.fn(),
    isReplaying: () => false,
    pushHistory: (command) => history.push(command),
    recordChange: vi.fn(),
    movedLabel: "moved",
  };
}

describe("moveTreeNode", () => {
  it("applies an optimistic move and preserves undo/redo ordering", async () => {
    const ports = harness([node("a", "a0"), node("b", "a1")]);

    await moveTreeNode("b", null, null, ports);

    expect(
      cmpKeys(
        ports.currentNodes.find((entry) => entry.id === "b")!.sortOrder,
        "a0",
      ),
    ).toBe(-1);
    expect(ports.history).toHaveLength(1);
    expect(ports.history[0]).toMatchObject({
      kind: "scenes",
      entityId: "b",
    });
    await ports.history[0]!.undo();
    expect(
      ports.currentNodes.find((entry) => entry.id === "b")?.sortOrder,
    ).toBe("a1");
    await ports.history[0]!.redo();
    expect(
      cmpKeys(
        ports.currentNodes.find((entry) => entry.id === "b")!.sortOrder,
        "a0",
      ),
    ).toBe(-1);
  });

  // 保存側は、希望する値が同じ親で使われていれば、次に大きい値との間の値で保存する。
  // store は保存された値を並びに使う。
  it.each([
    ["z", ["a", "m", "z", "tail", "next"]],
    ["a", ["z", "m", "a", "tail", "next"]],
    ["m", ["z", "a", "m", "tail", "next"]],
    ["tail", ["z", "a", "m", "tail", "next"]],
  ])("orders %s as stored after move, undo and redo", async (id, undone) => {
    const initial = [
      node("z", "a1"),
      node("a", "a1"),
      node("m", "a1"),
      node("tail", "a1V"),
      node("next", "a2"),
    ];
    const ports = harness(initial);
    const saved = new Map(initial.map((entry) => [entry.id, entry.sortOrder]));
    vi.mocked(ports.persist).mockImplementation(async (target, patch) => {
      const used = [...saved]
        .filter(([other]) => other !== target)
        .map(([, key]) => key)
        .sort(cmpKeys);
      const wanted = patch.sortOrder;
      const next = used.find((key) => cmpKeys(key, wanted) > 0) ?? null;
      const sortOrder = used.includes(wanted)
        ? generateKeyBetween(wanted, next)
        : wanted;
      saved.set(target, sortOrder);
      return { sortOrder };
    });
    const order = () =>
      [...ports.currentNodes]
        .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder))
        .map((entry) => entry.id);
    const storedOrder = () =>
      [...saved].sort((a, b) => cmpKeys(a[1], b[1])).map(([key]) => key);
    const shown = () =>
      ports.currentNodes.find((entry) => entry.id === id)!.sortOrder;
    const original = order();
    await moveTreeNode(id, null, undefined, ports);
    const moved = order();
    expect(moved).toEqual([...original.filter((item) => item !== id), id]);
    expect(storedOrder()).toEqual(moved);
    await ports.history[0]!.undo();
    expect(storedOrder()).toEqual(undone);
    expect(order()).toEqual(undone);
    expect(shown()).toBe(saved.get(id));
    await ports.history[0]!.redo();
    expect(order()).toEqual(moved);
    expect(storedOrder()).toEqual(moved);
    expect(shown()).toBe(saved.get(id));
  });

  it("passes null parent ids through to persistence", async () => {
    const ports = harness([{ ...node("a", "a0"), parentId: "folder" }]);

    await moveTreeNode("a", null, undefined, ports);

    expect(ports.persist).toHaveBeenCalledWith(
      "a",
      expect.objectContaining({ parentId: null }),
    );
  });

  it("does not apply an optimistic topology change without navigation authority", async () => {
    const ports = harness([node("a", "a0"), node("b", "a1")]);
    ports.tryAcquireNavigationAuthority = () => null;

    await moveTreeNode("b", null, null, ports);

    expect(ports.persist).not.toHaveBeenCalled();
    expect(
      ports.currentNodes.find((entry) => entry.id === "b")?.sortOrder,
    ).toBe("a1");
  });
});
