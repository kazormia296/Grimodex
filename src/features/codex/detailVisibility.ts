import {
  getCurrentProjectId,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import type { CodexDetailDefinition } from "./detailApi";

type Visibility = Pick<
  CodexDetailDefinition,
  "projectId" | "id" | "includeInContext" | "version"
>;

// 定義は必要になった時に初めて読む。初見の値を基準にすれば、送信後の初読と変更を区別できる。
const definitions = new Map<
  string,
  { initial: number; includeInContext: number; version: number }
>();
const pending = new Set<{ id: string }>();

export function beginDetailVisibilityChange(row: Visibility, next?: number) {
  if (
    next === undefined ||
    next === row.includeInContext ||
    row.projectId !== getCurrentProjectId()
  )
    return;
  const change = { id: row.id };
  pending.add(change);
  return () => pending.delete(change);
}

export function observeDetailVisibility(row: Visibility): void {
  if (row.projectId !== getCurrentProjectId()) return;
  if (definitions.size === 0) {
    const unsubscribe = subscribeCurrentProjectChange(() => {
      definitions.clear();
      pending.clear();
      unsubscribe();
    });
  }
  const previous = definitions.get(row.id);
  if (previous && previous.version > row.version) return;
  definitions.set(row.id, {
    initial: previous?.initial ?? row.includeInContext,
    includeInContext: row.includeInContext,
    version: row.version,
  });
}

export function detailVisibilityChanges() {
  const changes = new Map<string, number>();
  for (const [id, row] of definitions) {
    if (row.includeInContext !== row.initial)
      changes.set(id, row.includeInContext);
  }
  return { changes, pending: Array.from(pending, ({ id }) => id).sort() };
}
