import type {
  ChronicleRelation,
  ChronicleScenePosition,
} from "../features/chronicle/chronicleOrder.js";
import type { projectAuthorOrders } from "./chronicleAuthorOrders.js";

type AuthorOrders = ReturnType<typeof projectAuthorOrders> & {
  omitted?: number;
};

interface ChronicleListRow<Row> {
  row: Row;
  marker: ChronicleScenePosition;
  relation: ChronicleRelation;
  dated: boolean;
}

// Token boundaries can change when rows are joined. Recount whole prefixes.
function fitPrefix<T extends { tokensUsed: number }>(
  best: T,
  high: number,
  target: number,
  measure: (keep: number) => T,
) {
  let low = 0;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const candidate = measure(middle);
    if (candidate.tokensUsed <= target) {
      best = candidate;
      low = middle;
    } else {
      high = middle;
    }
  }
  return best;
}

function orderPrefix(orders: AuthorOrders, keep: number): AuthorOrders {
  const { registered, inferred } = orders;
  return {
    ...orders,
    registered: registered.slice(0, keep),
    inferred: inferred.slice(0, Math.max(0, keep - registered.length)),
    omitted: (orders.omitted ?? 0) + registered.length + inferred.length - keep,
  };
}

// 結合した JSON を測る。登録を先に残し、推移を含めて組の途中では切らない。
export function fitChronicleResult<Body extends object>(
  body: Body,
  orders: AuthorOrders | undefined,
  cap: number | undefined,
  countTokens: (text: string) => number,
  header?: object,
) {
  const measure = (authorOrders?: AuthorOrders) => {
    const content: Body & { authorOrders?: AuthorOrders } = authorOrders
      ? { ...(header ?? body), authorOrders, ...body }
      : body;
    return { content, tokensUsed: countTokens(JSON.stringify(content)) };
  };
  const full = measure(orders);
  if (!orders || cap === undefined || full.tokensUsed <= cap) return full;
  const prefix = (keep: number) => measure(orderPrefix(orders, keep));
  const empty = prefix(0);
  if (empty.tokensUsed > cap) return measure();
  return fitPrefix(
    empty,
    orders.registered.length + orders.inferred.length,
    cap,
    prefix,
  );
}

export function fitChronicleList<Header extends { currentScene: unknown }, Row>(
  header: Header,
  rows: readonly ChronicleListRow<Row>[],
  resultTokenCap: number | undefined,
  countTokens: (text: string) => number,
  orders?: AuthorOrders,
) {
  const base = fitEvents(header, rows, resultTokenCap, countTokens);
  if (!orders) return base;
  // 一覧の既存の欄順を保ったまま、出来事を選び終えてから残りを使う。
  const fitted = fitChronicleResult(
    base.content,
    orders,
    resultTokenCap,
    countTokens,
    header,
  );
  if (resultTokenCap === undefined || fitted.content.authorOrders)
    return fitted;
  // 全件が上限ぎりぎりの場合だけ、省略数の分を確保して選び直す。
  const counted = fitEvents(
    { ...header, authorOrders: orderPrefix(orders, 0) },
    rows,
    resultTokenCap,
    countTokens,
  );
  return counted.tokensUsed > resultTokenCap ||
    (base.content.events.length && !counted.content.events.length)
    ? base
    : counted;
}

function fitEvents<Header extends { currentScene: unknown }, Row>(
  header: Header,
  rows: readonly ChronicleListRow<Row>[],
  resultTokenCap: number | undefined,
  countTokens: (text: string) => number,
) {
  const full = { ...header, events: rows.map(({ row }) => row) };
  const fullTokens = countTokens(JSON.stringify(full));
  if (resultTokenCap === undefined || fullTokens <= resultTokenCap) {
    return { content: full, tokensUsed: fullTokens };
  }
  const target = Math.floor(resultTokenCap * 0.95);
  const omitted = { earlier: 0, later: 0, undated: 0 };
  const category = rows.map(({ dated, relation }) =>
    !dated ? "undated" : relation === "before" ? "earlier" : "later",
  );
  for (const key of category) omitted[key]++;
  const empty = { ...header, omitted, events: [] as Row[] };
  const emptyTokens = countTokens(JSON.stringify(empty));
  if (emptyTokens > target) return { content: full, tokensUsed: fullTokens };

  const hasScene = header.currentScene !== null;
  const order = rows.map((_, index) => index);
  const priority = {
    current: 0,
    concurrent: 1,
    before: 2,
    after: 3,
    unknown: 4,
  };
  if (hasScene) {
    order.sort((a, b) => {
      const marker = rows[a]!.marker;
      return (
        priority[marker] - priority[rows[b]!.marker] ||
        (marker === "before" ? b - a : a - b)
      );
    });
  }

  const rank = new Map<number, number>();
  const commaTokens = countTokens(",");
  let estimatedTokens = emptyTokens;
  for (const index of order) {
    const rowTokens = countTokens(JSON.stringify(rows[index]!.row));
    const next = estimatedTokens + rowTokens + (rank.size ? commaTokens : 0);
    if (next <= target) {
      rank.set(index, rank.size);
      estimatedTokens = next;
    } else if (!hasScene) {
      break;
    }
  }
  if (!rank.size) return { content: empty, tokensUsed: emptyTokens };

  const measure = (keep: number) => {
    const content = { ...empty, omitted: { ...omitted }, events: [] as Row[] };
    for (const [index, { row }] of rows.entries()) {
      if ((rank.get(index) ?? Infinity) >= keep) continue;
      content.events.push(row);
      content.omitted[category[index]!]--;
    }
    return { content, tokensUsed: countTokens(JSON.stringify(content)) };
  };
  const fitted = measure(rank.size);
  if (fitted.tokensUsed <= target) return fitted;

  return fitPrefix(
    { content: empty, tokensUsed: emptyTokens },
    rank.size,
    target,
    measure,
  );
}
