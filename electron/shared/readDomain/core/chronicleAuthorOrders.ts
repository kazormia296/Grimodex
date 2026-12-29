import type { CoreTreeNode } from "../../mastraRead/ports.js";
import type {
  EventRow,
  ParticipantRow,
} from "../features/chronicle/eventRows.js";

const MAX_PAIRS = 200;
type Item = { kind: "scene" | "event"; title: string };
type Pair = { before: Item; after: Item; relation: "before" | "conflict" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function projectAuthorOrders(
  rows: unknown,
  projectId: string,
  events: readonly EventRow[],
  participants: readonly ParticipantRow[],
  hidden: ReadonlySet<string>,
  nodes: readonly CoreTreeNode[],
  readingOrder: ReadonlyMap<string, number>,
) {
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

  const edges = new Map<Item, Set<Item>>();
  const registered: Pair[] = [];
  const inferred: Pair[] = [];
  const more = { registered, inferred, notice: "ほかにも登録があります" };
  let overflow = false;
  for (const row of rows) {
    if (!record(row) || !record(row.seen)) continue;
    const before = resolve(row.before, row.seen.before);
    const after = resolve(row.after, row.seen.after);
    if (!before || !after || before === after) continue;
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
  return { registered, inferred };
}
