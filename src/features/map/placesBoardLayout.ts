export interface PlaceInput {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
}

export interface PlaceRelationInput {
  readonly id: string;
  readonly fromCodexId: string;
  readonly toCodexId: string;
  readonly relationType: string;
  readonly label: string | null;
  readonly inverseLabel: string | null;
  readonly directionality: "directed" | "symmetric";
}

export interface PlacesBoardLayout {
  readonly nodes: readonly {
    readonly entryId: string;
    readonly x: number;
    readonly y: number;
  }[];
  /** 名前や題は持たない。外側の枠が先。 */
  readonly frames: readonly {
    readonly parentEntryId: string;
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }[];
  readonly edges: readonly {
    readonly relationId: string;
    readonly fromEntryId: string;
    readonly toEntryId: string;
    readonly forwardLabel: string | null;
    readonly backwardLabel: string | null;
    readonly direction: "none" | "forward" | "bidirectional";
  }[];
}

export const PLACES_NODE_WIDTH = 200;
export const PLACES_NODE_HEIGHT = 140; // 要約やタグで変わる実寸ではなく名目高
export const PLACES_GAP = 40;

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePlaces(a: PlaceInput, b: PlaceInput) {
  return compare(a.name, b.name) || compare(a.id, b.id);
}

interface Box {
  place: PlaceInput;
  parent?: Box;
  children: Box[];
  width: number;
  height: number;
  x: number;
  y: number;
}

function cutCycles(boxes: Box[]) {
  const seen = new Set<Box>();
  for (const start of boxes) {
    if (seen.has(start)) continue;
    const path: Box[] = [];
    let box: Box | undefined = start;
    while (box && !seen.has(box)) {
      seen.add(box);
      path.push(box);
      box = box.parent;
    }
    if (!box) continue;
    // 今回の経路に戻った場合だけ、合流点から先が循環（自己参照も含む）。
    const first = path.indexOf(box);
    if (first < 0) continue;
    let root = box;
    for (let i = first + 1; i < path.length; i++) {
      if (comparePlaces(path[i].place, root.place) < 0) root = path[i];
    }
    root.parent = undefined;
  }
}

function preorder(roots: Box[]) {
  const order: Box[] = [];
  const stack = [...roots].reverse();
  while (stack.length) {
    const box = stack.pop()!;
    order.push(box);
    for (let i = box.children.length - 1; i >= 0; i--) {
      stack.push(box.children[i]);
    }
  }
  return order;
}

function gridAxis(sizes: number[]) {
  let length = 0;
  const offsets = sizes.map((size, i) => {
    if (i > 0) length += PLACES_GAP;
    const offset = length;
    length += size;
    return offset;
  });
  return { offsets, length };
}

/** 各箱には格子内の相対座標だけを書き、子孫は動かさない。 */
function layoutGrid(boxes: Box[]) {
  const columns = Math.ceil(Math.sqrt(boxes.length));
  const widths: number[] = [];
  const heights: number[] = [];
  boxes.forEach((box, i) => {
    const col = i % columns;
    const row = Math.floor(i / columns);
    widths[col] = Math.max(widths[col] ?? 0, box.width);
    heights[row] = Math.max(heights[row] ?? 0, box.height);
  });
  const x = gridAxis(widths);
  const y = gridAxis(heights);
  boxes.forEach((box, i) => {
    box.x = x.offsets[i % columns];
    box.y = y.offsets[Math.floor(i / columns)];
  });
  return { width: x.length, height: y.length };
}

function buildEdges(
  relations: readonly PlaceRelationInput[],
  byId: Map<string, Box>,
) {
  const edges: PlacesBoardLayout["edges"][number][] = [];
  const seen = new Set<string>();
  for (const relation of relations) {
    const { id, fromCodexId: from, toCodexId: to, relationType } = relation;
    if (from === to || !byId.has(from) || !byId.has(to) || seen.has(id))
      continue;
    seen.add(id);
    const symmetric = relation.directionality === "symmetric";
    const backwardLabel = symmetric
      ? null
      : relation.inverseLabel?.trim() || null;
    edges.push({
      relationId: id,
      fromEntryId: from,
      toEntryId: to,
      forwardLabel:
        relation.label?.trim() ||
        (relationType === "custom" ? null : relationType),
      backwardLabel,
      direction: symmetric
        ? "none"
        : backwardLabel
          ? "bidirectional"
          : "forward",
    });
  }
  return edges.sort(
    (a, b) =>
      compare(a.fromEntryId, b.fromEntryId) ||
      compare(a.toEntryId, b.toEntryId) ||
      compare(a.relationId, b.relationId),
  );
}

export function buildPlacesBoardLayout(input: {
  readonly places: readonly PlaceInput[];
  readonly relations: readonly PlaceRelationInput[];
  readonly nodeHeight?: number;
}): PlacesBoardLayout {
  const { places, relations, nodeHeight = PLACES_NODE_HEIGHT } = input;
  if (!Number.isInteger(nodeHeight) || nodeHeight <= 0) {
    throw new RangeError("nodeHeight must be a positive integer");
  }
  const boxes: Box[] = [...places].sort(comparePlaces).map((place) => ({
    place,
    children: [],
    width: PLACES_NODE_WIDTH,
    height: nodeHeight,
    x: 0,
    y: 0,
  }));
  const byId = new Map(boxes.map((box) => [box.place.id, box]));
  if (byId.size !== places.length) throw new RangeError("Duplicate place ID");
  for (const box of boxes) {
    const { parentId } = box.place;
    if (parentId !== null) box.parent = byId.get(parentId);
  }
  cutCycles(boxes);

  // 全体を先に整列したので、根も各親の子も順に追加するだけでよい。
  const roots: Box[] = [];
  for (const box of boxes) {
    if (box.parent) box.parent.children.push(box);
    else roots.push(box);
  }
  const order = preorder(roots);
  for (let i = order.length - 1; i >= 0; i--) {
    const box = order[i];
    if (!box.children.length) continue;
    const grid = layoutGrid(box.children);
    // 子があれば格子幅は必ず節点幅以上。左右の余白だけで中央に揃う。
    box.width = grid.width + 2 * PLACES_GAP;
    box.height = grid.height + nodeHeight + 3 * PLACES_GAP;
  }
  layoutGrid(roots);

  const frames: PlacesBoardLayout["frames"][number][] = [];
  for (const box of order) {
    if (box.parent) {
      box.x += box.parent.x + PLACES_GAP;
      box.y += box.parent.y + nodeHeight + 2 * PLACES_GAP;
    }
    if (box.children.length) {
      const { x, y, width, height } = box;
      frames.push({ parentEntryId: box.place.id, x, y, width, height });
    }
  }
  const nodes = boxes.map((box) => ({
    entryId: box.place.id,
    x: box.x + (box.width - PLACES_NODE_WIDTH) / 2,
    y: box.y + (box.children.length ? PLACES_GAP : 0),
  }));
  return { nodes, frames, edges: buildEdges(relations, byId) };
}
