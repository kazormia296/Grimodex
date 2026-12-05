/**
 * 同じ本文を中央の editor と詳細欄の 2 か所から書かないための登録簿。
 *
 * - 中央の登録：中央の pane（タブ）が持っている項目。ある間、詳細欄の本文は読むだけ。
 *   pane の mount に合わせる（裏のタブは数えず、畳んで見えない中央は数える）。
 *   分割の 2 面は別々に数える。中央が読み始める時（詳細欄を保存し切った後）に
 *   takeOver し、詳細欄は閉じた後に DB を読み直す。読まずに下ろした登録は、詳細欄の
 *   下書きに手を付けさせない。
 * - 詳細欄の保存の登録：中央が読む前に、詳細欄の未保存の本文を保存して待つための口。
 *   欄が外れた後の保存も、決着するまで残る。
 */
import { useSyncExternalStore } from "react";

export type CenterBodyKind = "codex" | "snippet" | "chronicle-event";

type DetailBodySave = () => Promise<void>;

export interface CenterBodyClaim {
  /** 中央がこの項目を読み始める（2 回目以降は何もしない）。 */
  takeOver: () => void;
  /** 解除（2 回目以降は何もしない）。 */
  release: () => void;
}

const claims = new Map<string, number>();
const takenOver = new Map<string, number>();
const listeners = new Set<() => void>();
const detailSaves = new Map<string, Set<DetailBodySave>>();

const keyOf = (kind: CenterBodyKind, id: string) => `${kind}:${id}`;

function count(map: Map<string, number>, key: string, delta: 1 | -1): void {
  const next = (map.get(key) ?? 0) + delta;
  if (next > 0) map.set(key, next);
  else map.delete(key);
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** 中央がこの項目を持つことを登録する。 */
export function claimCenterBody(
  kind: CenterBodyKind,
  id: string,
): CenterBodyClaim {
  const key = keyOf(kind, id);
  count(claims, key, 1);
  notify();
  let released = false;
  let took = false;
  return {
    takeOver() {
      if (released || took) return;
      took = true;
      count(takenOver, key, 1);
      notify();
    },
    release() {
      if (released) return;
      released = true;
      count(claims, key, -1);
      if (took) count(takenOver, key, -1);
      notify();
    },
  };
}

export function isCenterBodyClaimed(kind: CenterBodyKind, id: string): boolean {
  return claims.has(keyOf(kind, id));
}

/** 登録した中央のどれかが、この項目を読み始めている。 */
export function isCenterBodyTakenOver(
  kind: CenterBodyKind,
  id: string,
): boolean {
  return takenOver.has(keyOf(kind, id));
}

/** 登録の変化を、React の再描画を待たずに受ける。 */
export function subscribeCenterBodyClaims(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCenterBodyClaimed(
  kind: CenterBodyKind,
  id: string,
): boolean {
  return useSyncExternalStore(subscribeCenterBodyClaims, () =>
    isCenterBodyClaimed(kind, id),
  );
}

export function useCenterBodyTakenOver(
  kind: CenterBodyKind,
  id: string,
): boolean {
  return useSyncExternalStore(subscribeCenterBodyClaims, () =>
    isCenterBodyTakenOver(kind, id),
  );
}

/**
 * 詳細欄の本文の保存を登録する。戻り値は欄が外れる時に呼ぶ：外れた欄の保存を
 * 始め、決着するまで中央が待てるように残す（失敗した下書きは AutoSave が持つ）。
 */
export function registerDetailBodySave(
  kind: CenterBodyKind,
  id: string,
  save: DetailBodySave,
): () => void {
  const key = keyOf(kind, id);
  const saves = detailSaves.get(key) ?? new Set<DetailBodySave>();
  detailSaves.set(key, saves);
  let current = save;
  const entry: DetailBodySave = () => current();
  saves.add(entry);
  return () => {
    const last = save();
    current = () => last;
    const drop = () => {
      saves.delete(entry);
      if (saves.size === 0 && detailSaves.get(key) === saves) {
        detailSaves.delete(key);
      }
    };
    void last.then(drop, drop);
  };
}

/**
 * 詳細欄の本文を保存し切る。登録が無ければ null（呼び手は待たない）。
 * 保存できない欄があれば、ほかの欄の決着を待ってから reject する。
 */
export function saveDetailBodies(
  kind: CenterBodyKind,
  id: string,
): Promise<void> | null {
  const saves = detailSaves.get(keyOf(kind, id));
  if (!saves?.size) return null;
  return Promise.allSettled([...saves].map((save) => save())).then(
    (results) => {
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    },
  );
}
