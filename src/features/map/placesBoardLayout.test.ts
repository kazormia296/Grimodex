import { describe, expect, it } from "vitest";
import {
  buildPlacesBoardLayout,
  PLACES_GAP,
  PLACES_NODE_HEIGHT,
  PLACES_NODE_WIDTH,
  type PlaceInput,
  type PlaceRelationInput,
  type PlacesBoardLayout,
} from "./placesBoardLayout";

function place(
  id: string,
  parentId: string | null = null,
  name = id,
): PlaceInput {
  return { id, parentId, name };
}

function relation(
  id: string,
  fromCodexId: string,
  toCodexId: string,
): PlaceRelationInput {
  return {
    id,
    fromCodexId,
    toCodexId,
    relationType: "custom",
    label: null,
    inverseLabel: null,
    directionality: "directed",
  };
}

type Rect = { x: number; y: number; width: number; height: number };

function separate(a: Rect, b: Rect) {
  return (
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  );
}

function inside(inner: Rect, outer: Rect) {
  return (
    inner.x >= outer.x + 40 &&
    inner.y >= outer.y + 40 &&
    inner.x + inner.width <= outer.x + outer.width - 40 &&
    inner.y + inner.height <= outer.y + outer.height - 40
  );
}

// 循環を切った後の森を正解として、返された矩形の全組を調べる。
function checkForest(
  places: PlaceInput[],
  layout: PlacesBoardLayout,
  height = 140,
) {
  const { nodes, frames } = layout;
  const parents = new Map(places.map((p) => [p.id, p.parentId]));
  const ancestors = new Map<string, Set<string>>();
  const owners = new Set<string>();
  for (const place of places) {
    const ids = new Set<string>();
    let id = place.parentId;
    while (id != null) {
      ids.add(id);
      owners.add(id);
      id = parents.get(id) ?? null;
    }
    ancestors.set(place.id, ids);
  }

  expect(nodes.map((n) => n.entryId).sort()).toEqual(
    [...parents.keys()].sort(),
  );
  expect(frames.map((f) => f.parentEntryId).sort()).toEqual([...owners].sort());
  const rects = nodes.map((n) => ({ ...n, width: 200, height }));
  for (const [i, node] of rects.entries()) {
    expect(
      rects.every((other, j) => j <= i || separate(node, other)),
      node.entryId,
    ).toBe(true);
  }
  for (const [i, frame] of frames.entries()) {
    const id = frame.parentEntryId;
    const owner = rects.find((n) => n.entryId === id)!;
    expect(owner.x).toBe(frame.x + (frame.width - 200) / 2);
    expect(owner.y).toBe(frame.y + 40);
    expect(
      rects.every((node) =>
        node.entryId === id || ancestors.get(node.entryId)!.has(id)
          ? inside(node, frame)
          : separate(node, frame),
      ),
      id,
    ).toBe(true);
    expect(
      frames.every((other, j) => {
        if (ancestors.get(other.parentEntryId)!.has(id))
          return i < j && inside(other, frame);
        return (
          i === j ||
          ancestors.get(id)!.has(other.parentEntryId) ||
          separate(frame, other)
        );
      }),
      id,
    ).toBe(true);
  }
}

