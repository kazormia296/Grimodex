import { bumpAiVisibilityVersion } from "@/features/ai-context/aiVisibilityVersion";
import { beginEntryExclusion } from "./entryExclusion";

/** phaseStore と送信の判定の両方が読むので、どちらにも置かない。 */
const pending = new Set<{ id: string }>();
const unverified = new Set<string>();
// 保存を始めた回数。読み直しの間に始まって終わった保存も、段階ごとに見分けられる。
const started = new Map<string, number>();

/** 作成中の時期はまだ一覧にないため、項目に印を付ける。 */
export function beginPhaseCreationExclusion(entryId: string): () => void {
  return beginEntryExclusion(entryId);
}

export function beginPhaseExclusion(id: string): () => void {
  const change = { id };
  pending.add(change);
  started.set(id, phaseExclusionGeneration(id) + 1);
  bumpAiVisibilityVersion();
  return () => {
    bumpAiVisibilityVersion();
    return pending.delete(change);
  };
}

/** 保存を始めた回数。押した時と読み直した後で比べ、その間に保存が始まったかを見る。 */
export function phaseExclusionGeneration(id: string): number {
  return started.get(id) ?? 0;
}

export function isPhaseExclusionPending(id: string): boolean {
  for (const change of pending) if (change.id === id) return true;
  return false;
}

/** 読み直して初めて ID が分かる時期も、読込前からの保存・未確認を見落とさない。 */
export function capturePhaseExclusionCheck() {
  const unsettled = new Set(unverified);
  for (const { id } of pending) unsettled.add(id);
  const generations = new Map(started);
  return (id: string) =>
    unsettled.has(id) ||
    isPhaseExclusionPending(id) ||
    isPhaseUnverified(id) ||
    generations.get(id) !== started.get(id);
}

export function markPhaseUnverified(id: string): void {
  if (unverified.has(id)) return;
  unverified.add(id);
  bumpAiVisibilityVersion();
}

export function clearPhaseUnverified(id: string): void {
  if (!unverified.delete(id)) return;
  bumpAiVisibilityVersion();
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
