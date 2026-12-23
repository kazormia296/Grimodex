/** phaseStore と送信の判定の両方が読むので、どちらにも置かない。 */
const pending = new Set<{ id: string }>();
const unverified = new Set<string>();

export function beginPhaseExclusion(id: string): () => void {
  const change = { id };
  pending.add(change);
  return () => pending.delete(change);
}

export function isPhaseExclusionPending(id: string): boolean {
  for (const change of pending) if (change.id === id) return true;
  return false;
}

export function markPhaseUnverified(id: string): void {
  unverified.add(id);
}

export function clearPhaseUnverified(id: string): void {
  unverified.delete(id);
}

export function isPhaseUnverified(id: string): boolean {
  return unverified.has(id);
}

export class PhaseEntryWriteUnverifiedError extends Error {
  constructor(
    readonly id: string,
    readonly version: number | undefined,
    cause: unknown,
  ) {
    super("Phase の書込み後の読み直しを確認できません", { cause });
  }
}

let entryBaseContextMode: (entryId: string) => string | null | undefined = () =>
  undefined;

/**
 * 項目の基本設定の公開範囲を返す口。codexStore が読み込み時に登録する。
 * 登録が無い時と値が無い時は不明（非文字列）として扱い、呼び出し側は止める側に倒す。
 */
export function registerEntryBaseContextMode(
  read: (entryId: string) => string | null | undefined,
): void {
  entryBaseContextMode = read;
}

export function readEntryBaseContextMode(
  entryId: string,
): string | null | undefined {
  return entryBaseContextMode(entryId);
}
