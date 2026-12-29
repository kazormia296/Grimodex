/**
 * 負の閉路を取り出す起点を求める。
 *
 * 起点の決まり: 全点対の最短路（Floyd-Warshall）を変数の番号順に計算した時に、
 * 対角が負になる最小の番号。負の閉路につながっていても対角が負にならない変数が
 * あり、それは計算の順で決まる。取り出す閉路は起点で変わるので、別の求め方には
 * 置き換えず、同じ答えになる範囲だけ計算を省く。
 *
 * 1. 対角の値は、同じ強連結成分の中の辺だけで決まる（成分の外を通ると戻れない）。
 *    成分ごとに、番号の順を保って計算すれば同じ値になる。
 * 2. 負の辺が無い成分では、対角は負にならない。
 * 3. 重みが整数で足し算が丸められない成分では、負の閉路が無ければ対角は負に
 *    ならない。
 * 4. 残った成分だけ、最短路の表を作る。
 */

interface WeightedEdge {
  readonly from: number;
  readonly to: number;
  readonly weight: number;
}

/** 番号は成分の中の番号（元の番号の昇順に 0 から）。 */
interface Component {
  readonly members: readonly number[];
  readonly edges: readonly WeightedEdge[];
}

/** 整数の足し算が丸められない範囲。 */
const EXACT_INTEGER_LIMIT = 2 ** 53;

export function findNegativeCycleStart(
  size: number,
  edges: readonly WeightedEdge[],
): number | null {
  let start: number | null = null;
  for (const component of componentsWithNegativeEdge(size, edges)) {
    // 成分は先頭の番号の昇順に並ぶので、これより後に小さい起点は無い。
    if (start !== null && start < component.members[0]!) break;
    const local = componentStart(component);
    if (local === null) continue;
    const candidate = component.members[local]!;
    if (start === null || candidate < start) start = candidate;
  }
  return start;
}

function componentStart(component: Component): number | null {
  const size = component.members.length;
  if (
    hasExactWeights(size, component.edges) &&
    !hasNegativeCycle(size, component.edges)
  ) {
    return null;
  }
  return firstNegativeDiagonal(size, component.edges);
}

/** 変数の数だけ辺をたどり直しても、距離が整数のまま丸められないか。 */
function hasExactWeights(
  size: number,
  edges: readonly WeightedEdge[],
): boolean {
  let sum = 0;
  for (const edge of edges) {
    if (!Number.isInteger(edge.weight)) return false;
    sum += Math.abs(edge.weight);
  }
  return sum * (size + 1) <= EXACT_INTEGER_LIMIT;
}

/** すべての変数を 0 から始める Bellman-Ford。size 回で収まらなければ負の閉路がある。 */
function hasNegativeCycle(
  size: number,
  edges: readonly WeightedEdge[],
): boolean {
  const distance = new Float64Array(size);
  for (let pass = 0; pass < size; pass++) {
    let changed = false;
    for (const edge of edges) {
      const via = distance[edge.from]! + edge.weight;
      if (via < distance[edge.to]!) {
        distance[edge.to] = via;
        changed = true;
      }
    }
    if (!changed) return false;
  }
  return true;
}

/**
 * 最短路の表を番号順に計算し、対角が負になる最小の番号を返す。
 *
 * 表の値は計算の途中で書き換わるので、読む順と書く順は省略の無い三重の繰り返しと
 * 同じにする。対角は減るだけなので、負と分かった番号より後ろで、すでに経由点に
 * した変数の行と列は、答えにも以後の計算にも使わない。
 */
