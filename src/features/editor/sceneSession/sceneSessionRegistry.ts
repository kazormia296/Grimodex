import { createSceneSession, type SceneSession } from "./sceneSession";

interface Entry {
  session: SceneSession;
  refs: number;
}

const entries = new Map<string, Entry>();

export interface SceneSessionLease {
  session: SceneSession;
  /** 参照を 1 つ返す。2 回目以降は何もしない。0 になった session は捨てる。 */
  release: () => void;
}

/**
 * 鍵ごとの session を、参照を数えて貸す。同じ鍵を出す画面は同じ session を使う。
 * 鍵は呼び手が決める（今は画面ごとに別の鍵、同じ場面を共有する切替は呼び手の側）。
 */
export function acquireSceneSession(key: string): SceneSessionLease {
  let entry = entries.get(key);
  if (!entry) {
    entry = { session: createSceneSession(), refs: 0 };
    entries.set(key, entry);
  }
  entry.refs++;
  const leased = entry;
  let released = false;
  return {
    session: leased.session,
    release() {
      if (released) return;
      released = true;
      leased.refs--;
      if (leased.refs === 0 && entries.get(key) === leased) entries.delete(key);
    },
  };
}

/** 試験用：今ある session の数。 */
export function sceneSessionCountForTests(): number {
  return entries.size;
}
