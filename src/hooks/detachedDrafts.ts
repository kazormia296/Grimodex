/**
 * 外れた詳細欄の保存できなかった下書きを、同じ欄を開き直した時に渡す（問 90、
 * DR-M4G-21〜26）。下書きはメモリの中だけ。
 */
import { useEffect, useRef } from "react";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import type { AutoSaveStatus } from "./useAutoSave";

export interface DetachedDraft<T, B = T> {
  value: T;
  /** 下書きの土台：読んだ値か、最後に保存した値。 */
  base: B;
}

export interface AutoSaveHandle {
  status: () => AutoSaveStatus;
  flush: () => Promise<void>;
  cancel: () => void;
}

export interface DetachedSource<T, B = T> extends AutoSaveHandle {
  read: () => DetachedDraft<T, B>;
}

export interface DetachedTarget<T, B = T> {
  /** 今この欄に戻せるか（中央が本文を持つ間は戻さない）。 */
  canRestore: () => boolean;
  /** この欄が、開いた後に編集されたか。 */
  isEdited: () => boolean;
  /** 下書きを未保存の値として欄に入れる。 */
  restore: (draft: DetachedDraft<T, B>) => void;
}

/** 鍵ごとの外れた欄。後ろほど新しい。 */
const sources = new Map<string, DetachedSource<unknown>[]>();

function keep(key: string, list: DetachedSource<unknown>[]): void {
  if (list.length > 0) sources.set(key, list);
  else sources.delete(key);
}

function remove(key: string, source: DetachedSource<unknown>): void {
  keep(
    key,
    (sources.get(key) ?? []).filter((held) => held !== source),
  );
}

export function discardDetachedDrafts(key: string): void {
  const held = sources.get(key) ?? [];
  sources.delete(key);
  for (const source of held) {
    source.cancel();
    if (source.status() === "saving") {
      // 実行中の保存が失敗すると、取り消し後でも未保存に戻る。
      void source.flush().catch(() => source.cancel());
    }
  }
}

/** 外れた欄の下書きを鍵で預かる。 */
export function holdDetachedDraft<T, B = T>(
  key: string,
  source: DetachedSource<T, B>,
): void {
  // 保存し終えた欄は持ち続けない。
  for (const [heldKey, list] of sources) {
    keep(
      heldKey,
      list.filter((held) => held.status() !== "clean"),
    );
  }
  sources.set(key, [
    ...(sources.get(key) ?? []),
    source as DetachedSource<unknown>,
  ]);
}

/**
 * 預かった下書きのうち最も新しいものを欄へ移す。`isActive` は、待った後も同じ欄が
 * 出ているかを返す。
 */
export function takeDetachedDraft<T, B = T>(
  key: string,
  target: () => DetachedTarget<T, B>,
  isActive: () => boolean,
): void {
  const take = (found: DetachedSource<T, B>) => {
    if (!sources.get(key)?.includes(found)) return;
    const current = target();
    if (!isActive() || found.status() !== "unsaved") return;
    // 切替などの間は予約が通らない。移すと下書きがどこにも数えられなくなる。
    if (!canScheduleQuiescenceMutation()) return;
    if (!current.canRestore() || current.isEdited()) return;
    const draft = found.read();
    // ここから下書きの持ち主はこの欄だけ。
    remove(key, found as DetachedSource<unknown>);
    found.cancel();
    current.restore(draft);
  };
  const found = [...(sources.get(key) ?? [])]
    .reverse()
    .find((held) => held.status() !== "clean") as
    | DetachedSource<T, B>
    | undefined;
  // 保存の途中なら決着を待つ。書けていれば take は何もしない（帯で止まった欄の
  // flush は、書かずに成功で返る）。
  if (found?.status() === "saving") {
    const settled = () => take(found);
    found.flush().then(settled, settled);
  } else if (found) {
    take(found);
  }
}

/** 鍵が `prefix` で始まる外れた欄のうち、保存の途中のものの決着。無ければ null。 */
export function settleSavingDrafts(prefix: string): Promise<void> | null {
  const saving = [...sources]
    .filter(([key]) => key.startsWith(prefix))
    .flatMap(([, list]) => list.filter((held) => held.status() === "saving"));
  if (saving.length === 0) return null;
  return Promise.allSettled(saving.map((held) => held.flush())).then(() => {});
}

/**
 * 欄の下書きを、外れた後も同じ鍵で預かり、開き直した欄へ戻す。`useAutoSave` より後に
 * 呼ぶ（外れる時に、AutoSave の保存が先に始まる）。
 */
export function useDetachedDraft<T, B = T>(
  key: string,
  autoSave: AutoSaveHandle,
  field: DetachedTarget<T, B> & { read: () => DetachedDraft<T, B> },
): void {
  const autoSaveRef = useRef(autoSave);
  autoSaveRef.current = autoSave;
  const fieldRef = useRef(field);
  fieldRef.current = field;
  const sourceRef = useRef<DetachedSource<T, B> | null>(null);

  useEffect(() => {
    const own = (sourceRef.current ??= {
      read: () => fieldRef.current.read(),
      status: () => autoSaveRef.current.status(),
      flush: () => autoSaveRef.current.flush(),
      cancel: () => autoSaveRef.current.cancel(),
    });
    remove(key, own as DetachedSource<unknown>);
    let active = true;
    takeDetachedDraft(
      key,
      () => fieldRef.current,
      () => active,
    );
    return () => {
      active = false;
      holdDetachedDraft(key, own);
    };
  }, [key]);
}