function firstNegativeDiagonal(
  size: number,
  edges: readonly WeightedEdge[],
): number | null {
  const table = Array.from({ length: size }, () =>
    new Float64Array(size).fill(Number.POSITIVE_INFINITY),
  );
  for (let i = 0; i < size; i++) table[i]![i] = 0;
  for (const edge of edges) {
    const row = table[edge.from]!;
    row[edge.to] = Math.min(row[edge.to]!, edge.weight);
  }

  let first = size;
  const noteDiagonal = (i: number): void => {
    if (i < first && table[i]![i]! < 0) first = i;
  };
  for (let i = 0; i < size; i++) noteDiagonal(i);

  for (let k = 0; k < size && first > 0; k++) {
    const via = table[k]!;
    const relaxRow = (i: number, kept: number): void => {
      const row = table[i]!;
      if (row[k] === Number.POSITIVE_INFINITY) return;
      relaxRange(row, via, row[k]!, 0, kept);
      relaxRange(row, via, row[k]!, k, k + 1);
      // 直前の行で row[k] が変わることがあるので読み直す。
      relaxRange(row, via, row[k]!, k + 1, size);
      noteDiagonal(i);
    };
    const kept = Math.min(first, k);
    for (let i = 0; i < kept; i++) relaxRow(i, kept);
    for (let i = k; i < size; i++) relaxRow(i, kept);
  }
  return first === size ? null : first;
}

function relaxRange(
  row: Float64Array,
  via: Float64Array,
  toVia: number,
  start: number,
  end: number,
): void {
  for (let j = start; j < end; j++) {
    const next = toVia + via[j]!;
    if (next < row[j]!) row[j] = next;
  }
}

/** 負の辺を含む強連結成分を、先頭の番号の昇順に返す。 */
function componentsWithNegativeEdge(
  size: number,
  edges: readonly WeightedEdge[],
): Component[] {
  const componentOf = stronglyConnectedComponents(size, edges);
  const members = new Map<number, number[]>();
  const localIndex = new Int32Array(size);
  for (const edge of edges) {
    const id = componentOf[edge.from]!;
    if (id === componentOf[edge.to] && !(edge.weight >= 0)) members.set(id, []);
  }
  for (let i = 0; i < size; i++) {
    const list = members.get(componentOf[i]!);
    if (list) localIndex[i] = list.push(i) - 1;
  }
  const inner = new Map<number, WeightedEdge[]>(
    [...members.keys()].map((id) => [id, []]),
  );
  for (const edge of edges) {
    const id = componentOf[edge.from]!;
    if (id !== componentOf[edge.to]) continue;
    inner.get(id)?.push({
      from: localIndex[edge.from]!,
      to: localIndex[edge.to]!,
      weight: edge.weight,
    });
  }
  return [...members]
    .map(([id, list]) => ({ members: list, edges: inner.get(id)! }))
    .sort((a, b) => a.members[0]! - b.members[0]!);
}

/** Tarjan の方法（再帰を使わない形）。返す配列は、変数の番号 → 成分の id。 */
function stronglyConnectedComponents(
  size: number,
  edges: readonly WeightedEdge[],
): Int32Array {
  const targets: number[][] = Array.from({ length: size }, () => []);
  for (const edge of edges) targets[edge.from]!.push(edge.to);

  const componentOf = new Int32Array(size).fill(-1);
  const order = new Int32Array(size).fill(-1);
  const low = new Int32Array(size);
  const nextTarget = new Int32Array(size);
  const open: number[] = [];
  const path: number[] = [];
  let visited = 0;
  let components = 0;

  const enter = (node: number): void => {
    order[node] = visited;
    low[node] = visited;
    visited += 1;
    open.push(node);
    path.push(node);
  };

  for (let root = 0; root < size; root++) {
    if (order[root] !== -1) continue;
    enter(root);
    while (path.length > 0) {
      const node = path[path.length - 1]!;
      const target = targets[node]![nextTarget[node]!];
      if (target !== undefined) {
        nextTarget[node]! += 1;
        if (order[target] === -1) enter(target);
        else if (componentOf[target] === -1) {
          low[node] = Math.min(low[node]!, order[target]!);
        }
        continue;
      }
      path.pop();
      const parent = path[path.length - 1];
      if (parent !== undefined) {
        low[parent] = Math.min(low[parent]!, low[node]!);
      }
      if (low[node] !== order[node]) continue;
      let member: number;
      do {
        member = open.pop()!;
        componentOf[member] = components;
      } while (member !== node);
      components += 1;
    }
  }
  return componentOf;
}
