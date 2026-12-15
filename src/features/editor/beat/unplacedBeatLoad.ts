import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import { useUnplacedBeatsStore, type UnplacedBeat } from "./unplacedBeatsStore";

const useLoads = create(() => new Map<string, number>());

export function useUnplacedBeatLoading(sceneId: string) {
  return useLoads((loads) => loads.has(sceneId));
}

export function isUnplacedBeatLoading(sceneId: string) {
  return useLoads.getState().has(sceneId);
}

export function pendingUnplacedBeatLoad(sceneId: string) {
  if (!isUnplacedBeatLoading(sceneId)) return null;
  return new Promise<void>((resolve) => {
    const stop = useLoads.subscribe((loads) => {
      if (loads.has(sceneId)) return;
      stop();
      resolve();
    });
  });
}

/** 未配置の保存購読より後に呼ぶ。成功を反映した render の購読後に生成を再開する。 */
export function useBeginUnplacedBeatLoad() {
  const [finished, setFinished] = useState<() => void>();
  useEffect(() => finished?.(), [finished]);

  return useCallback((sceneId: string) => {
    let held = false;
    let retrying = false;
    function hold(next: boolean) {
      if (held === next) return;
      held = next;
      const loads = new Map(useLoads.getState());
      const count = (loads.get(sceneId) ?? 0) + (next ? 1 : -1);
      if (count) loads.set(sceneId, count);
      else loads.delete(sceneId);
      useLoads.setState(loads, true);
    }
    hold(true);
    const release = () => {
      if (!retrying) hold(false);
    };
    return {
      retry() {
        retrying = true;
        hold(true); // 前の保存が時間切れの後に終わった場合は、予約時に取り直す。
      },
      finish: () => setFinished(() => release),
      // 同じ場面の次の effect が先に持てるよう、cleanup の同期区間では解かない。
      cancel: () => queueMicrotask(() => hold(false)),
    };
  }, []);
}

// 読込みが列を置き換えても残すビートの番号。
const keptIds = new Set<string>();

export function keepBeatsThroughLoad(beats: readonly { id: string }[]) {
  for (const { id } of beats) keptIds.add(id);
  return () => {
    for (const { id } of beats) keptIds.delete(id);
  };
}

/** 読込んだ列を置き場に入れる。残すと決めたビートは後ろに付けて残す。 */
export function setLoadedBeats(sceneId: string, beats: UnplacedBeat[]) {
  // 配列でない列は読込みを見送る（置き場も保存も触らない）。
  if (!Array.isArray(beats)) return;
  // 壊れた行（null などの要素）は飛ばして開く。
  const rows = beats.filter((beat) => beat != null && typeof beat === "object");
  const store = useUnplacedBeatsStore.getState();
  const kept = store
    .getBeats(sceneId)
    .filter(
      (beat) => keptIds.has(beat.id) && !rows.some((b) => b.id === beat.id),
    );
  store.setBeats(sceneId, [...rows, ...kept], "load");
}
