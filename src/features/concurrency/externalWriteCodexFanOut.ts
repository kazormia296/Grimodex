import { useCodexStore } from "@/features/codex/codexStore";
import { notifyCodexRelationsChanged } from "@/features/codex/codexRelationEvents";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import { isPanelWindow } from "@/features/layout/multiwindow/panelWindow";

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
  // 通知はどの窓にも届く。同じ場面を窓ごとに走査しないよう、主窓だけで補う。
  if (!isPanelWindow()) scheduleMentionBackfill(projectId);
}
