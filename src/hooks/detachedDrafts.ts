/**
 * 外れた詳細欄の保存できなかった下書きを、同じ欄を開き直した時に渡す（問 90、
 * DR-M4G-21〜26）。下書きはメモリの中だけ。
 */
import { useEffect, useRef } from "react";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import type { AutoSaveStatus } from "./useAutoSave";

export interface DetachedDraft<T> {
  value: T;
  /** 下書きの土台：読んだ値か、最後に保存した値。 */
  base: T;
}

interface AutoSaveHandle {
  status: () => AutoSaveStatus;
  flush: () => Promise<void>;
  cancel: () => void;
}

interface Source<T> extends AutoSaveHandle {
  read: () => DetachedDraft<T>;
}

/** 鍵ごとの外れた欄。後ろほど新しい。 */
const sources = new Map<string, Source<unknown>[]>();

function keep(key: string, list: Source<unknown>[]): void {
  if (list.length > 0) sources.set(key, list);
  else sources.delete(key);
}

function remove(key: string, source: Source<unknown>): void {
  keep(
    key,
    (sources.get(key) ?? []).filter((held) => held !== source),
  );
}

function hold(key: string, source: Source<unknown>): void {
  // 保存し終えた欄は持ち続けない。
  for (const [heldKey, list] of sources) {
    keep(
      heldKey,
      list.filter((held) => held.status() !== "clean"),
    );
  }
  sources.set(key, [...(sources.get(key) ?? []), source]);
}

/**
 * 欄の下書きを、外れた後も同じ鍵で預かり、開き直した欄へ戻す。`useAutoSave` より後に
 * 呼ぶ（外れる時に、AutoSave の保存が先に始まる）。
 */
export function useDetachedDraft<T>(
  key: string,
  autoSave: AutoSaveHandle,
  field: {
    read: () => DetachedDraft<T>;
    /** 今この欄に戻せるか（中央が本文を持つ間は戻さない）。 */
    canRestore: () => boolean;
    /** この欄が、開いた後に編集されたか。 */
    isEdited: () => boolean;
    /** 下書きを未保存の値として欄に入れる。 */
    restore: (draft: DetachedDraft<T>) => void;
  },
  /** 欄の入れ物（editor）がまだ無い間は false。用意できた時に戻す。 */
  ready = true,
): void {
  const autoSaveRef = useRef(autoSave);
  autoSaveRef.current = autoSave;
  const fieldRef = useRef(field);
  fieldRef.current = field;
  const sourceRef = useRef<Source<T> | null>(null);

  useEffect(() => {
    const own = (sourceRef.current ??= {
      read: () => fieldRef.current.read(),
      status: () => autoSaveRef.current.status(),
      flush: () => autoSaveRef.current.flush(),
      cancel: () => autoSaveRef.current.cancel(),
    });
    remove(key, own);
    let active = true;
    const take = (found: Source<T>) => {
      const current = fieldRef.current;
      if (!active || found.status() !== "unsaved") return;
      // 切替などの間は予約が通らない。移すと下書きがどこにも数えられなくなる。
      if (!canScheduleQuiescenceMutation()) return;
      if (!current.canRestore() || current.isEdited()) return;
      const draft = found.read();
      // ここから下書きの持ち主はこの欄だけ。
      remove(key, found);
      found.cancel();
      current.restore(draft);
    };
    const found = [...(ready ? (sources.get(key) ?? []) : [])]
      .reverse()
      .find((held) => held.status() !== "clean") as Source<T> | undefined;
    // 保存の途中なら決着を待つ。書けていれば take は何もしない（帯で止まった欄の
    // flush は、書かずに成功で返る）。
    if (found?.status() === "saving") {
      const settled = () => take(found);
      found.flush().then(settled, settled);
    } else if (found) {
      take(found);
    }
    return () => {
      active = false;
      hold(key, own);
    };
  }, [key, ready]);
}
