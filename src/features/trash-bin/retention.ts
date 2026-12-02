/**
 * ゴミ箱の保持期限。期限と件数を超えた記録は、作品を開いた時と、ゴミ箱の画面を
 * 出している間（TrashBinPanel）に消す。
 */
import { waitForQuiescenceMutationAdmission } from "@/application/lifecycle/quiescenceLease";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { pruneTrashItems } from "./api";
import { useTrashBinStore } from "./trashBinStore";

// セーフティバルブ (10000 text + 500 structure ≒ 10500)
const PRUNE_MAX_COUNT = 10_500;
const DEFAULT_RETENTION_DAYS = 60;
// 「無期限」を表す sentinel 値 (設定 UI でこの値を使う)。
// pruneTrashItems の retentionDays に巨大値を渡せば実質的にスキップできる。
const RETENTION_UNLIMITED = -1;
const RETENTION_UNLIMITED_DAYS = 365_000; // 約 1000 年 → 実質 prune しない

function resolveRetentionDays(): number {
  const raw = useSettingsStore
    .getState()
    .getNumber("trashBin.retentionDays", DEFAULT_RETENTION_DAYS);
  if (raw === RETENTION_UNLIMITED) return RETENTION_UNLIMITED_DAYS;
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_RETENTION_DAYS;
  return raw;
}

/**
 * 期限と件数を超えた記録を消す。消すと戻せないので、この作品の設定を読み込んで
 * いない間は何もしない（「無期限」や長い日数の作品を、既定の日数で消さない）。
 */
export async function pruneExpiredTrash(projectId: string): Promise<void> {
  const settings = useSettingsStore.getState();
  if (!settings.isLoaded || settings.projectId !== projectId) return;
  await pruneTrashItems(projectId, resolveRetentionDays(), PRUNE_MAX_COUNT);
}

async function pruneAfterOpen(projectId: string): Promise<void> {
  // 作品を開く処理の間は書き込みを受け付けない。受付が開くまで待つ。
  if (!(await waitForQuiescenceMutationAdmission())) return;
  await pruneExpiredTrash(projectId);
  // 消えた分を一覧から外す。
  await useTrashBinStore.getState().loadItems(projectId);
}

let scheduled: Promise<void> = Promise.resolve();

/**
 * 作品を開いた時のゴミ箱の読み込み。一覧はここで読み、期限切れの掃除は予約する。
 * 作品を開く処理がこの関数を待つので、ここで掃除（受付の再開）を待ってはいけない。
 */
export async function loadTrashForProject(projectId: string): Promise<void> {
  scheduled = pruneAfterOpen(projectId).catch((error) => {
    debugLog.warn("trash-bin", "prune on open failed", errorDetail(error));
  });
  await useTrashBinStore.getState().loadItems(projectId);
}

/** 直近に予約した掃除の完了。試験が待つための口。 */
export function scheduledTrashPrune(): Promise<void> {
  return scheduled;
}
