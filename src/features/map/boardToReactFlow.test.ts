import { describe, it, expect } from "vitest";
import {
  buildMapEdgesFromData,
  buildMapNodesFromData,
} from "./boardToReactFlow";
import { DEFAULT_SHOW } from "./types";

describe("boardToReactFlow", () => {
  const treeNodes = [
    {
      id: "scene-1",
      nodeType: "scene" as const,
      title: "Hero Opening",
      synopsis: "Hero arrives",
      status: "draft",
    },
  ];

  const codexEntries = [
    {
      id: "codex-1",
      name: "Hero",
      type: "character",
      parentId: null,
      summary: "Main character",
      tagsCache: null,
    },
  ];

  const positions = [
    {
      id: "pos-scene",
      boardId: "b1",
      nodeRefType: "scene" as const,
      treeNodeId: "scene-1",
      codexEntryId: null,
      snippetId: null,
      stickyId: null,
      aiBranchId: null,
      x: 100,
      y: 200,
      pinned: 0,
      zIndex: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    },
    {
      id: "pos-codex",
      boardId: "b1",
      nodeRefType: "codex" as const,
      treeNodeId: null,
      codexEntryId: "codex-1",
      snippetId: null,
      stickyId: null,
      aiBranchId: null,
      x: 400,
      y: 200,
      pinned: 0,
      zIndex: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    },
  ];

  describe("同じ節点を結ぶ利用者の線", () => {
    const edge = (id: string, reverse = false) => ({
      id,
      fromPositionId: reverse ? "pos-scene" : "pos-codex",
      toPositionId: reverse ? "pos-codex" : "pos-scene",
      style: "solid",
      color: "blue",
      direction: "none",
      forwardLabel: "",
      backwardLabel: "",
    });
    const build = (userEdges: ReturnType<typeof edge>[]) =>
      buildMapEdgesFromData({
        positions,
        userEdges,
        treeNodes,
        codexEntries,
        snippetEntries: [],
        phasesByEntry: {},
        show: DEFAULT_SHOW,
      });

    it("派生線は数えず、単独の線と輪には組の印も bend も足さない", () => {
      const derived = build([]);
      expect(derived).toHaveLength(1);
      const edges = build([
        edge("a"),
        { ...edge("b"), toPositionId: "missing" },
        { ...edge("c"), toPositionId: "pos-codex" },
        { ...edge("d"), toPositionId: "pos-codex" },
      ]);
      expect(edges.slice(0, 1)).toEqual(derived);
      expect(edges.slice(1).map((e) => e.id)).toEqual([
        "user:a",
        "user:c",
        "user:d",
      ]);
      for (const e of edges.slice(1)) {
        expect(e.data).not.toHaveProperty("inParallelGroup");
        expect(e.data).not.toHaveProperty("bend");
      }
    });

    it.each([
      { n: 2, reverse: -1 },
      { n: 2, reverse: 0 },
      { n: 2, reverse: 1 },
      { n: 3, reverse: -1 },
      { n: 3, reverse: 0 },
      { n: 3, reverse: 1 },
      { n: 3, reverse: 2 },
    ])(
      "$n 本、逆向きの番号 $reverse: id 順に基準方向のずれを決める",
      ({ n, reverse }) => {
        const ids = ["Z", "a", "b"].slice(0, n);
        const input = ids.map((id, i) => edge(id, i === reverse));
        for (const rows of [input, [...input].reverse()]) {
          const edges = build(rows);
          expect(edges.filter((e) => e.type !== "user")).toEqual(build([]));
          const offsets = ids.map((id) => {
            const e = edges.find((e) => e.id === `user:${id}`)!;
            expect(e.data?.inParallelGroup).toBe(true);
            const bend = e.data?.bend as number | undefined;
            if (!bend) {
              expect(e.data).not.toHaveProperty("bend");
              return 0;
            }
            return e.source < e.target ? bend : -bend;
          });
          expect(new Set(offsets).size).toBe(n);
          expect(offsets).toEqual(n === 2 ? [-16, 16] : [-32, 0, 32]);
        }
      },
    );

    it.each([
      { label: {}, spacing: 32 },
      { label: { forwardLabel: "表" }, spacing: 32 },
      { label: { backwardLabel: "裏" }, spacing: 64 },
    ])(
      "中央の線が $label なら組全体を $spacing px 間隔にする",
      ({ label, spacing }) => {
        const edges = build([edge("a"), { ...edge("b"), ...label }, edge("c")]);
        expect(edges.slice(1).map((e) => e.data?.bend)).toEqual([
          -spacing,
          undefined,
          spacing,
        ]);
      },
    );

    it("10 本でも全幅を 128px に収める", () => {
      const edges = build(
        Array.from({ length: 10 }, (_, i) => edge(String(i))),
      );
      const bends = edges.slice(1).map((e) => e.data?.bend as number);
      expect(Math.max(...bends) - Math.min(...bends)).toBeLessThanOrEqual(128);
      bends.forEach((bend, i) =>
        expect(bend).toBeCloseTo((i - 4.5) * (128 / 9)),
      );
    });
  });

  it("builds scene and codex nodes from DB positions", () => {
    const nodes = buildMapNodesFromData({
      positions,
      userEdges: [],
      treeNodes,
      codexEntries,
      snippets: [],
      stickies: [],
      aiBranches: [],
      frames: [],
      phasesByEntry: {},
      show: DEFAULT_SHOW,
    });

    expect(nodes.map((n) => n.id)).toEqual(
      expect.arrayContaining(["scene:scene-1", "codex:codex-1"]),
    );
    expect(nodes.find((n) => n.id === "scene:scene-1")?.position).toEqual({
      x: 100,
      y: 200,
    });
  });

  it("builds derived codex relation edges when enabled", () => {
    const edges = buildMapEdgesFromData({
      codexEntries,
      treeNodes,
      snippetEntries: [],
      phasesByEntry: {},
      userEdges: [],
      positions,
      show: { ...DEFAULT_SHOW, derivedEdges: true },
      codexRelations: [
        {
          id: "rel-1",
          fromCodexId: "codex-1",
          toCodexId: "codex-1",
          label: "師匠",
          relationType: "custom",
        },
      ],
    });

    expect(edges.some((e) => e.id === "codex-relation:rel-1")).toBe(true);
  });

  const hierarchyPair = [
    {
      id: "p",
      name: "Kingdom",
      type: "lore",
      parentId: null,
      summary: null,
      tagsCache: null,
    },
    {
      id: "c",
      name: "Knights",
      type: "faction",
      parentId: "p",
      summary: null,
      tagsCache: null,
    },
  ];

  it("draws a gray parent-derived edge for the parentId hierarchy", () => {
    const edges = buildMapEdgesFromData({
      codexEntries: hierarchyPair,
      treeNodes: [],
      snippetEntries: [],
      phasesByEntry: {},
      userEdges: [],
      positions: [],
      show: { ...DEFAULT_SHOW, derivedEdges: true },
    });

    expect(edges.some((e) => e.id === "derived:c->p")).toBe(true);
  });

  it("suppresses the parent-derived edge when a typed relation connects the same pair", () => {
    const edges = buildMapEdgesFromData({
      codexEntries: hierarchyPair,
      treeNodes: [],
      snippetEntries: [],
      phasesByEntry: {},
      userEdges: [],
      positions: [],
      show: { ...DEFAULT_SHOW, derivedEdges: true },
      codexRelations: [
        {
          id: "rel-pc",
          fromCodexId: "p",
          toCodexId: "c",
          label: "配下",
          relationType: "custom",
        },
      ],
    });

    // The labeled typed relation is kept...
    expect(edges.some((e) => e.id === "codex-relation:rel-pc")).toBe(true);
    // ...and the redundant unlabeled parent edge is dropped (no overlap).
    expect(edges.some((e) => e.id === "derived:c->p")).toBe(false);
  });

  it("suppresses the parent-derived edge regardless of typed relation direction", () => {
    const edges = buildMapEdgesFromData({
      codexEntries: hierarchyPair,
      treeNodes: [],
      snippetEntries: [],
      phasesByEntry: {},
      userEdges: [],
      positions: [],
      show: { ...DEFAULT_SHOW, derivedEdges: true },
      // Relation runs child -> parent (opposite of the parent edge direction).
      codexRelations: [
        {
          id: "rel-cp",
          fromCodexId: "c",
          toCodexId: "p",
          label: "所属",
          relationType: "custom",
        },
      ],
    });

    expect(edges.some((e) => e.id === "codex-relation:rel-cp")).toBe(true);
    expect(edges.some((e) => e.id === "derived:c->p")).toBe(false);
  });

  it("builds derived codex mention edges when enabled", () => {
    const edges = buildMapEdgesFromData({
      codexEntries,
      treeNodes,
      snippetEntries: [],
      phasesByEntry: {},
      userEdges: [],
      positions,
      show: { ...DEFAULT_SHOW, derivedEdges: true },
    });

    expect(edges.some((e) => e.id.startsWith("mention:"))).toBe(true);
  });
});
