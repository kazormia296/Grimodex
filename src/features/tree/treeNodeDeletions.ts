// 木の項目が削除された時の購読口。木の操作（api）と、欄の稿を持つ側（matrix）の間で、
// 相互に import しないための口。
type Listener = (deletedIds: readonly string[]) => void;
const listeners = new Set<Listener>();

export function subscribeTreeNodeDeletions(listener: Listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyTreeNodeDeletions(deletedIds: readonly string[]) {
  for (const listener of [...listeners]) listener(deletedIds);
}
