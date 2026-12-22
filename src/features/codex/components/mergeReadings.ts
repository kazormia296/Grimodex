import type { ReadingMap } from "../reading";

/** 手元で土台から変えた表記は手元の読み、ほかの表記は保存先の読み。 */
export function mergeReadings(
  base: ReadingMap,
  local: ReadingMap,
  stored: ReadingMap,
): ReadingMap {
  // 表記が "__proto__" でも自分の欄になるように、null-proto にする。
  const merged: ReadingMap = Object.assign(Object.create(null), stored);
  for (const surface of new Set([
    ...Object.keys(base),
    ...Object.keys(local),
  ])) {
    if (JSON.stringify(local[surface]) === JSON.stringify(base[surface])) {
      continue;
    }
    if (local[surface] === undefined) delete merged[surface];
    else merged[surface] = local[surface];
  }
  return merged;
}
