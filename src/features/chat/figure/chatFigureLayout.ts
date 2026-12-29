import {
  CHAT_FIGURE_LIMITS as limits,
  type ChatFigure,
} from "../../../../electron/shared/chatFigure";

export const BOX_WIDTH = 150;
export const BOX_HEIGHT = 44;
const MARGIN = 24;
const TURN = 76;
const LABEL_WIDTH = 192;
const ROW = 40;
const TRACK = 12;

function fits(value: unknown, max: number): boolean {
  return (
    typeof value === "string" &&
    value.length <= max * 2 &&
    [...value].length <= max
  );
}

export function validFigure(figure: ChatFigure): boolean {
  if (
    figure?.version !== 1 ||
    figure.kind !== "relation" ||
    !Array.isArray(figure.nodes) ||
    !Array.isArray(figure.edges) ||
    !fits(figure.title, limits.titleChars) ||
    !figure.nodes.length ||
    figure.nodes.length > limits.nodes ||
    figure.edges.length > limits.edges
  )
    return false;

  const keys = new Set<string>();
  for (const node of figure.nodes) {
    if (
      !fits(node?.key, limits.nodeKeyChars) ||
      keys.has(node.key) ||
      !fits(node.name, limits.nodeNameChars) ||
      (node.codexId !== null && typeof node.codexId !== "string")
    )
      return false;
    keys.add(node.key);
  }
  for (const edge of figure.edges) {
    if (
      !keys.has(edge?.from) ||
      !keys.has(edge.to) ||
      !fits(edge.label, limits.edgeLabelChars) ||
      (edge.direction !== "forward" && edge.direction !== "none")
    )
      return false;
  }
  return true;
}

interface Box {
  adjacent: Box[];
  x: number;
  y: number;
  column: number;
  row: number;
  across: Link[];
  outside: Link[];
  below?: Link;
}

interface Link {
  index: number;
  from: Box;
  to: Box;
}

function other(link: Link, box: Box) {
  return link.from === box ? link.to : link.from;
}

// 接続の多い箱から、隣り合う項目がなるべく向かい合うよう二列に分ける。
function columnsFor(boxes: Box[]) {
  const columns: Box[][] = [[], []];
  const ordered = [...boxes].sort(
    (a, b) => b.adjacent.length - a.adjacent.length,
  );
  for (const box of ordered) {
    const count = (column: number) =>
      box.adjacent.filter((n) => n.column === column).length;
    const balance =
      count(0) - count(1) || columns[0].length - columns[1].length;
    box.column = balance > 0 ? 1 : 0;
    box.row = columns[box.column].push(box) - 1;
  }
  return columns;
}

function placeColumn(column: Box[], x: number) {
  let height = 0;
  for (const box of column) {
    const byRow = (a: Link, b: Link) => other(a, box).row - other(b, box).row;
    box.across.sort(byRow);
    box.outside.sort(
      (a, b) =>
        byRow(a, b) ||
        (other(a, box).row > box.row ? b.index - a.index : a.index - b.index),
    );
    // 中央の線は右列、外回りの線は両端に、それぞれ専用の行を取る。
    const rows = Math.max(
      box.column === 1 ? box.across.length : 0,
      box.outside.length,
    );
    const band = Math.max(72, rows * ROW);
    box.x = x;
    box.y = height + band / 2;
    height += band + (box.below ? ROW : 0);
  }
  return height;
}

function offset(links: Link[], link: Link) {
  return links.indexOf(link) - (links.length - 1) / 2;
}

