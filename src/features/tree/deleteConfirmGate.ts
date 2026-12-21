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
export const CONFIRMED_IN_EXISTING_DIALOG = Symbol(
  "deleteConfirmedInExistingDialog",
);
export const APPROVED_BY_GATE = Symbol("deleteApprovedByGate");

export type DeleteConfirmToken =
  | typeof CONFIRMED_IN_EXISTING_DIALOG
  | typeof APPROVED_BY_GATE;

export interface DeleteNodeOptions {
  readonly confirmed?: DeleteConfirmToken;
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
  const key = [...request.ids].sort().join("\u0000");
  const existing = pending.get(key);
  if (existing) return existing;
  const gate = registered;
  const result = gate(request).finally(() => {
    pending.delete(key);
  });
  pending.set(key, result);
  return result;
}
