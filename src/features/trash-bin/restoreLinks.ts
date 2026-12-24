import { toast } from "sonner";
import type { LinkRestoreResult } from "../../../electron/shared/ipcContract.js";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { debugLog, errorDetail } from "@/lib/debugLog";
import i18next from "@/lib/i18n";

export function skippedLinkMessage(
  skipped: readonly { kind: string; reason: string; count: number }[],
): string {
  const byReason = new Map<string, Map<string, number>>();
  for (const { kind, reason, count } of skipped) {
    const counts = byReason.get(reason) ?? new Map<string, number>();
    counts.set(kind, (counts.get(kind) ?? 0) + count);
    byReason.set(reason, counts);
  }
  return Array.from(byReason, ([reason, counts]) => {
    const items = Array.from(counts, ([kind, count]) =>
      i18next.t("trashBin.linkCount", {
        kind: i18next.t(`trashBin.linkKinds.${kind}`),
        count,
      }),
    );
    return i18next.t(`trashBin.linkReasons.${reason}`, {
      items: items.join(i18next.t("trashBin.linkSeparator")),
    });
  }).join("\n");
}

export async function afterLinkRestore(
  projectId: string,
  result: LinkRestoreResult,
): Promise<void> {
  if (getCurrentProjectId() !== projectId) return;
  const message = skippedLinkMessage(result.skippedLinks ?? []);
  if (result.linksExpired || message) {
    toast.warning(
      [result.linksExpired && i18next.t("trashBin.linksExpired"), message]
        .filter(Boolean)
        .join("\n"),
    );
  }

  await reloadRestoredLinks(projectId);
}

export async function reloadRestoredLinks(projectId: string): Promise<void> {
  const isCurrent = () => getCurrentProjectId() === projectId;
  if (!isCurrent()) return;
  // 履歴を持つストアからも呼ぶので、復元の確定後に一覧の読み手を取得する。
  try {
    const [chat, history, chronicle, foreshadow, pins, tree] =
      await Promise.all([
        import("@/features/chat/chatStore"),
        import("@/features/chat/chatHistoryStore"),
        import("@/features/chronicle/chronicleStore"),
        import("@/features/foreshadow/foreshadowStore"),
        import("@/features/codex/sceneCodexPinsStore"),
        import("@/features/tree/treeStore"),
      ]);
    if (!isCurrent()) return;
    chronicle.useChronicleStore.getState().bumpRevision();
    const chatHistory = history.useChatHistoryStore.getState();
    await Promise.all([
      chat.reloadRestoredChatLinks(projectId),
      chatHistory.isLoading
        ? chatHistory.loadSessions(projectId).then(() => {
            if (isCurrent()) return chatHistory.loadSessions(projectId);
          })
        : chatHistory.loadSessions(projectId),
      foreshadow.reloadForeshadowsAfterCommit(projectId, isCurrent),
      pins.useSceneCodexPinsStore.getState().loadAllForProject(projectId),
      tree.useTreeStore.getState().loadPinnedCodexIds(),
    ]);
  } catch (error) {
    debugLog.warn("TrashBin", "復元後の一覧の読み込み", errorDetail(error));
  }
}
