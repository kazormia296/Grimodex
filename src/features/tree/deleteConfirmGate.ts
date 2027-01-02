/**
 * 場面（フォルダ配下を含む）の削除の確認ゲート。起動時に読まれる最小の口だけを置く。
 *
 * 利用者の削除は treeStore.deleteNode / deleteNodes の入口でこのゲートを待つ。確認が要るか
 * （件数が 1 以上、または件数が読めない）と、確認の文面は、遅延 chunk の側（main.tsx の登録）で決める。
 * 未登録のまま削除が呼ばれたら、黙って消さず止める（fail-closed）。
 *
 * 印（confirmed）は、件数の行を足した既存の確認ダイアログの確定からだけ渡す。ゲートを通った
 * 内部の呼出しだけが APPROVED_BY_GATE を使う（treeStore のみ）。
 */
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";
import type { TreeNodeLite } from "./api";

export const CONFIRMED_IN_EXISTING_DIALOG = Symbol(
  "deleteConfirmedInExistingDialog",
);
export const APPROVED_BY_GATE = Symbol("deleteApprovedByGate");

export type DeleteConfirmToken =
  | typeof CONFIRMED_IN_EXISTING_DIALOG
  | typeof APPROVED_BY_GATE;

export interface DeleteNodeOptions {
  /** 確認後に同期と同じ順序で保管行を読み、削除の決着まで待つ。 */
  readonly withArchivedScene?: (
    remove: (scene: TreeNodeLite) => Promise<boolean>,
  ) => Promise<boolean>;
  readonly confirmed?: DeleteConfirmToken;
  /**
   * 印つきの確認を開いた時の作品。今の作品と違えば消さない（確認の間に作品が変わった場合）。
   * 内部の呼出し（APPROVED_BY_GATE）では、確認の時の作品を渡す。
   */
  readonly projectId?: string;
  /** まとめての削除で、閉じた画面に残る下書きの保存を試し終えている（確認済みの時だけ見る）。 */
  readonly closedDraftsTried?: boolean;
}

export interface DeleteConfirmRequest {
  readonly ids: readonly string[];
  readonly projectId: string;
}

/** 続行なら true。キャンセルなら false。 */
export type DeleteConfirmGate = (
  request: DeleteConfirmRequest,
) => Promise<boolean>;

export class DeleteConfirmGateMissingError extends Error {
  constructor() {
    super("delete confirm gate is not registered");
    this.name = "DeleteConfirmGateMissingError";
  }
}

let registered: DeleteConfirmGate | null = null;
const pending = new Map<string, Promise<boolean>>();

export function registerDeleteConfirmGate(gate: DeleteConfirmGate): void {
  registered = gate;
}

/**
 * 確認を聞く。同じ対象の確認が開いている間は、同じ結果を待つ（連打で二重に開かない）。
 * ゲート未登録なら例外（削除は行われない）。
 */
export function requestDeleteConfirm(
  request: DeleteConfirmRequest,
): Promise<boolean> {
  if (!registered) return Promise.reject(new DeleteConfirmGateMissingError());
  const revision = getWorkspaceBindingRevision();
  const key = JSON.stringify([
    revision,
    request.projectId,
    [...request.ids].sort(),
  ]);
  const existing = pending.get(key);
  if (existing) return existing;
  const gate = registered;
  // 同期の例外も拒否に変え、保留の印は結果（成功・失敗のどちらでも）の後に必ず外す。
  const result = Promise.resolve()
    .then(() => gate(request))
    .then((ok) => ok && revision === getWorkspaceBindingRevision())
    .finally(() => {
      pending.delete(key);
    });
  pending.set(key, result);
  return result;
}
