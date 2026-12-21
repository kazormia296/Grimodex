/**
 * 場面（フォルダ配下を含む）の削除の確認ゲート。
 *
 * 利用者の削除は、treeStore.deleteNode の入口でこのゲートを待つ。確認が必要か（件数が 1 以上、
 * または件数が読めない）と、確認の文面はゲートの側で決める。ゲートは起動時に main.tsx が登録する。
 * 未登録のまま削除が呼ばれたら、黙って消さず止める（fail-closed）。
 */
export interface DeleteConfirmRequest {
  readonly ids: readonly string[];
}

export type DeleteConfirmGate = (request: DeleteConfirmRequest) => Promise<boolean>;

export class DeleteConfirmGateMissingError extends Error {
  constructor() {
    super("delete confirm gate is not registered");
    this.name = "DeleteConfirmGateMissingError";
  }
}

let registered: DeleteConfirmGate | null = null;

export function registerDeleteConfirmGate(gate: DeleteConfirmGate): void {
  registered = gate;
}

/** 確認が要るなら利用者に聞き、続行するなら true を返す。ゲート未登録なら例外（削除しない）。 */
export function requestDeleteConfirm(request: DeleteConfirmRequest): Promise<boolean> {
  if (!registered) return Promise.reject(new DeleteConfirmGateMissingError());
  return registered(request);
}
