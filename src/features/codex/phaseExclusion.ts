/** phaseStore と送信の判定の両方が読むので、どちらにも置かない。 */
const pending = new Set<{ id: string }>();
const unverified = new Set<string>();
// 保存を始めた回数。読み直しの間に始まって終わった保存も、段階ごとに見分けられる。
const started = new Map<string, number>();

export function beginPhaseExclusion(id: string): () => void {
  const change = { id };
  pending.add(change);
  started.set(id, phaseExclusionGeneration(id) + 1);
  return () => pending.delete(change);
}

/** 保存を始めた回数。押した時と読み直した後で比べ、その間に保存が始まったかを見る。 */
export function phaseExclusionGeneration(id: string): number {
  return started.get(id) ?? 0;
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