function route(link: Link, tracks: Link[]) {
  const { from, to, index } = link;
  if (from.below === link || to.below === link) {
    const dy = (Math.sign(to.y - from.y) * BOX_HEIGHT) / 2;
    return {
      index,
      d: `M${from.x} ${from.y + dy} V${to.y - dy}`,
      x: from.x,
      y: (from.y + to.y) / 2 - Math.sign(dy) * 6,
    };
  }

  const across = from.column !== to.column;
  const sign = (from.column === 0 ? 1 : -1) * (across ? 1 : -1);
  const endSign = across ? -sign : sign;
  const start = from.x + (sign * BOX_WIDTH) / 2;
  const end = to.x + (endSign * BOX_WIDTH) / 2;
  const right = from.column === 1 ? from : to;
  const slot = (box: Box) =>
    across
      ? right.y + offset(right.across, link) * ROW
      : box.y + offset(box.outside, link) * ROW;
  const port = (box: Box) => {
    const links = across ? box.across : box.outside;
    return (
      box.y +
      offset(links, link) * Math.min(20, 28 / Math.max(1, links.length - 1))
    );
  };
  const a = slot(from);
  const b = slot(to);
  const first = start + sign * TURN;
  const last = end + endSign * TURN;
  const x = first + (sign * LABEL_WIDTH) / 2;
  let middle = `H${last}`;
  if (!across) {
    // 同じ列の線は外側で折り返す。往復も一本ずつ別の通り道にする。
    const track =
      first + sign * (LABEL_WIDTH + (tracks.indexOf(link) + 1) * TRACK);
    const dx = sign * 10;
    const dy = Math.sign(b - a) * 10;
    middle =
      `H${track - dx} Q${track} ${a} ${track} ${a + dy} V${b - dy} ` +
      `Q${track} ${b} ${track - dx} ${b} H${last}`;
  }
  const p = port(from);
  const q = port(to);
  const d =
    `M${start} ${p} ` +
    `C${start + sign * 44} ${p} ${first - sign * 32} ${a} ${first} ${a} ${middle} ` +
    `C${last - endSign * 32} ${b} ${end + endSign * 44} ${q} ${end} ${q}`;
  // 並行する線にはラベルのすぐ脇にも向きを示す。外回りでは上側に揃える。
  const lineY = Math.min(a, b);
  const parallel = from.adjacent.filter((box) => box === to).length > 1;
  const arrow = parallel
    ? `translate(${x} ${lineY}) scale(${a <= b ? sign : -sign} 1)`
    : undefined;
  return { index, d, x, y: lineY - 11, arrow };
}

export function layoutFigure(figure: ChatFigure) {
  const boxes: Box[] = figure.nodes.map(() => ({
    adjacent: [],
    x: 0,
    y: 0,
    column: -1,
    row: -1,
    across: [],
    outside: [],
  }));
  const byKey = new Map(figure.nodes.map(({ key }, i) => [key, boxes[i]]));
  const links: Link[] = [];
  for (const [index, edge] of figure.edges.entries()) {
    if (edge.from === edge.to) continue;
    const from = byKey.get(edge.from)!;
    const to = byKey.get(edge.to)!;
    from.adjacent.push(to);
    to.adjacent.push(from);
    links.push({ index, from, to });
  }
  const [left, right] = columnsFor(boxes);
  const tracks: Link[][] = [[], []];
  for (const link of links) {
    const { from, to } = link;
    if (from.column !== to.column) {
      from.across.push(link);
      to.across.push(link);
    } else {
      const top = from.row < to.row ? from : to;
      const bottom = other(link, top);
      if (
        bottom.row === top.row + 1 &&
        top.adjacent.filter((box) => box === bottom).length === 1
      ) {
        top.below = link;
      } else {
        tracks[top.column].push(link);
        top.outside.push(link);
        bottom.outside.push(link);
      }
    }
  }
  const gutter = (side: Link[]) =>
    side.length ? TURN + LABEL_WIDTH + side.length * TRACK : 0;
  const leftX = MARGIN + gutter(tracks[0]) + BOX_WIDTH / 2;
  const rightX = leftX + BOX_WIDTH + 2 * TURN + LABEL_WIDTH;
  const h1 = placeColumn(left, leftX);
  const h2 = placeColumn(right, rightX);
  const height = Math.max(h1, h2) + 2 * MARGIN;
  for (const box of boxes) box.y += (height - (box.column === 0 ? h1 : h2)) / 2;
  return {
    points: boxes.map(({ x, y }) => ({ x, y })),
    width:
      (right.length ? rightX : leftX) +
      BOX_WIDTH / 2 +
      gutter(tracks[1]) +
      MARGIN,
    height,
    routes: links.map((link) => route(link, tracks[link.from.column])),
  };
}