describe("buildPlacesBoardLayout", () => {
  it("空の一覧を返す", () => {
    expect(buildPlacesBoardLayout({ places: [], relations: [] })).toEqual({
      nodes: [],
      frames: [],
      edges: [],
    });
  });

  it("平地を3列に並べる", () => {
    expect([PLACES_NODE_WIDTH, PLACES_NODE_HEIGHT, PLACES_GAP]).toEqual([
      200, 140, 40,
    ]);
    const places = [
      place("c"),
      place("a"),
      place("b"),
      place("z", null, "A"),
      place("B", null, "b"),
    ];
    const layout = buildPlacesBoardLayout({ places, relations: [] });
    expect(layout.nodes).toEqual([
      { entryId: "z", x: 0, y: 0 },
      { entryId: "a", x: 240, y: 0 },
      { entryId: "B", x: 480, y: 0 },
      { entryId: "b", x: 0, y: 180 },
      { entryId: "c", x: 240, y: 180 },
    ]);
    checkForest(places, layout);
  });

  it("親の下に2列を置く", () => {
    const places = [
      place("c", "z"),
      place("z"),
      place("b", "z"),
      place("a", "z"),
    ];
    const layout = buildPlacesBoardLayout({ places, relations: [] });
    expect(layout.frames).toEqual([
      { parentEntryId: "z", x: 0, y: 0, width: 520, height: 580 },
    ]);
    expect(Object.keys(layout.frames[0]).sort()).toEqual([
      "height",
      "parentEntryId",
      "width",
      "x",
      "y",
    ]);
    expect(layout.nodes).toEqual([
      { entryId: "a", x: 40, y: 220 },
      { entryId: "b", x: 280, y: 220 },
      { entryId: "c", x: 40, y: 400 },
      { entryId: "z", x: 160, y: 40 },
    ]);
    checkForest(places, layout);
  });

  it("3段の枠と隣の列を揃える", () => {
    const places = [
      place("a"),
      place("b"),
      place("c"),
      place("d"),
      place("e"),
      place("f", "b"),
      place("g", "f"),
      place("h", "g"),
      place("i", "d"),
    ];
    const layout = buildPlacesBoardLayout({ places, relations: [] });
    expect(layout.frames).toEqual([
      { parentEntryId: "b", x: 320, y: 0, width: 440, height: 920 },
      { parentEntryId: "f", x: 360, y: 220, width: 360, height: 660 },
      { parentEntryId: "g", x: 400, y: 440, width: 280, height: 400 },
      { parentEntryId: "d", x: 0, y: 960, width: 280, height: 400 },
    ]);
    expect(layout.nodes).toEqual([
      { entryId: "a", x: 0, y: 0 },
      { entryId: "b", x: 440, y: 40 },
      { entryId: "c", x: 800, y: 0 },
      { entryId: "d", x: 40, y: 1000 },
      { entryId: "e", x: 320, y: 960 },
      { entryId: "f", x: 440, y: 260 },
      { entryId: "g", x: 440, y: 480 },
      { entryId: "h", x: 440, y: 660 },
      { entryId: "i", x: 40, y: 1180 },
    ]);
    checkForest(places, layout);
  });

  it("親の不在と自己参照を根にする", () => {
    const places = [
      place("a", "x"),
      place("b", "b"),
      place("c", "b"),
      place("d", "a"),
    ];
    const layout = buildPlacesBoardLayout({ places, relations: [] });
    expect(layout.frames.map((f) => [f.parentEntryId, f.x, f.y])).toEqual([
      ["a", 0, 0],
      ["b", 320, 0],
    ]);
    checkForest([place("a"), place("b"), places[2], places[3]], layout);
  });

  it("2点の輪を名前とIDで切る", () => {
    const places = [
      place("a", "b", "Z"),
      place("b", "a", "A"),
      place("d", "c", "B"),
      place("c", "d", "B"),
    ];
    const layout = buildPlacesBoardLayout({ places, relations: [] });
    expect(layout.frames.map((f) => f.parentEntryId)).toEqual(["b", "c"]);
    checkForest([places[0], place("b"), place("c"), places[2]], layout);
  });

  it("3点の輪だけを切り入力順に依らない", () => {
    const places = [
      place("b", "c", "C"),
      place("a", "b", "D"),
      place("c", "a", "B"),
      place("d", "a", "A"),
    ];
    const relations = [relation("2", "b", "c"), relation("1", "a", "b")];
    const layout = buildPlacesBoardLayout({
      places: Object.freeze(places),
      relations: Object.freeze(relations),
    });
    expect(layout.frames.map((f) => f.parentEntryId)).toEqual(["c", "b", "a"]);
    checkForest([places[0], places[1], place("c"), places[3]], layout);
    expect(
      buildPlacesBoardLayout({
        places: [...places].reverse(),
        relations: [...relations].reverse(),
      }),
    ).toEqual(layout);
  });

  it("並行線と逆向きと輪を残す", () => {
    const places = [place("a"), place("b"), place("A")];
    const relations = [
      relation("a", "A", "a"),
      relation("b", "a", "A"),
      relation("c", "a", "b"),
      relation("d", "b", "A"),
      relation("A", "A", "a"),
      relation("a", "A", "a"),
      relation("e", "a", "a"),
      relation("f", "x", "a"),
      relation("g", "a", "x"),
    ];
    const { edges } = buildPlacesBoardLayout({ places, relations });
    expect(
      edges.map((e) => [e.fromEntryId, e.toEntryId, e.relationId]),
    ).toEqual([
      ["A", "a", "A"],
      ["A", "a", "a"],
      ["a", "A", "b"],
      ["a", "b", "c"],
      ["b", "A", "d"],
    ]);
  });

  it("表と裏の名前を選ぶ", () => {
    const base = relation("1", "a", "b");
    const { edges } = buildPlacesBoardLayout({
      places: [place("a"), place("b")],
      relations: [
        {
          ...base,
          label: " 上 流 ",
          inverseLabel: " 下流\n",
          relationType: "river",
        },
        {
          ...base,
          id: "2",
          label: "  ",
          relationType: "road",
          inverseLabel: "\t",
        },
        { ...base, id: "3", label: "　" },
        {
          ...base,
          id: "4",
          directionality: "symmetric",
          label: " 隣 ",
          inverseLabel: "逆",
        },
        { ...base, id: "5", relationType: "bridge" },
        { ...base, id: "6", inverseLabel: " 裏 " },
      ],
    });
    expect(
      edges.map((e) => [e.forwardLabel, e.backwardLabel, e.direction]),
    ).toEqual([
      ["上 流", "下流", "bidirectional"],
      ["road", null, "forward"],
      [null, null, "forward"],
      ["隣", null, "none"],
      ["bridge", null, "forward"],
      [null, "裏", "bidirectional"],
    ]);
  });

  it("120個の森で余白を保つ", () => {
    let seed = 12345;
    function random(n: number) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    }
    for (let i = 0; i < 120; i++) {
      const places = Array.from({ length: 30 + random(30) }, (_, j) => {
        const parent = random(j + 4);
        return place(
          String(j),
          parent < j ? String(parent) : null,
          String(random(8)),
        );
      });
      const nodeHeight = i % 2 ? 1 + random(300) : undefined;
      const layout = buildPlacesBoardLayout({
        places,
        relations: [],
        nodeHeight,
      });
      checkForest(places, layout, nodeHeight);
    }
  });

  it("2万段の鎖を並べる", () => {
    const places = Array.from({ length: 20_000 }, (_, i) =>
      place(String(i), i < 19_999 ? String(i + 1) : null),
    );
    const { frames, nodes } = buildPlacesBoardLayout({
      places,
      relations: [],
      nodeHeight: 1,
    });
    expect(nodes).toHaveLength(20_000);
    expect(frames).toHaveLength(19_999);
    expect(frames[0]).toEqual({
      parentEntryId: "19999",
      x: 0,
      y: 0,
      width: 200 + 19_999 * 80,
      height: 1 + 19_999 * 121,
    });
    expect(nodes[0]).toEqual({ entryId: "0", x: 19_999 * 40, y: 19_999 * 81 });
  });

  it("重複IDを拒む", () => {
    expect(() =>
      buildPlacesBoardLayout({
        places: [place("a"), place("a", null, "b")],
        relations: [],
      }),
    ).toThrow(RangeError);
  });

  it.each([0, -1, 0.5, NaN, Infinity])("高さ %s を拒む", (nodeHeight) => {
    expect(() =>
      buildPlacesBoardLayout({ places: [], relations: [], nodeHeight }),
    ).toThrow(RangeError);
  });
});
