/** `codexStore` と送信の判定の両方が読むので、どちらにも置かない。 */
const pending = new Set<{ id: string }>();
const unverified = new Set<string>();

export function beginEntryExclusion(id: string): () => void {
  const change = { id };
  pending.add(change);
  return () => pending.delete(change);
}

export function isEntryExclusionPending(id: string): boolean {
  for (const change of pending) if (change.id === id) return true;
  return false;
}

export function markEntryUnverified(id: string): void {
  unverified.add(id);
}

export function clearEntryUnverified(id: string): void {
  unverified.delete(id);
}

export function isEntryUnverified(id: string): boolean {
  return unverified.has(id);
}

/** `api.ts` が投げ、`codexStore` が読む。`./api` を factory で差し替える試験でも同じ型を使えるよう、ここに置く。 */
export class CodexEntryWriteUnverifiedError extends Error {
  constructor(
    readonly id: string,
    readonly version: number,
    cause: unknown,
  ) {
    super(
      cause instanceof Error
        ? cause.message
        : "項目の書込み後の読み直しを確認できません",
      { cause },
    );
  }
}
