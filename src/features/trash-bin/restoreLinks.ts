import { toast } from "sonner";
import type {
  LinkRestoreResult,
  SkippedLink,
} from "../../../electron/shared/ipcContract.js";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { debugLog, errorDetail } from "@/lib/debugLog";
import i18next from "@/lib/i18n";

export interface RestoredForeshadow {
  originalId: string;
  newId: string;
}

/** 復元の確定後に、紐づけを表示している一覧を読み直す。 */
export type RestoredLinkListsReloader = (
  projectId: string,
  isCurrent: () => boolean,
  foreshadow?: RestoredForeshadow,
) => Promise<void>;

// 一覧の store は知らせの呼び手でもあるので、読み手は composition から登録する。
let reloadLists: RestoredLinkListsReloader | null = null;

export function registerRestoredLinkListsReloader(
  next: RestoredLinkListsReloader,
): void {
  reloadLists = next;
}

// 理由ごとの行を、知らせの上でも改行して見せる。
export const LINE_BREAKS = { className: "whitespace-pre-line" };

export function skippedLinkMessage(
  skipped: readonly (Pick<SkippedLink, "count" | "versionCounts"> & {
    kind: string;
    reason: string;
  })[],
): string {
  const byReason = new Map<string, Map<string, number>>();
  let versions = 0;
  let restored = 0;
  for (const { kind, reason, count, versionCounts } of skipped) {
    if (versionCounts) {
      versions += versionCounts.total;
      restored += versionCounts.restored;
      continue;
    }
    const counts = byReason.get(reason) ?? new Map<string, number>();
    counts.set(kind, (counts.get(kind) ?? 0) + count);
    byReason.set(reason, counts);
  }
  const total = (counts: Map<string, number>) =>
    Array.from(counts.values()).reduce((sum, count) => sum + count, 0);
  // 理由の行は、件数の多い順に並べる。
  const lines = Array.from(byReason).sort((a, b) => total(b[1]) - total(a[1]));
  const messages = lines.map(([reason, counts]) => {
    const items = Array.from(counts, ([kind, count]) =>
      i18next.t("trashBin.linkCount", {
        kind: i18next.t(`trashBin.linkKinds.${kind}`),
        count,
      }),
    );
    return i18next.t(`trashBin.linkReasons.${reason}`, {
      items: items.join(i18next.t("trashBin.linkSeparator")),
    });
  });
  if (versions) {
    messages.push(
      i18next.t("trashBin.versionsRestored", { versions, restored }),
    );
  }
  return messages.join("\n");
}

export async function afterLinkRestore(
  projectId: string,
  result: LinkRestoreResult,
): Promise<void> {
  if (getCurrentProjectId() !== projectId) return;
  // 種類を問わず写しに付いた控えは、紐づけの件数には含めない。
  const skipped = result.skippedLinks ?? [];
  const other = skipped.filter(
    ({ kind, reason }) => kind !== "unknown" || reason !== "notRestored",
  );
  const onCopy = other.length !== skipped.length;
  if (result.linksExpired || onCopy || other.length) {
    toast.warning(
      [
        result.linksExpired && i18next.t("trashBin.linksExpired"),
        onCopy && i18next.t("trashBin.linksOnCopy"),
        skippedLinkMessage(other),
      ]
        .filter(Boolean)
        .join("\n"),
      LINE_BREAKS,
    );
  }

  await reloadRestoredLinks(projectId);
}

export async function reloadRestoredLinks(
  projectId: string,
  foreshadow?: RestoredForeshadow,
): Promise<void> {
  const isCurrent = () => getCurrentProjectId() === projectId;
  if (!isCurrent()) return;
  try {
    if (!reloadLists) throw new Error("一覧の読み手が未登録です");
    await reloadLists(projectId, isCurrent, foreshadow);
  } catch (error) {
    debugLog.warn("TrashBin", "復元後の一覧の読み込み", errorDetail(error));
  }
}
