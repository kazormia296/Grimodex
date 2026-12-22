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
