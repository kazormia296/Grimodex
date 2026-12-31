import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import i18next from "@/lib/i18n";
import {
  gridBeatMutationTail,
  isGridBeatMutationRunning,
} from "./gridBeatMutationQueue";
import { toInlineBeats } from "./inlineBeatContent";
import { type UnplacedBeat, useUnplacedBeatsStore } from "./unplacedBeatsStore";
import {
  beatDocOf,
  beatDocOfList,
  getUnreadableBeatBasis,
  getUnplacedBeatBasis,
  recordUnreadableBeats,
  recordUnplacedBeatBasis,
} from "./unplacedBeatBasis";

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
    // 前の保存の後に取り直した時（master と同じ。cleanup まで解かない）。
    let retrying = false;
    // 列を読み直している間は解かない（W10r-1）。
    let rereading = false;
    let onUnsaved: (() => void) | undefined;
    // 読込みの本体が終わったか（finish の後）。読み直しが先に終わっても、本体が終わるまでは解かない。
    let loadDone = false;
    // 場面を離れた（cancel）後は、遅れて届く settle で、次の読込みの解く先を上書きしない（W10r-1）。
    let cancelled = false;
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
      if (!retrying && !rereading) hold(false);
    };
    // 本文の確定と列の読み直しのうち、後に終わった方で一度だけ判定する。
    const checkUnsaved = () => {
      if (cancelled || retrying || rereading || !onUnsaved) return;
      if (hasUnsavedUnreadableBeats(sceneId)) onUnsaved();
    };
    return {
      onUnsaved(callback: () => void) {
        onUnsaved = callback;
        checkUnsaved();
      },
      retry() {
        retrying = true;
        hold(true); // 前の保存が時間切れの後に終わった場合は、予約時に取り直す。
      },
      // 列を読み直し始める。読み直しが済むまで、読込みの保留を解かない（W10r-1）。
      reread() {
        rereading = true;
        hold(true);
      },
      finish: () => {
        loadDone = true;
        setFinished(() => release);
      },
      // 読み直しが済んだ。読込みの本体がまだなら、解くのは finish に任せる。
      settle: () => {
        rereading = false;
        checkUnsaved();
        if (cancelled || !loadDone) return;
        // 解くのは効果の中（commit の後）。同じ release のままだと React は state が変わらないと見て
        // 効果を再実行しないので、毎回新しい関数にする。finish と同じ経路で、読込みの後の書込みは
        // 編集可能になった画面を見て未保存の印を付ける（W10r-1）。
        setFinished(() => () => release());
      },
      // 同じ場面の次の effect が先に持てるよう、cleanup の同期区間では解かない。
      cancel: () => {
        cancelled = true;
        queueMicrotask(() => hold(false));
      },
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
  // beatDocOf・loadBeatOperationTarget と同じく、配列の行は残して Grid の書込み時に拒む。
  const rows = beats.filter((beat) => beat != null && typeof beat === "object");
  const store = useUnplacedBeatsStore.getState();
  const kept = store
    .getBeats(sceneId)
    .filter(
      (beat) => keptIds.has(beat.id) && !rows.some((b) => b.id === beat.id),
    );
  store.setBeats(sceneId, [...rows, ...kept], "load");
  return rows;
}

export function hasUnsavedUnreadableBeats(sceneId: string): boolean {
  const basis = getUnreadableBeatBasis(sceneId);
  return (
    !!basis &&
    basis.shown !==
      JSON.stringify(useUnplacedBeatsStore.getState().getBeats(sceneId))
  );
}

/** 本文とは別に列を読む。配列内の壊れた行だけなら、残りの行は従来どおり使える。 */
export function loadUnplacedBeatDoc(
  sceneId: string,
  version: number,
  raw: string,
): boolean {
  let readable = false;
  let beats: unknown;
  const current = useUnplacedBeatsStore.getState().getBeats(sceneId);
  const unreadable = getUnreadableBeatBasis(sceneId);
  let shown = unreadable?.shown ?? getUnplacedBeatBasis(sceneId)?.doc;
  const sameRaw = unreadable?.raw === raw;
  let displayPending = sameRaw && unreadable.displayPending;
  try {
    // 古い表示を保った列だけは、追加分が取り消された後に同じ原文から表示し直す。
    if (!sameRaw || (displayPending && shown === JSON.stringify(current))) {
      beats = JSON.parse(raw);
    }
  } catch {
    // 列全体が読めない場合は、置き場には触らない。
  }
  if (Array.isArray(beats)) {
    let rows: UnplacedBeat[];
    try {
      rows = toInlineBeats(beats);
      readable = true;
    } catch {
      // 変換できる行だけ表示する。部分的な結果は書き戻す列の基点にしない。
      rows = beats.flatMap((beat) => {
        try {
          return toInlineBeats([beat]);
        } catch {
          return [];
        }
      });
    }
    // 部分表示で未保存の行を消さない。表示を入れ替えたら、残した追加分を除く行だけ控える。
    const loaded =
      readable || shown === undefined || shown === JSON.stringify(current)
        ? setLoadedBeats(sceneId, rows)
        : undefined;
    displayPending = !loaded;
    if (loaded) {
      shown = beatDocOfList(loaded);
      if (readable) {
        recordUnplacedBeatBasis(sceneId, version, shown);
        if (loaded.length === beats.length) return true;
      }
    }
  }
  if (!readable) {
    shown ??= JSON.stringify(current.filter((beat) => !keptIds.has(beat.id)));
    recordUnreadableBeats(sceneId, raw, shown, displayPending);
  }
  toast.error(i18next.t("narrativeMaintenance.inbox.unrecognized"), {
    description: i18next.t("externalWrite.merge.beats"),
    id: `unplaced-beats-load:${sceneId}`,
  });
  return readable;
}

