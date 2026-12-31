import type { JSONContent } from "@tiptap/core";
import type { UnplacedBeatReconcileRow } from "../beat/unplacedBeatReconcile";
import type { UnplacedBeat } from "../beat/unplacedBeatsStore";
import type { SceneBodyRow } from "../document/sceneBodyReconcile";

export type MergeChoice = "useMine" | "useSaved" | "keepBoth";
export class InvalidUnplacedBeatsError extends Error {}

type Scene = { body: JSONContent[]; beats: UnplacedBeat[] };
type Side = "mine" | "saved";
type Place = "body" | "unplaced" | "none";
type NumberKey = `beat:${string}` | `generated:${string}`;
interface Unit {
  id: string;
  kind: SceneBodyRow["kind"];
  bodyRows: SceneBodyRow[];
  beatRows: UnplacedBeatReconcileRow[];
  places: {
    kind: "beat" | "generated";
    number: string;
    base: Place | null;
    mine: Place;
    saved: Place;
  }[];
  choices: readonly MergeChoice[];
}

interface Input {
  base: Scene | null;
  bodyRows: SceneBodyRow[];
  beatRows: UnplacedBeatReconcileRow[];
  mineBeats: UnplacedBeat[];
  savedBeats: UnplacedBeat[];
}
export interface LinkedMerge {
  units: Unit[];
  bodyRows: SceneBodyRow[];
  unknownBase: boolean;
  mineBeats: UnplacedBeat[];
  savedBeats: UnplacedBeat[];
}

function json(value: unknown) {
  return JSON.stringify(value, (_, v: unknown) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, obj[k]]),
    );
  });
}

function* numbered(
  node: JSONContent | null,
): Generator<[NumberKey, JSONContent]> {
  if (node?.type === "sceneBeat" && node.attrs?.id)
    yield [`beat:${node.attrs.id}`, node];
  if (node?.type === "generatedProseBlock" && node.attrs?.beatId)
    yield [`generated:${node.attrs.beatId}`, node];
  for (const child of node?.content ?? []) yield* numbered(child);
}

function numbers(node: JSONContent | null) {
  return new Set([...numbered(node)].map(([key]) => key));
}

function equal(a: Set<NumberKey>, b: Set<NumberKey>) {
  return a.size === b.size && [...a].every((key) => b.has(key));
}

function index(body: (JSONContent | null)[], beats: UnplacedBeat[]) {
  const entries = new Map<NumberKey, { place: Place; values: unknown[] }>();
  for (const { id, beatType, pov, collapsed, content } of beats) {
    const key: NumberKey = `beat:${id}`;
    if (!id || entries.has(key)) throw new InvalidUnplacedBeatsError();
    entries.set(key, {
      place: "unplaced",
      values: [beatType, pov, collapsed, content],
    });
  }
  for (const block of body) {
    for (const [key, node] of numbered(block)) {
      const entry = entries.get(key);
      if (entry) {
        entry.place = "body";
        entry.values.push(node);
      } else entries.set(key, { place: "body", values: [node] });
    }
  }
  return {
    place: (key: NumberKey) => entries.get(key)?.place ?? "none",
    value: (key: NumberKey) => json(entries.get(key)),
  };
}

function split(row: SceneBodyRow, unknownBase: boolean) {
  const { mine, saved } = row;
  const left = numbers(mine),
    right = numbers(saved);
  const original = numbers(row.base);
  function part(
    mine: JSONContent | null,
    saved: JSONContent | null,
    keys: Set<NumberKey>,
  ) {
    const base = equal(original, keys) ? row.base : null;
    const m = json(mine),
      s = json(saved),
      b = json(base);
    let kind: SceneBodyRow["kind"] = "both";
    if (m === s) kind = "same";
    else if (!unknownBase && m === b) kind = "savedOnly";
    else if (!unknownBase && s === b) kind = "mineOnly";
    return { keys, row: { base, mine, saved, kind } };
  }
  if (mine && saved && !equal(left, right))
    return [part(mine, null, left), part(null, saved, right)];
  return [part(mine, saved, mine ? left : right)];
}

