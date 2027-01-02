// schema の module を読むと drizzle-orm と temporal-polyfill が main の起動時に載るので、
// 出来事の列挙の値だけを置く。schema の定義との一致は chronicleEventValues.test.ts が確かめる。
export const EVENT_KIND_VALUES = ["generic", "birth", "death"] as const;
export const EVENT_PRECISION_VALUES = ["exact", "approx", "unknown"] as const;
export const EVENT_GRANULARITY_VALUES = [
  "none",
  "season",
  "year",
  "month",
  "day",
  "time",
] as const;
