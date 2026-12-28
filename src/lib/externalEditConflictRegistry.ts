interface ExternalEditConflictRegistration {
  documentId: string;
  documentKind: string | null;
  /** 詳細欄だけの下書きの衝突。中央のタブは止めない。 */
  detailOnly?: boolean;
}

const conflictsByStateKey = new Map<string, ExternalEditConflictRegistration>();

export function registerExternalEditConflict(
  stateKey: string,
  registration: ExternalEditConflictRegistration,
): void {
  conflictsByStateKey.set(stateKey, registration);
}

/** 競合が届くたびに替わる登録。待つ間に新しく届いたかを見分ける。 */
export function externalEditConflictArrival(
  stateKey: string,
): object | undefined {
  return conflictsByStateKey.get(stateKey);
}

export function unregisterExternalEditConflict(stateKey: string): void {
  conflictsByStateKey.delete(stateKey);
}

export function clearExternalEditConflictRegistry(): void {
  conflictsByStateKey.clear();
}

export function hasExternalEditConflictForId(documentId: string): boolean {
  for (const conflict of conflictsByStateKey.values()) {
    if (conflict.documentId === documentId) return true;
  }
  return false;
}

/** 中央の文書を離れる操作を止める衝突があるか（帯を出せない中央では止めない）。 */
export function hasExternalEditConflictForCenterTab(
  documentId: string,
): boolean {
  for (const conflict of conflictsByStateKey.values()) {
    if (conflict.documentId === documentId && !conflict.detailOnly) return true;
  }
  return false;
}

export function hasExternalEditConflictForStateKey(stateKey: string): boolean {
  return conflictsByStateKey.has(stateKey);
}

export function hasExternalEditConflictForKind(
  documentKind: string,
  options: { includeLegacy?: boolean } = {},
): boolean {
  for (const conflict of conflictsByStateKey.values()) {
    if (
      conflict.documentKind === documentKind ||
      (options.includeLegacy === true && conflict.documentKind === null)
    ) {
      return true;
    }
  }
  return false;
}
