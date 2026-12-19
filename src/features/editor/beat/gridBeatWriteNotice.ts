import { toast } from "sonner";
import i18next from "@/lib/i18n";
import type { GridBeatWriteReason } from "./addUnplacedBeatFromGrid";
import { ensureGridBeatWriteNoticeTranslations } from "./gridBeatWriteNoticeI18n";

/**
 * 拒まれた Grid の書込み（追加欄・編集・一覧の追加）の文の種類。文言は問412 で承認された下書きどおり。
 *
 * - changedElsewhere：他の窓や別の操作で変わった、または見つからない（A）
 * - placed：本文に配置されている（B。保存されていないので error。直せない制限でも、保存されなかったことを伝える）
 * - sceneUnavailable：場面が見つからない・アーカイブされている（C）
 * - dataUnreadable：保存データを読めない（D）
 * - generic：上のどれでもない（missing-binding を含む）。既存の common.error
 */
export type GridBeatWriteNoticeKind =
  | "changedElsewhere"
  | "placed"
  | "sceneUnavailable"
  | "dataUnreadable"
  | "generic";

// 理由の型で縛る。理由を足して、ここに行が無いと型の検査が落ちる（黙って generic にならない）。
const KIND_BY_REASON: Readonly<
  Record<GridBeatWriteReason, GridBeatWriteNoticeKind>
> = {
  "stale-base": "changedElsewhere",
  changed: "changedElsewhere",
  missing: "changedElsewhere",
  duplicate: "changedElsewhere",
  "id-conflict": "changedElsewhere",
  "target-changed": "changedElsewhere",
  placed: "placed",
  "missing-scene": "sceneUnavailable",
  "not-scene": "sceneUnavailable",
  archived: "sceneUnavailable",
  "invalid-beats": "dataUnreadable",
  "invalid-content": "dataUnreadable",
  "invalid-operation": "dataUnreadable",
  "missing-binding": "generic",
};

const TEXT_KEY: Record<GridBeatWriteNoticeKind, string> = {
  changedElsewhere: "gridBeatWriteNotice.changedElsewhere",
  placed: "gridBeatWriteNotice.placed",
  sceneUnavailable: "gridBeatWriteNotice.sceneUnavailable",
  dataUnreadable: "gridBeatWriteNotice.dataUnreadable",
  generic: "common.error",
};

/**
 * 拒まれた Grid の書込みの例外の種類を返す。拒まれた書込み（GridBeatWriteRejected）でなければ null。
 *
 * 型は実行時に読まない（書込みの層を取り込まない）。名前と reason で見分ける。
 */
export function gridBeatWriteNoticeKind(
  error: unknown,
): GridBeatWriteNoticeKind | null {
  if (!(error instanceof Error) || error.name !== "GridBeatWriteRejected") {
    return null;
  }
  const reason = (error as { reason?: unknown }).reason;
  if (typeof reason !== "string") return null;
  // 型の外の理由（実行時にだけ来うるもの）は generic。
  return Object.prototype.hasOwnProperty.call(KIND_BY_REASON, reason)
    ? KIND_BY_REASON[reason as GridBeatWriteReason]
    : "generic";
}

// 文は、読み切れる時間だけ出す。A は 64 字で操作の指示を含み、sonner の既定（約 4 秒）では足りない。
const NOTICE_DURATION_MS = 8000;

function notifyRejectedWrite(sceneId: string, error: unknown): void {
  const kind = gridBeatWriteNoticeKind(error);
  if (kind === null) return;
  ensureGridBeatWriteNoticeTranslations();
  const message = i18next.t(TEXT_KEY[kind]);
  // 同じ場面の文は、表示中のものを差し替える（id が同じなら重ねない）。
  // どの文も「保存されなかった」ことを伝えるので、種類は error に揃える。
  toast.error(message, {
    id: `grid-write-rejected:${sceneId}`,
    duration: NOTICE_DURATION_MS,
  });
}

/**
 * Grid の書込み（追加欄・編集・一覧の追加）を行い、拒まれたらその場面の文を出す。
 *
 * 例外は、そのまま投げ直す（呼び手の挙動は変えない）。拒まれた書込みでない失敗には文を出さない。
 */
export async function withGridBeatWriteNotice<T>(
  sceneId: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    try {
      notifyRejectedWrite(sceneId, error);
    } catch {
      // 通知の失敗（翻訳の登録や表示の例外）で、書込みの本来の例外を置き換えない。
    }
    throw error;
  }
}
