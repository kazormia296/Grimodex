import type {
  ChronicleAuthorOrderList,
  CoreTreeNode,
} from "../../mastraRead/ports.js";
import type {
  EventRow,
  ParticipantRow,
} from "../features/chronicle/eventRows.js";

const MAX_PAIRS = 200;
type Item = { kind: "scene" | "event"; title: string; eventId?: string };
type Pair = { before: Item; after: Item; relation: "before" | "conflict" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// shared から renderer の authorTimeAxis は参照できない。検証済みの 3 軸だけを同じ規則で比べる。
const primary = JSON.stringify([
  "timeline:main",
  "worldline:prime",
  "layer:manuscript",
]);
function sceneAxis(identity: unknown) {
  if (!record(identity)) return null;
  const { timeline, worldline, narrativeLayer } = identity;
  const axes = [timeline, worldline, narrativeLayer];
  if (
    axes.every(
      (axis) =>
        record(axis) &&
        axis.kind === "unresolved" &&
        (axis.reason === "legacy-axis-unknown" ||
          axis.reason === "author-unset"),
    )
  )
    return primary;
  const refs: string[] = [];
  for (const axis of axes) {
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

function endpointAxis(item: Item, identities: unknown) {
  if (!Array.isArray(identities)) return null;
  if (item.kind === "scene" && identities.length !== 1) return null;
  // 空配列は有効な場面への結び付きなし。検証できなかった場面は null として残る。
  let common: string | undefined;
  for (const identity of identities) {
    const axis = sceneAxis(identity);
    if (!axis || (common !== undefined && common !== axis)) return null;
    common = axis;
  }
  return common ?? primary;
}

export function projectAuthorOrders(
  list: ChronicleAuthorOrderList,
  projectId: string,
  events: readonly EventRow[],
  participants: readonly ParticipantRow[],
  hidden: ReadonlySet<string>,
  nodes: readonly CoreTreeNode[],
  readingOrder: ReadonlyMap<string, number>,
  endpointFields?: (event: EventRow) => Record<string, unknown>,
  onExposedEvent?: (event: EventRow) => void,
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
      item: { kind: "event", title: e.title, eventId: e.id },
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

  // 同じ端に不明・不一致が一つでもあれば軸を借りない。seen は版の照合専用。
  const axes = new Map<Item, string | null>();
  function addAxis(item: Item, axis: string | null) {
    const previous = axes.get(item);
    axes.set(item, previous === undefined || previous === axis ? axis : null);
  }
  for (const row of rows) {
    if (!record(row) || !record(row.seen)) continue;
    for (const side of ["before", "after"] as const) {
      const item = resolve(row[side], row.seen[side]);
      if (item)
        addAxis(
          item,
          endpointAxis(item, record(row.axes) ? row.axes[side] : null),
        );
    }
  }

  const edges = new Map<Item, Set<Item>>();
  const registered: Pair[] = [];
  const inferred: Pair[] = [];
  // 壊れた行は端の種別が読めず、隠した出来事かどうか判別できないので数えない（問849）。
  let omitted = 0;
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
  const publish = (pairs: Pair[]) =>
    pairs.map(({ before, after, relation }) => ({
      before: publishItem(before),
      after: publishItem(after),
      relation,
    }));
  const publishItem = (item: Item) => {
    if (item.eventId === undefined) return item;
    const event = events.find(({ id }) => id === item.eventId);
    if (event) onExposedEvent?.(event);
    return {
      kind: item.kind,
      title: item.title,
      ...(event ? endpointFields?.(event) : {}),
    };
  };
  const result = { registered, inferred, ...(omitted > 0 && { omitted }) };
  const more = { ...result, notice: "ほかにも登録があります" };
  const publishResult = (value: typeof result | typeof more) => ({
    ...value,
    registered: publish(value.registered),
    inferred: publish(value.inferred),
  });
  if (overflow) return publishResult(more);
  for (const next of edges.values()) next.clear();
  for (const { before, after, relation } of registered) {
    if (relation === "before") edges.get(before)?.add(after);
  }
  // 登録を優先し、公開できる辺だけを幅優先でたどる。複数経路でも同じ組は一度だけ。
  for (const [before, next] of edges) {
    const reached = new Set(next);
    for (const via of reached) {
      for (const after of edges.get(via) ?? []) {
        if (after === before || reached.has(after)) continue;
        if (registered.length + inferred.length === MAX_PAIRS)
          return publishResult(more);
        reached.add(after);
        inferred.push({ before, after, relation: "before" });
      }
    }
  }
  return publishResult(result);
}
