import { cmpKeys, generateKeyBetween } from "@/features/tree/fractionalIndex";

interface Ordered {
  id: string;
  parentId: string | null;
  sortOrder: string;
}

function isOrderKey(key: string): boolean {
  if (!/^[A-Za-z0-9]+$/.test(key)) return false;
  try {
    generateKeyBetween(key, null);
    return true;
  } catch {
    return false;
  }
}

/**
 * 書き戻す並び値を決める。使える鍵で、今の兄弟と重ならないものはそのまま使う。
 * 残りは、書き戻す前の兄弟の並び（`before`）で直前にあった項目の後ろに採番する。
 */
export function planRestoreSortOrders(
  before: readonly Ordered[],
  restoring: readonly Ordered[],
  current: readonly Ordered[],
): Map<string, string> {
  const plan = new Map<string, string>();
  for (const parentId of new Set(restoring.map((node) => node.parentId))) {
    const original = before
      .filter((node) => node.parentId === parentId)
      .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder));
    const pending = new Set(
      restoring.filter((node) => node.parentId === parentId).map((n) => n.id),
    );
    const keys = new Map(
      current
        .filter(
          (node) =>
            node.parentId === parentId &&
            !pending.has(node.id) &&
            isOrderKey(node.sortOrder),
        )
        .map((node) => [node.id, node.sortOrder]),
    );
    const used = new Set(keys.values());
    for (const node of original) {
      if (!pending.has(node.id)) continue;
      if (!isOrderKey(node.sortOrder) || used.has(node.sortOrder)) continue;
      keys.set(node.id, node.sortOrder);
      used.add(node.sortOrder);
      plan.set(node.id, node.sortOrder);
    }
    let left: string | null = null;
    for (const node of original) {
      let key = keys.get(node.id);
      if (key === undefined && pending.has(node.id)) {
        const right = [...used]
          .filter((other) => left === null || cmpKeys(other, left) > 0)
          .sort(cmpKeys)[0];
        key = generateKeyBetween(left, right ?? null);
        keys.set(node.id, key);
        used.add(key);
        plan.set(node.id, key);
      }
      left = key ?? left;
    }
  }
  return plan;
}
