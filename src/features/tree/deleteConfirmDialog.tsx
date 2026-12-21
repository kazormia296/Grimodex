// 確認ダイアログ本体（遅延の chunk）。実装は次の段で入れる。今は登録口の測定のための仮の形。
import type { DeleteConfirmRequest } from "./deleteConfirmGate";

export async function askDeleteConfirm(_request: DeleteConfirmRequest): Promise<boolean> {
  throw new Error("deleteConfirmDialog: not implemented yet");
}