/** 読込みを出す直前の置き場の内容（基点と同じ正規化の形）。列が無ければ null。 */
export interface UnplacedBeatReadStart {
  doc: string | null;
}

/** 読込みを出す直前に取る。読み終わった時の置き場と比べる。 */
export function startUnplacedBeatRead(sceneId: string): UnplacedBeatReadStart {
  return {
    doc: beatDocOf(useUnplacedBeatsStore.getState().sceneBeats[sceneId]),
  };
}

/** 読んだ列を、基点と同じ正規化の形にする。読めなければ undefined。 */
function readBeatDoc(
  unplacedBeatsDoc: string | null | undefined,
): string | null | undefined {
  try {
    return beatDocOf(JSON.parse(unplacedBeatsDoc ?? "[]"));
  } catch {
    return undefined;
  }
}

/**
 * 読み始めてから、読んだ列で置き換えてはいけない変化があったか（W10r-1）。
 * Grid の書込みの途中は、DB に無い行を置き場に持つので採らない。
 * 内容が変わっていても、読んだ列と同じ内容なら採っても置き場は変わらないので採る（同じ場面の別の画面の読込みなど）。
 */
export function isUnplacedBeatReadStale(
  sceneId: string,
  start: UnplacedBeatReadStart,
  unplacedBeatsDoc: string | null | undefined,
): boolean {
  if (isGridBeatMutationRunning(sceneId)) return true;
  const now = beatDocOf(useUnplacedBeatsStore.getState().sceneBeats[sceneId]);
  if (now === start.doc) return false;
  const read = readBeatDoc(unplacedBeatsDoc);
  return read === undefined || now !== read;
}

/** この場面の Grid の書込みが全部終わるまで待つ。中断されたら、その時点で戻る。 */
export async function waitUntilGridBeatSettled(
  sceneId: string,
  signal: AbortSignal,
): Promise<void> {
  const aborted = new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  let tail = gridBeatMutationTail(sceneId);
  while (tail && !signal.aborted) {
    await Promise.race([tail, aborted]);
    tail = gridBeatMutationTail(sceneId);
  }
}

/**
 * 読込みの間に置き場が変わった時の、列と基点だけの読み直し（W10r-1）。書込みが終わるまで待ち、
 * 読んだ後にまた変わっていなければ、その列と基点を採る。本文と版は読込みのものをそのまま使うので触らない。
 * 読み直すまでの読込みの保留は、呼び出し側の読込みの token が持つ。
 * 読んだ後に作業場が入れ替わった（isLoadStale）なら、読んだ列も基点も採らない。
 */
export async function rereadUnplacedBeatList(
  sceneId: string,
  signal: AbortSignal,
  readDoc: () => Promise<{
    version: number;
    unplacedBeatsDoc?: string | null;
  }>,
  // 読込みの本体と同じ条件（作業場の入替え・離脱）で、読んだ列を採らないための判定。
  isLoadStale?: () => boolean,
): Promise<void> {
  for (;;) {
    await waitUntilGridBeatSettled(sceneId, signal);
    if (signal.aborted) return;
    const start = startUnplacedBeatRead(sceneId);
    const doc = await readDoc();
    if (signal.aborted || isLoadStale?.()) return;
    // 読んでいる間にまた変わったら、書込みが終わるまで待ってから読み直す。
    if (isUnplacedBeatReadStale(sceneId, start, doc.unplacedBeatsDoc)) {
      continue;
    }
    loadUnplacedBeatDoc(sceneId, doc.version, doc.unplacedBeatsDoc ?? "[]");
    return;
  }
}
