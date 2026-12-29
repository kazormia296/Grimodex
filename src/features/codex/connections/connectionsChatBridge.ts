import { resolveConnectionHiddenEntryIds } from "@/features/chat/relationPath/resolveHiddenEntryIds";

export function resolveConnectionsHiddenEntryIds(
  projectId: string,
  entryIds: readonly string[],
): Promise<ReadonlySet<string>> {
  return resolveConnectionHiddenEntryIds(projectId, entryIds);
}
