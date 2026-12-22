import type { JSONContent } from "@tiptap/core";

export interface SceneBodyRow {
  kind: "same" | "mineOnly" | "savedOnly" | "both" | "added" | "removed";
  base: JSONContent | null;
  mine: JSONContent | null;
  saved: JSONContent | null;
}

interface Block {
  node: JSONContent;
  key: string;
}

function sortedObject(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(obj)
      .sort()
      .map((k) => [k, obj[k]]),
  );
}

function blocks(json: string): Block[] {
  try {
    const doc: JSONContent = JSON.parse(json);
    if (!Array.isArray(doc?.content)) return [];
    return doc.content.map((node) => ({
      node,
      key: JSON.stringify(node, sortedObject),
    }));
  } catch {
    return [];
  }
}

// 一致する先頭・末尾を除いた範囲だけで LCS の長さを計算する。
function* anchors(left: Block[], right: Block[]): Generator<[number, number]> {
  let i = 0;
  let j = 0;
  let m = left.length;
  let n = right.length;
  while (i < m && j < n && left[i].key === right[j].key) {
    yield [i++, j++];
  }
  while (m > i && n > j && left[m - 1].key === right[n - 1].key) {
    m--;
    n--;
  }

  const start = i;
  const lengths = Array.from(
    { length: m - start + 1 },
    () => new Uint32Array(n - start + 1),
  );
  for (let a = m - 1; a >= start; a--) {
    const row = lengths[a - start];
    const next = lengths[a - start + 1];
    for (let b = n - 1; b >= start; b--) {
      const col = b - start;
      row[col] =
        left[a].key === right[b].key
          ? next[col + 1] + 1
          : Math.max(next[col], row[col + 1]);
    }
  }
  while (i < m && j < n) {
    if (left[i].key === right[j].key) {
      yield [i++, j++];
    } else if (
      lengths[i - start + 1][j - start] >= lengths[i - start][j - start + 1]
    ) {
      i++;
    } else {
      j++;
    }
  }
  while (m < left.length) yield [m++, n++];
  yield [left.length, right.length]; // 最後の隙間の終端
}

type Pair = [Block | null, Block | null];

function align(left: Block[], right: Block[]): Pair[] {
  const pairs: Pair[] = [];
  let i = 0;
  let j = 0;
  for (const [a, b] of anchors(left, right)) {
    while (i < a || j < b) {
      pairs.push([i < a ? left[i++] : null, j < b ? right[j++] : null]);
    }
    if (a < left.length) pairs.push([left[i++], right[j++]]);
  }
  return pairs;
}

function classify(
  base: Block | null,
  mine: Block | null,
  saved: Block | null,
  unknownBase: boolean,
): SceneBodyRow["kind"] {
  if (mine?.key === saved?.key) return "same";
  if (unknownBase) return "both";
  if (!base) return mine && saved ? "both" : "added";
  if (mine?.key === base.key) return saved ? "savedOnly" : "removed";
  if (saved?.key === base.key) return mine ? "mineOnly" : "removed";
  return "both";
}

export function reconcileSceneBody(
  base: string | null,
  mine: string,
  saved: string,
): SceneBodyRow[] {
  const rows: SceneBodyRow[] = [];
  function append(b: Block | null, m: Block | null, s: Block | null) {
    if (!m && !s) return;
    rows.push({
      kind: classify(b, m, s, base === null),
      base: b?.node ?? null,
      mine: m?.node ?? null,
      saved: s?.node ?? null,
    });
  }

  const local = blocks(mine);
  const stored = blocks(saved);
  if (base === null) {
    for (const [m, s] of align(local, stored)) append(null, m, s);
    return rows;
  }

  const original = blocks(base);
  const left = align(original, local);
  const right = align(original, stored);
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    // 次の基点ブロックに進む前に、同じ位置の追加分を対にする。
    const mineAdded = left[i]?.[0] === null;
    const savedAdded = right[j]?.[0] === null;
    if (mineAdded || savedAdded) {
      const m = mineAdded ? left[i++][1] : null;
      const s = savedAdded ? right[j++][1] : null;
      append(null, m, s);
    } else {
      const [block, m] = left[i++];
      append(block, m, right[j++][1]);
    }
  }
  return rows;
}