function canKeepBoth(unit: Unit) {
  if (unit.kind !== "both" || unit.bodyRows.length + unit.beatRows.length !== 1)
    return false;
  if (unit.beatRows.length)
    return unit.places.every(
      (p) => p.mine === "unplaced" && p.saved === "unplaced",
    );
  const { mine, saved } = unit.bodyRows[0];
  return (
    !unit.places.length &&
    [mine, saved].every(
      (n) => n && n.type !== "sceneBeat" && n.type !== "generatedProseBlock",
    )
  );
}

/**
 * base は両方の突き合わせに渡した同じ基点。片方だけ基点がある呼び方はしない。
 * MergeRow に変換するとき、番号のある本文行は beat か generated として渡す。
 * paragraph で渡すとパネルが 3 択を出し、assembleMerge が拒む。
 */
export function linkBeatMoves(input: Input): LinkedMerge {
  const { base, mineBeats, savedBeats } = input;
  const unknownBase = base === null;
  const original = index(base?.body ?? [], base?.beats ?? []);
  const mine = index(
    input.bodyRows.map((r) => r.mine),
    mineBeats,
  );
  const saved = index(
    input.bodyRows.map((r) => r.saved),
    savedBeats,
  );
  const parts = input.bodyRows.flatMap((r) => split(r, unknownBase));
  const bodyRows = parts.map((p) => p.row);
  const rows = [
    ...parts,
    ...input.beatRows.map((row) => ({
      row,
      keys: new Set<NumberKey>([`beat:${row.id}`]),
    })),
  ];

  // 複数の番号を含む行を介したつながりも、行順を変えずにまとめる。
  const parent = rows.map((_, i) => i);
  function root(i: number) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  const first = new Map<NumberKey, number>();
  rows.forEach(({ row, keys }, i) => {
    function join(key: NumberKey) {
      const other = first.get(key);
      if (other === undefined) first.set(key, i);
      else parent[root(i)] = root(other);
    }
    for (const key of keys) {
      join(key);
      if (
        !("id" in row) &&
        (!row.mine || !row.saved) &&
        key.startsWith("beat:")
      ) {
        join(`generated:${key.slice(5)}`);
      }
    }
  });
  const groups = new Map<number, { unit: Unit; keys: Set<NumberKey> }>();
  rows.forEach(({ row, keys }, i) => {
    const id = root(i);
    let group = groups.get(id);
    if (!group) {
      const unit: Unit = {
        id: "",
        kind: "same",
        bodyRows: [],
        beatRows: [],
        places: [],
        choices: ["useMine", "useSaved"],
      };
      group = { unit, keys: new Set() };
      groups.set(id, group);
    }
    if ("id" in row) group.unit.beatRows.push(row);
    else group.unit.bodyRows.push(row);
    for (const key of keys) group.keys.add(key);
  });
  // id は種類・番号と内容から付け、同じ内容は出現順で分ける。行番号には依らない。
  const seen = new Map<string, number>();
  const units = [...groups.values()].map(({ unit, keys }) => {
    unit.places = [...keys].map((key) => ({
      kind: key.startsWith("beat:") ? "beat" : "generated",
      number: key.slice(key.indexOf(":") + 1),
      base: unknownBase ? null : original.place(key),
      mine: mine.place(key),
      saved: saved.place(key),
    }));
    const same =
      [...unit.bodyRows, ...unit.beatRows].every((r) => r.kind === "same") &&
      unit.places.every((p) => p.mine === p.saved);
    function changed(side: Side, current: typeof mine) {
      return (
        [...keys].some((key) => original.value(key) !== current.value(key)) ||
        unit.bodyRows.some((r) => json(r[side]) !== json(r.base))
      );
    }
    if (!same) {
      unit.kind = "both";
      if (!unknownBase && !changed("mine", mine)) unit.kind = "savedOnly";
      else if (!unknownBase && !changed("saved", saved)) unit.kind = "mineOnly";
    }
    if (canKeepBoth(unit)) unit.choices = ["useMine", "useSaved", "keepBoth"];
    const content = json([
      unit.kind,
      [...keys]
        .sort()
        .map((key) => [
          key,
          original.value(key),
          mine.value(key),
          saved.value(key),
        ]),
      unit.bodyRows.map((r) => [r.base, r.mine, r.saved]),
    ]);
    const count = (seen.get(content) ?? 0) + 1;
    seen.set(content, count);
    unit.id = count === 1 ? `unit:${content}` : `unit:${content}#${count}`;
    return unit;
  });
  return { units, bodyRows, unknownBase, mineBeats, savedBeats };
}

