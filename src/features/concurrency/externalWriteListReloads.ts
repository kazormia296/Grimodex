import { getExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import type { changeEvents } from "@/db/schema";

type Changes = readonly (typeof changeEvents.$inferSelect)[];
const listeners = new Set<(events: Changes) => void>();

export function subscribeExternalWrites(listener: (events: Changes) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 一覧の再読後、表示中の行を購読する側に同じ変更を渡す。 */
export async function reloadExternalLists(
  domains: ReadonlySet<string>,
  projectId: string,
  isAuthoritative: () => boolean,
  events: Changes,
): Promise<void> {
  const projectors = getExternalWriteProjectors();
  if (domains.has("labels")) {
    if (!isAuthoritative()) return;
    await projectors.reloadLabels(projectId);
  }
  // 作品の行（AI 使用方針など）。ほかの窓の保存を読み直す。
  if (domains.has("project")) {
    if (!isAuthoritative()) return;
    await projectors.reloadProjects();
  }
  for (const listener of listeners) {
    if (!isAuthoritative()) return;
    listener(events);
  }
}
