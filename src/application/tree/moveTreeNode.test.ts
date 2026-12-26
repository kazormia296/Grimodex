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
    persist: vi.fn().mockResolvedValue({ updatedAt: "saved" }),
    recomputeSceneOrder: vi.fn(),
    isReplaying: () => false,
    pushHistory: (command) => history.push(command),
    movedLabel: "moved",
  };
}

const fromFolder = (): TreeNodeData => ({
  ...node("from", "a0"),
  nodeType: "folder",
});

describe("moveTreeNode", () => {
  it.each([
    ["移動先の兄弟と同じ鍵", "a0"],
    ["使えない鍵", "02.md"],
  ])("取り消しで%sは書き戻さず、元の順に並べる", async (_label, old) => {
    const inParent = (id: string, sortOrder: string): TreeNodeData => ({
      ...node(id, sortOrder),
      parentId: "from",
    });
    // 使えない鍵は、移動の前にファイルと結び付いていた項目だけ採番し直す。
    const moved: TreeNodeData = {
      ...inParent("moved", old),
      ...(old === "a0" ? {} : { sourceUri: "external-root://r/02.md" }),
    };
    const before =
      old === "a0" ? inParent("first", "Zz") : inParent("first", "01.md");
    const after =
      old === "a0" ? inParent("last", "a1") : inParent("last", "03.md");
    const ports = harness([fromFolder(), before, moved, after]);
    await moveTreeNode("moved", null, undefined, ports);
    // 移動した後に、元の兄弟の鍵が付け直される。
    ports.applyNodes(
      ports
        .getNodes()
        .map((n) =>
          n.id === "first"
            ? { ...n, sortOrder: "a0" }
            : n.id === "last"
              ? { ...n, sortOrder: "a1" }
              : { ...n, sourceUri: null },
        ),
    );
    await ports.history[0]!.undo();
    const siblings = ports
      .getNodes()
      .filter((n) => n.parentId === "from")
      .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder));
    expect(siblings.map((n) => n.id)).toEqual(["first", "moved", "last"]);
    const key = siblings[1]!.sortOrder;
    expect(key).not.toBe(old);
    expect(ports.persist).toHaveBeenLastCalledWith("moved", {
      parentId: "from",
      sortOrder: key,
    });
  });

  it("外部フォルダと関係のない項目は、使えない形の鍵もそのまま書き戻す", async () => {
    const ports = harness([
      fromFolder(),
      { ...node("first", "a0"), parentId: "from" },
      { ...node("moved", "z0"), parentId: "from" },
    ]);
    await moveTreeNode("moved", null, undefined, ports);
    await ports.history[0]!.undo();
    expect(ports.persist).toHaveBeenLastCalledWith("moved", {
      parentId: "from",
      sortOrder: "z0",
    });
  });

  it("監視中のファイルの場面は取り消しで元の鍵を書き戻す", async () => {
    const linked: TreeNodeData = {
      ...node("moved", "b.md"),
      parentId: "from",
      sourceUri: "external-root://r/b.md",
    };
    const ports = harness([fromFolder(), linked]);
    await moveTreeNode("moved", null, undefined, ports);
    await ports.history[0]!.undo();
    expect(ports.persist).toHaveBeenLastCalledWith("moved", {
      parentId: "from",
      sortOrder: "b.md",
    });
  });

  it("移動を確定し、取り消しとやり直しの順を保つ", async () => {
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
  // 同じ鍵の先頭にあった項目は、取り消しで前の鍵を計画し、元の順に並ぶ。
  it.each([
    ["z", ["z", "a", "m", "tail", "next"]],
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

  it("変更枠を取れなければ配置を保つ", async () => {
    const ports = harness([node("a", "a0"), node("b", "a1")]);
    ports.tryAcquireNavigationAuthority = () => null;

    await expect(moveTreeNode("b", null, null, ports)).rejects.toThrow();

    expect(ports.persist).not.toHaveBeenCalled();
    expect(
      ports.currentNodes.find((entry) => entry.id === "b")?.sortOrder,
    ).toBe("a1");
  });
});