function assembleBody(
  linked: LinkedMerge,
  choices: Map<SceneBodyRow, MergeChoice>,
) {
  const result: JSONContent[] = [];
  // 区間内では保存側だけを保留し、この画面の追加分の後に置く。
  const pending: JSONContent[] = [];
  const previous: Partial<Record<Side, SceneBodyRow>> = {};
  const after = new Map<JSONContent, JSONContent[]>();
  function flush() {
    result.push(...pending);
    pending.length = 0;
  }
  for (const row of linked.bodyRows) {
    const choice = choices.get(row);
    const mine = choice !== "useSaved" && row.mine;
    const saved = choice !== "useMine" && row.saved;
    const boundary =
      linked.unknownBase ||
      row.base ||
      row.kind === "same" ||
      (row.mine && row.saved && choice !== "keepBoth");
    if (boundary && (mine || saved)) flush();
    for (const side of ["mine", "saved"] as const) {
      const node = row[side];
      if (!node) continue;
      // 採らなかった行も含め、元の側での直前の区切りを調べる。
      const prev = previous[side];
      previous[side] = row;
      if (!(side === "mine" ? mine : saved)) continue;
      const id = node.type === "generatedProseBlock" && node.attrs?.beatId;
      if (id && prev && numbers(prev[side]).has(`beat:${id}`)) {
        const parent =
          choices.get(prev) === "useSaved" ? prev.saved : prev.mine;
        if (parent) {
          after.set(parent, [...(after.get(parent) ?? []), node]);
          continue;
        }
      }
      if (boundary || side === "mine") result.push(node);
      else pending.push(node);
    }
  }
  flush();
  if (!after.size) return result;
  function withGenerated(node: JSONContent): JSONContent[] {
    return [node, ...(after.get(node) ?? []).flatMap(withGenerated)];
  }
  return result.flatMap(withGenerated);
}

/**
 * same を含め、画面に出ない unit の選択も呼び手が埋めて渡す。
 * 呼び手は場面の切替と再突き合わせで選択を捨てる。
 */
export function assembleMerge(
  linked: LinkedMerge,
  choices: Record<string, MergeChoice>,
  newBeatId: () => string,
): Scene {
  const ids = new Set(linked.units.map((unit) => unit.id));
  if (Object.keys(choices).some((key) => !ids.has(key)))
    throw new Error("Invalid merge choice: unknown unit");
  const bodyChoices = new Map<SceneBodyRow, MergeChoice>();
  const beatChoices = new Map<string, MergeChoice>();
  for (const unit of linked.units) {
    const choice = choices[unit.id];
    if (!unit.choices.includes(choice))
      throw new Error("Invalid merge choice: not allowed for unit");
    for (const row of unit.bodyRows) bodyChoices.set(row, choice);
    for (const row of unit.beatRows) beatChoices.set(row.id, choice);
  }
  const { mineBeats, savedBeats } = linked;
  const beats: UnplacedBeat[] = [];
  if (linked.units.every((u) => choices[u.id] === "useSaved"))
    beats.push(...savedBeats);
  else {
    const saved = new Map(savedBeats.map((b) => [b.id, b]));
    for (const beat of mineBeats) {
      const choice = beatChoices.get(beat.id);
      const other = saved.get(beat.id);
      if (choice !== "useSaved") beats.push(beat);
      if (other && choice === "useSaved") beats.push(other);
      if (other && choice === "keepBoth")
        beats.push({ ...other, id: newBeatId() });
      saved.delete(beat.id);
    }
    for (const beat of saved.values())
      if (beatChoices.get(beat.id) === "useSaved") beats.push(beat);
  }
  return { body: assembleBody(linked, bodyChoices), beats };
}
