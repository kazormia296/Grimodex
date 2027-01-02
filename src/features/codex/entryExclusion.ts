import { bumpAiVisibilityVersion } from "@/features/ai-context/aiVisibilityVersion";
/** `codexStore` と送信の判定の両方が読むので、どちらにも置かない。 */
const pending = new Set<{ id: string }>();
const unverified = new Set<string>();
// 保存を始めた回数。読み直しの間に始まって終わった保存も、項目ごとに見分けられる。
const started = new Map<string, number>();

export function beginEntryExclusion(id: string): () => void {
  const change = { id };
  pending.add(change);
  started.set(id, entryExclusionGeneration(id) + 1);
  bumpAiVisibilityVersion();
  return () => {
    bumpAiVisibilityVersion();
    return pending.delete(change);
  };
}

/** 保存を始めた回数。押した時と読み直した後で比べ、その間に保存が始まったかを見る。 */
export function entryExclusionGeneration(id: string): number {
  return started.get(id) ?? 0;
}

export function isEntryExclusionPending(id: string): boolean {
  for (const change of pending) if (change.id === id) return true;
  return false;
}

export function markEntryUnverified(id: string): void {
  if (unverified.has(id)) return;
  unverified.add(id);
  bumpAiVisibilityVersion();
}

export function clearEntryUnverified(id: string): void {
  if (!unverified.delete(id)) return;
  bumpAiVisibilityVersion();
}

export function isEntryUnverified(id: string): boolean {
  return unverified.has(id);
}

export function captureEntryExclusionCheck() {
  const unsettled = new Set(unverified);
  for (const { id } of pending) unsettled.add(id);
  const generations = new Map(started);
  return (id: string) =>
    unsettled.has(id) ||
    isEntryExclusionPending(id) ||
    isEntryUnverified(id) ||
    generations.get(id) !== started.get(id);
}

// AI への指定の保存が確定しなかった項目。画面の値と DB の値がずれたままなので、写しの元にしない。
const contextModeUnsaved = new Set<string>();

export function markEntryContextModeUnsaved(id: string): void {
  if (contextModeUnsaved.has(id)) return;
  contextModeUnsaved.add(id);
  bumpAiVisibilityVersion();
}

export function clearEntryContextModeUnsaved(id: string): void {
  if (!contextModeUnsaved.delete(id)) return;
  bumpAiVisibilityVersion();
}

export function isEntryContextModeUnsaved(id: string): boolean {
  return contextModeUnsaved.has(id);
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
