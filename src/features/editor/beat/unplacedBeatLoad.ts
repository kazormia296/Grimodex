import type { JSONContent } from "@tiptap/core";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import i18next from "@/lib/i18n";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { treeDocumentKey } from "@/features/editor/document/treeDocumentStorage";
import {
  documentIdFromKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import type { RetainedDraft } from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { hasPendingOrFailedAutoSaveForDocument } from "@/hooks/useAutoSave";
import {
  gridBeatMutationTail,
  isGridBeatMutationRunning,
} from "./gridBeatMutationQueue";
import { toInlineBeats } from "./inlineBeatContent";
import {
  allowBeatDiscard,
  followLoadedBeats,
  isBeatDiscardAllowed,
  revokeBeatDiscard,
  type UnplacedBeat,
  useUnplacedBeatsStore,
} from "./unplacedBeatsStore";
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
      if (retrying || rereading) return;
      hold(false);
      // 読込みが失敗した時も、「再読み込み」の許しを次の読込みへ持ち越さない。許しは場面で共有する
      // ので、別の画面の読込みが続いている間は残す。
      if (!isUnplacedBeatLoading(sceneId)) revokeBeatDiscard(sceneId);
    };
    // 本文の確定と列の読み直しのうち、後に終わった方で一度だけ判定する。
    const checkUnsaved = () => {
      if (cancelled || retrying || rereading || !onUnsaved) return;
      // 読込みの間に打った字が置き場にあれば、未保存の印を付け直す。Grid の書込みの途中は、置き場が
      // 基点より先に進むので、書込みが終わってから判定する。
      if (hasUnsavedUnreadableBeats(sceneId)) onUnsaved();
      else if (isGridBeatMutationRunning(sceneId))
        void waitUntilGridBeatSettled(
          sceneId,
          new AbortController().signal,
        ).then(checkUnsaved);
      else if (hasUnsavedBeatEdits(sceneId)) onUnsaved();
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
  const rows = toInlineBeats(
    beats.filter((beat) => beat != null && typeof beat === "object"),
  );
  const store = useUnplacedBeatsStore.getState();
  const kept = store
    .getBeats(sceneId)
    .filter(
      (beat) => keptIds.has(beat.id) && !rows.some((b) => b.id === beat.id),
    );
  // 基点が無い列は、欄の字が保存済みかを確かめられないので、未保存と同じに扱う。
  followLoadedBeats(
    sceneId,
    rows,
    !getUnplacedBeatBasis(sceneId) || hasUnsavedBeatEdits(sceneId),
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

/**
 * 作者が捨てると選んだ編集を、手元の列から外す。次の読込みまで待つと、その間の追加や Grid の書込みが、
 * 捨てた字と一緒に残る。読込みの後も残す追加分（keepBeatsThroughLoad）は外さない。
 */
export function discardBeatEdits(sceneId: string): void {
  const basis = getUnplacedBeatBasis(sceneId);
  if (!basis || !hasUnsavedBeatEdits(sceneId)) return;
  allowBeatDiscard(sceneId);
  setLoadedBeats(sceneId, JSON.parse(basis.doc));
}

/**
 * 置き場に、読んだ列で置き換わる未保存の編集がある。基点（この窓が読んだ列、または書いて成功した列）と
 * 比べる。読込みの後も残す追加分（keepBeatsThroughLoad）だけの違いは数えない。基点が無い場面は false。
 */
function hasUnsavedBeatEdits(sceneId: string): boolean {
  const basis = getUnplacedBeatBasis(sceneId);
  if (!basis) return false;
  const rows = useUnplacedBeatsStore.getState().getBeats(sceneId);
  return (
    beatDocOfList(rows) !== basis.doc &&
    beatDocOfList(rows.filter(({ id }) => !keptIds.has(id))) !== basis.doc
  );
}

/**
 * 「戻す」の選ぶ画面を出す時の列。読込みの間に打った行・外した行は、読んだ時の行で返す。戻す処理は、
 * この列から変わった行を今の版のまま残す（mergeRestoredBeats）。
 */
export function beatsBeforeTyping(sceneId: string): UnplacedBeat[] {
  const now = useUnplacedBeatsStore.getState().getBeats(sceneId);
  const basis = getUnplacedBeatBasis(sceneId);
  if (!basis) return now;
  const read = JSON.parse(basis.doc) as UnplacedBeat[];
  const readIds = new Set(read.map(({ id }) => id));
  return [
    ...read.map((row) => {
      const current = now.find(({ id }) => id === row.id);
      return current && beatDocOfList([current]) === JSON.stringify([row])
        ? current
        : row;
    }),
    ...now.filter(({ id }) => !readIds.has(id)),
  ];
}

// 場面ごとの、変換中の欄と、変換の終わりを待つ処理。
const composing = new Map<
  string,
  { fields: Set<string>; waiting: Set<() => void> }
>();

/** 欄の変換の始まりと、確定した字を置き場へ入れた後に呼ぶ。待つ処理は、場面の変換中の欄が無くなってから進める。 */
export function setBeatComposing(
  sceneId: string,
  active: boolean,
  field = "",
): void {
  const current = composing.get(sceneId);
  if (active) {
    if (current) current.fields.add(field);
    else
      composing.set(sceneId, {
        fields: new Set([field]),
        waiting: new Set(),
      });
    return;
  }
  if (!current?.fields.delete(field) || current.fields.size) return;
  composing.delete(sceneId);
  current.waiting.forEach((resume) => resume());
}

function waitForBeatComposition(
  sceneId: string,
  signal: AbortSignal,
): Promise<void> | null {
  const waiting = composing.get(sceneId)?.waiting;
  if (!waiting || signal.aborted) return null;
  return new Promise((resolve) => {
    waiting.add(resolve);
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** 場面の本文と同じ帯（1 本）で、外の変更と未保存の字のどちらを使うかを選ばせる。 */
function raiseSceneConflict(sceneId: string): void {
  useExternalWriteStore.getState().pushConflict({
    documentKey: treeDocumentKey(sceneId),
    sceneId,
    domain: "tree",
    opType: "node.update",
    entityId: sceneId,
  });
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

/**
 * 読んだ列をそのまま置き場に入れず、列の読み直し（rereadUnplacedBeatList）で照合するか。読んでいる間に
 * 置き場が変わった時と、読む前から未保存の編集がある時。編集を全部下書きが持つ時と、作者が「再読み込み」を
 * 選んだ時は、読んだ列を採る。照合する時は、手元の列を読んだ本文（readBody）と組にする関数を返す。
 */
export function prepareBeatCollation(
  key: DocumentKey,
  start: UnplacedBeatReadStart,
  unplacedBeatsDoc: string | null | undefined,
  draft: RetainedDraft | undefined,
  readBody: () => unknown,
): (() => void) | null {
  const sceneId = documentIdFromKey(key);
  const stale = isUnplacedBeatReadStale(sceneId, start, unplacedBeatsDoc);
  if (!hasUnsavedBeatEdits(sceneId) || isBeatDiscardAllowed(sceneId)) {
    return stale ? () => {} : null;
  }
  // 同じ場面の別の画面が未保存なら、手元の列はその画面の本文と組になっている。
  if (useEditorSessionStore.getState().isDocumentDirty(key)) return () => {};
  const held = draft?.base.beats;
  if (
    !stale &&
    held &&
    beatDocOfList(held.list) ===
      beatDocOfList(useUnplacedBeatsStore.getState().getBeats(sceneId))
  ) {
    return null;
  }
  const basis = getUnplacedBeatBasis(sceneId)?.doc ?? "[]";
  return pairBeatsWithBody(sceneId, {
    read: JSON.parse(basis),
    stored: JSON.parse(readBeatDoc(unplacedBeatsDoc) ?? "[]"),
    body: readBody(),
    // 下書きを退避した後に保存が進んでいれば、下書きの本文にある行は、もう手元で扱い終えている。
    draftBody: held && held.readDoc !== basis ? null : draft?.prosemirror,
    draftRows: held?.list ?? [],
    bodySettled: !!draft || !hasPendingOrFailedAutoSaveForDocument(key),
  });
}

interface BeatPairing {
  /** 基点の行。この窓が前に読んだか、書いて成功した列。 */
  read: UnplacedBeat[];
  /** 今の DB の列の行。 */
  stored: UnplacedBeat[];
  /** 今の DB の本文。 */
  body: unknown;
  /** 保存できなかった本文と、それと組の列。 */
  draftBody: unknown;
  draftRows: UnplacedBeat[];
  /** 退いた画面の保存が、DB の本文をこの後に替えない。 */
  bodySettled: boolean;
}

/**
 * ビートの配置と取り外しは、本文と列の両方を変える。その本文が手元から外れた（下書きにある）か、外で
 * 本文へ移された後に列だけを持ち続ける時、DB の本文と組になるように行を揃える。打った字の行は変えない。
 * - 本文にもある行は、手元の列から外す。下書きにも本文にも無い字があれば、本文のビートとは別の行にする。
 * - 下書きの本文に配置した行は、DB の本文にも手元の列にも無ければ、基点の行を足す。基点にも無ければ、外で
 *   本文から列へ移された行を足す。
 */
function pairBeatsWithBody(
  sceneId: string,
  { read, stored, body, draftBody, draftRows, bodySettled }: BeatPairing,
): () => void {
  const placed = placedRows(body);
  const drafted = placedRows(draftBody);
  const find = (rows: UnplacedBeat[], id: string) =>
    rows.find((row) => row.id === id);
  /** 本文にもある行。本文の保存が走り得る間は、基点に無い行（本文から外した行）は数えない。 */
  const isPlaced = ({ id }: UnplacedBeat) =>
    !!find(placed, id) && (bodySettled || !!find(read, id));
  /** その中身を、外の変更・下書き・本文のどれかが持つ。 */
  const isHeld = (row: UnplacedBeat) => {
    const basis = find(read, row.id);
    const before = basis
      ? !find(stored, row.id) && basis
      : find(draftRows, row.id);
    return [before, find(placed, row.id)].some(
      (other) => other && beatText(other) === beatText(row),
    );
  };
  return () => {
    const store = useUnplacedBeatsStore.getState();
    const now = store.getBeats(sceneId);
    const kept = now.filter((row) => !isPlaced(row) || !isHeld(row));
    const returned = [
      ...read,
      ...stored.filter(({ id }) => !find(read, id)),
    ].filter(
      ({ id }) => find(drafted, id) && !find(now, id) && !find(placed, id),
    );
    if (kept.length !== now.length || returned.length) {
      store.setBeats(sceneId, [...kept, ...returned], "load");
    }
    const typed = kept.filter(isPlaced);
    if (!typed.length) return;
    const separate = (source?: "load") => {
      const ids = new Set(typed.map(({ id }) => id));
      store.setBeats(
        sceneId,
        store
          .getBeats(sceneId)
          .map((row) =>
            ids.has(row.id) ? { ...row, id: crypto.randomUUID() } : row,
          ),
        source,
      );
    };
    // 番号を替えると欄が作り直されるので、変換中なら、確定した字が置き場に入ってから替える。
    // その時は読込みが終わっていることがあるので、編集と同じに知らせて、未保存の印を付ける。
    const waiting = composing.get(sceneId)?.waiting;
    if (waiting) waiting.add(() => separate());
    else separate("load");
  };
}

/** 本文に置かれたビートを、列の行の形で返す。引用などの中にあるビートも含む。 */
function placedRows(body: unknown): UnplacedBeat[] {
  const nodes = (body as JSONContent | null | undefined)?.content ?? [];
  return nodes.flatMap((node) =>
    node.type === "sceneBeat" && node.attrs?.id
      ? [{ ...node.attrs, content: node.content ?? [] } as UnplacedBeat]
      : placedRows(node),
  );
}

/** 開閉と番号を除いた、行の中身。 */
function beatText(row: UnplacedBeat): string {
  const [{ beatType, pov, content }] = toInlineBeats([row]);
  return JSON.stringify([beatType, pov ?? null, content]);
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
 * 今の DB の列を基点にできた時だけ true（帯を出した時、中断した時、読めない列の時は false）。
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
  // 書込みが終わった後の手元の列を、読込みの本文と組にする（prepareBeatCollation）。
  collate?: () => void,
): Promise<boolean> {
  let pair = collate;
  for (;;) {
    await waitUntilGridBeatSettled(sceneId, signal);
    if (signal.aborted || isLoadStale?.()) return false;
    pair?.();
    pair = undefined;
    const start = startUnplacedBeatRead(sceneId);
    const doc = await readDoc().catch((error: unknown) => {
      // 今の DB の列を確かめられない。未保存の編集があれば、書く前に帯で選ばせる。
      if (!signal.aborted && !isLoadStale?.() && hasUnsavedBeatEdits(sceneId)) {
        raiseSceneConflict(sceneId);
      }
      throw error;
    });
    if (signal.aborted || isLoadStale?.()) return false;
    // 読んでいる間にまた変わったら、書込みが終わるまで待ってから読み直す。
    if (isUnplacedBeatReadStale(sceneId, start, doc.unplacedBeatsDoc)) {
      continue;
    }
    // 読んでいる間に打った字は、読んだ列で置き換えない。外の変更が無ければ（読んだ列が基点と同じ）、
    // 字をそのまま残す。外の変更があれば、変換が終わってから帯で選ばせる。
    const read = readBeatDoc(doc.unplacedBeatsDoc);
    if (
      read != null &&
      hasUnsavedBeatEdits(sceneId) &&
      !isBeatDiscardAllowed(sceneId) &&
      read !== beatDocOfList(useUnplacedBeatsStore.getState().getBeats(sceneId))
    ) {
      if (read === getUnplacedBeatBasis(sceneId)?.doc) {
        recordUnplacedBeatBasis(sceneId, doc.version, read);
        return true;
      }
      const composed = waitForBeatComposition(sceneId, signal);
      if (composed) {
        await composed;
        continue;
      }
      raiseSceneConflict(sceneId);
      return false;
    }
    return loadUnplacedBeatDoc(
      sceneId,
      doc.version,
      doc.unplacedBeatsDoc ?? "[]",
    );
  }
}
