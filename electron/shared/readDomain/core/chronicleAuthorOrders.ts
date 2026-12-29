import type {
  ChronicleAuthorOrderList,
  CoreTreeNode,
} from "../../mastraRead/ports.js";
import type {
  EventRow,
  ParticipantRow,
  SceneEventRow,
} from "../features/chronicle/eventRows.js";

const MAX_PAIRS = 200;
type Item = { kind: "scene" | "event"; title: string };
type Pair = { before: Item; after: Item; relation: "before" | "conflict" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// 画面の timeAxisKey と同じ 3 参照を比較する。AI 向けには未解決の軸を主軸で補わない。
function sceneAxis(seen: unknown) {
  if (!record(seen) || !record(seen.queryIdentity)) return null;
  const { timeline, worldline, narrativeLayer } = seen.queryIdentity;
  const refs: string[] = [];
  for (const axis of [timeline, worldline, narrativeLayer]) {
    if (
      !record(axis) ||
      axis.kind !== "exact" ||
      typeof axis.ref !== "string" ||
      !axis.ref.trim() ||
      /[\p{Cc}\p{Cs}]/u.test(axis.ref)
    )
      return null;
    refs.push(axis.ref);
  }
  return JSON.stringify(refs);
}

export function projectAuthorOrders(
  list: ChronicleAuthorOrderList,
  projectId: string,
  events: readonly EventRow[],
  participants: readonly ParticipantRow[],
  hidden: ReadonlySet<string>,
  nodes: readonly CoreTreeNode[],
  readingOrder: ReadonlyMap<string, number>,
  sceneEvents: readonly SceneEventRow[],
) {
  const rows = Array.isArray(list) ? list : list.orders;
  if (!Array.isArray(rows)) throw new Error("Invalid author order list");
  const excluded = new Set(
    participants
      .filter((p) => hidden.has(p.codexEntryId))
      .map((p) => p.eventId),
  );
  // 同じ題の別項目、同じ ID の場面と出来事を混ぜない。参照をグラフのキーにする。
  const scenes = new Map<string, Item>();
  for (const node of nodes) {
    if (node.nodeType === "scene" && readingOrder.has(node.id)) {
      scenes.set(node.id, { kind: "scene", title: node.title });
    }
  }
  const visible = new Map<string, { item: Item; version: number }>();
  for (const e of events) {
    if (
      e.projectId !== projectId ||
      excluded.has(e.id) ||
      (e.primaryCodexId != null && hidden.has(e.primaryCodexId)) ||
      (e.locationCodexId != null && hidden.has(e.locationCodexId))
    )
      continue;
    visible.set(e.id, {
      item: { kind: "event", title: e.title },
      version: e.version,
    });
  }
  function resolve(end: unknown, seen: unknown) {
    if (!record(end) || seen == null) return;
    if (end.kind === "scene" && typeof end.sceneId === "string")
      return scenes.get(end.sceneId);
    if (end.kind !== "event" || typeof end.eventId !== "string") return;
    // 一覧の取得時点で更新されていたら、古いキャッシュの人物・場所では判定しない。
    const event = visible.get(end.eventId);
    if (event && event.version === seen) return event.item;
  }

  // 一覧の後ろにある場面も先に集める。同じ端に不明・不一致が一つでもあれば軸を借りない。
  const axes = new Map<Item, string | null>();
  function addAxis(item: Item, axis: string | null) {
    const previous = axes.get(item);
    axes.set(item, previous === undefined || previous === axis ? axis : null);
  }
  for (const row of rows) {
    if (!record(row) || !record(row.seen)) continue;
    for (const side of ["before", "after"] as const) {
      const item = resolve(row[side], row.seen[side]);
      if (item?.kind === "scene") addAxis(item, sceneAxis(row.seen[side]));
    }
  }
  for (const { eventId, sceneId } of sceneEvents) {
    const event = visible.get(eventId);
    const scene = scenes.get(sceneId);
    if (event) addAxis(event.item, (scene && axes.get(scene)) ?? null);
  }

  const edges = new Map<Item, Set<Item>>();
  const registered: Pair[] = [];
  const inferred: Pair[] = [];
  let omitted = Array.isArray(list) ? 0 : list.skippedBroken;
  let overflow = false;
  for (const row of rows) {
    if (!record(row) || !record(row.seen)) continue;
    const before = resolve(row.before, row.seen.before);
    const after = resolve(row.after, row.seen.after);
    if (!before || !after || before === after) continue;
    const axis = axes.get(before);
    if (!axis || axis !== axes.get(after)) {
      omitted++;
      continue;
    }
    const next = edges.get(before) ?? new Set<Item>();
    if (next.has(after)) continue;
    edges.set(before, next.add(after));
    if (registered.length === MAX_PAIRS) overflow = true;
    else registered.push({ before, after, relation: "before" });
  }

  // 表示上限より先の辺でも一周し得る。全辺を残したまま逆向きの経路を調べる。
  for (const pair of registered) {
    const reached = new Set([pair.after]);
    for (const via of reached) {
      const next = edges.get(via);
      if (!next) continue;
      if (next.has(pair.before)) {
        pair.relation = "conflict";
        break;
      }
      for (const item of next) reached.add(item);
    }
  }
  const result = { registered, inferred, ...(omitted > 0 && { omitted }) };
  const more = { ...result, notice: "ほかにも登録があります" };
  if (overflow) return more;
  for (const { before, after, relation } of registered) {
    if (relation === "conflict") edges.get(before)?.delete(after);
  }
  // 登録を優先し、公開できる辺だけを幅優先でたどる。複数経路でも同じ組は一度だけ。
  for (const [before, next] of edges) {
    const reached = new Set(next);
    for (const via of reached) {
      for (const after of edges.get(via) ?? []) {
        if (after === before || reached.has(after)) continue;
        if (registered.length + inferred.length === MAX_PAIRS) return more;
        reached.add(after);
        inferred.push({ before, after, relation: "before" });
      }
    }
  }
  return result;
}
