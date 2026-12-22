import type {
  ChronicleRelation,
  ChronicleScenePosition,
} from "../features/chronicle/chronicleOrder.js";

interface ChronicleListRow<Row> {
  row: Row;
  marker: ChronicleScenePosition;
  relation: ChronicleRelation;
  dated: boolean;
}

export function fitChronicleList<Header extends { currentScene: unknown }, Row>(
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

  // Token boundaries can change when rows are joined. Check prefixes of the
  // insertion order so removing the last additions takes at most log(n) recounts.
  let best = { content: empty, tokensUsed: emptyTokens };
  let low = 0;
  let high = rank.size;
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
