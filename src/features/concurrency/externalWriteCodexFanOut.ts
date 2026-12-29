import { useCodexStore } from "@/features/codex/codexStore";
import { notifyCodexRelationsChanged } from "@/features/codex/codexRelationEvents";

export async function fanOutCodexChanges(
  projectId: string,
  isAuthoritative: () => boolean,
  scheduleImeExportRefresh: (projectId: string) => void,
): Promise<void> {
  await useCodexStore.getState().loadEntries({
    afterWrite: isAuthoritative,
    propagateError: true,
    forFeed: true,
  });
  if (!isAuthoritative()) return;
  notifyCodexRelationsChanged(projectId);
  scheduleImeExportRefresh(projectId);
}
