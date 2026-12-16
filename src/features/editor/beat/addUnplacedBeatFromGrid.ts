import {
  isUnplacedBeatListReplacedSince,
  unplacedBeatListMark,
  useUnplacedBeatsStore,
} from "./unplacedBeatsStore";
import type { UnplacedBeat, UnplacedBeatListMark } from "./unplacedBeatsStore";
import { saveSceneBeatsOnly, loadSceneFull } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { runGridBeatMutation, withBeatWriting } from "./gridBeatMutationQueue";
import { handOffSceneVersion } from "../sceneVersionHandoff";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";
import { applyBeatOperation, type BeatOperation } from "./applyBeatOperation";
import { toInlineBeats } from "./inlineBeatContent";
import { loadBeatOperationTarget } from "./loadBeatOperationTarget";
import { buildUnplacedBeatPreview } from "./unplacedBeatPreview";
import {
  beatDocOf,
  getConfirmedGridBeat,
  getUnplacedBeatBasis,
  recordConfirmedGridBeat,
  recordUnplacedBeatBasis,
  type UnplacedBeatBasis,
} from "./unplacedBeatBasis";

function hasHydratedScene(sceneId: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    useUnplacedBeatsStore.getState().sceneBeats,
    sceneId,
  );
}

export interface GridBeatWriteSnapshot {
  projectId: string;
  baseVersion: number;
}

/**
 * Resolve the full Beat aggregate before opening Grid's local add editor.
 *
 * Strict lifecycle leases block new reads, so a typed add-Beat draft must not
 * defer this prerequisite SELECT until participant flush. An explicit empty
 * array is cached as hydrated; malformed/unavailable data rejects instead of
 * being overwritten as though the scene had no existing Beats.
 *
 * The write itself reads the DB again (commitGridBeatChange). This function
 * only fills the local list when it has never been hydrated, and records the
 * list it read as the basis for the later write.
 */
export async function prepareUnplacedBeatsForGrid(
  sceneId: string,
): Promise<GridBeatWriteSnapshot> {
  const { unplacedBeatsDoc, projectId, version } = await loadSceneFull(sceneId);
  const parsed: unknown = JSON.parse(unplacedBeatsDoc);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid unplaced Beats document for scene: ${sceneId}`);
  }
  if (!hasHydratedScene(sceneId)) {
    // 壊れた行（null などの要素）は飛ばして開く。setLoadedBeats と同じ判定。
    useUnplacedBeatsStore
      .getState()
      .setBeats(
        sceneId,
        parsed.filter(
          (beat) => beat != null && typeof beat === "object",
        ) as UnplacedBeat[],
        "load",
      );
    recordUnplacedBeatBasis(sceneId, version, beatDocOf(parsed));
  }
  if (!projectId) {
    throw new Error(`Scene project identity is unavailable: ${sceneId}`);
  }
  return { projectId, baseVersion: version };
}

/**
 * Add an unplaced beat to a scene from the Grid panel (no Editor required).
 *
 * Hydrates the in-memory store from DB first when the scene has never been
 * opened in Editor — otherwise the store is empty and we'd overwrite existing
 * beats with just the new one (data-loss bug).
 */
export async function addUnplacedBeatFromGrid(
  sceneId: string,
  text: string,
): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  await saveUnplacedBeatDraftFromGrid(sceneId, crypto.randomUUID(), trimmed);
}

/**
 * Fixed-identity upsert used by Grid's add draft. Repeated generations update
 * the same Beat, and an empty latest generation removes an earlier in-flight
 * add instead of leaving the stale first value behind.
 */
export async function saveUnplacedBeatDraftFromGrid(
  sceneId: string,
  beatId: string,
  text: string,
): Promise<void> {
  await runGridBeatMutation(sceneId, async () => {
    await prepareUnplacedBeatsForGrid(sceneId);
    if (blockUnplacedBeatEditing(sceneId)) {
      throw new Error("Unplaced beats are locked by an inline AI diff");
    }
    // 同じ番号の行が置き場に二つ以上あれば、どれへ当てるか決められないので、書かずに拒む。
    const sameId = useUnplacedBeatsStore
      .getState()
      .getBeats(sceneId)
      .filter((beat) => beat.id === beatId);
    if (sameId.length > 1) {
      throw new Error(`Grid Beat edit target is unavailable: ${beatId}`);
    }
    const trimmed = text.trim();
    // 置き場に同じ番号の行があれば、その行への編集・削除（今までと同じ流れ）。無ければ、この窓がこの番号を最後に確定した行。どちらも無ければ追加。
    const shownRow = useUnplacedBeatsStore
      .getState()
      .getBeats(sceneId)
      .find((beat) => beat.id === beatId);
    const before = shownRow ?? getConfirmedGridBeat(sceneId, beatId);
    if (!trimmed) {
      if (!before) return;
      await withBeatWriting(sceneId, beatId, () =>
        commitGridBeatChange(sceneId, beatId, {
          kind: "delete",
          before,
        }),
      );
      return;
    }
    const content: UnplacedBeat["content"] = [{ type: "text", text: trimmed }];
    await withBeatWriting(sceneId, beatId, () =>
      commitGridBeatChange(
        sceneId,
        beatId,
        before
          ? { kind: "edit", before, content }
          : {
              kind: "add",
              beat: {
                id: beatId,
                beatType: "free",
                pov: null,
                collapsed: false,
                content,
              },
            },
      ),
    );
  });
}

/**
 * 置き場（手元）と DB（今）を、この窓の基点と比べて、操作を当てる配列を決める。
 * 決められない時は null（書かない）。
 */
export function chooseGridBeatBase(
  local: UnplacedBeat[],
  basis: UnplacedBeatBasis | undefined,
  db: UnplacedBeat[],
): UnplacedBeat[] | null {
  const localDoc = beatDocOf(local);
  const dbDoc = beatDocOf(db);
  // 基点が無い時は、手元と DB が同じ時だけ書く。
  if (!basis) return localDoc === dbDoc ? db : null;
  // 手元は基点のまま。別窓の変更を残すため、DB に操作を当てる。
  if (localDoc === basis.doc) return db;
  // DB は基点のまま。手元にだけある未保存の変更を運ぶため、手元に操作を当てる。
  if (dbDoc === basis.doc) return toInlineBeats(local);

  // 両方が変わった時は、基点の全行が手元にそのまま残る場合だけ追加分を運ぶ。
  // 基点の doc は inline 形。旧データで同じ行が複数あっても一件ずつ照合する。
  const remaining = new Map<string, number>();
  const usedIds = new Set(db.map((row) => row.id));
  for (const row of JSON.parse(basis.doc) as UnplacedBeat[]) {
    const json = JSON.stringify(row);
    remaining.set(json, (remaining.get(json) ?? 0) + 1);
    usedIds.add(row.id);
  }
  const added: UnplacedBeat[] = [];
  for (const row of toInlineBeats(local)) {
    const json = JSON.stringify(row);
    const count = remaining.get(json);
    if (count) {
      if (count === 1) remaining.delete(json);
      else remaining.set(json, count - 1);
      continue;
    }
    // 基点と同じ番号なら編集または重複。DB・追加分と重なる番号も運ばない。
    if (typeof row.id !== "string" || !row.id.trim() || usedIds.has(row.id))
      return null;
    usedIds.add(row.id);
    added.push(row);
  }
  return remaining.size ? null : [...db, ...added];
}

/**
 * 拒まれた書込みの理由。書込みの経路の拒否（loadBeatOperationTarget・applyBeatOperation の rejectBeat）と、
 * 版の基点が無い（stale-base）と、保存時の照合の失敗（target-changed）。
 * 型で縛るので、経路に理由を足したら、ここと通知の対応表（gridBeatWriteNotice.ts）も直す。
 */
export type GridBeatWriteReason =
  | "stale-base"
  | "target-changed"
  | "missing-scene"
  | "not-scene"
  | "archived"
  | "missing-binding"
  | "invalid-content"
  | "invalid-beats"
  | "invalid-operation"
  | "placed"
  | "duplicate"
  | "missing"
  | "id-conflict"
  | "changed";

/** 書込みが拒まれた時の例外。文言は従来どおり、理由（reason）を呼び手が取れる。原因（cause）があれば残す。 */
export class GridBeatWriteRejected extends Error {
  readonly reason: GridBeatWriteReason;

  constructor(reason: GridBeatWriteReason, options?: { cause?: unknown }) {
    super(`Grid Beat write is rejected: ${reason}`);
    this.name = "GridBeatWriteRejected";
    this.reason = reason;
    if (options && "cause" in options) {
      Object.defineProperty(this, "cause", {
        configurable: true,
        value: options.cause,
      });
    }
  }
}

/**
 * 保存の照合（場面の版・保存先）で拒まれた書込みの文言の印。tree の書込みが返す文言
 * （domain_writes.rs の check_scene_beats_target）と同じ。
 */
const VERSION_MISMATCH_CODE = "TREE_NODE_VERSION_MISMATCH";

/**
 * 保存で版の照合が外れた時は、理由 target-changed の拒否にする（原因は cause に残す）。
 * ほかの失敗は、そのまま返す。IPC の失敗は文言を変えない（IpcInvokeError も Error）。
 */
function asSaveRejection(error: unknown): unknown {
  if (error instanceof Error && error.message.includes(VERSION_MISMATCH_CODE)) {
    return new GridBeatWriteRejected("target-changed", { cause: error });
  }
  return error;
}

/**
 * Grid の追加・編集・削除を、DB の今の列に当てて書く（W10a-1）。
 * 手元の置き場は表示のために先に変え、書けなかった時はその行だけを戻す。
 */
export async function commitGridBeatChange(
  sceneId: string,
  beatId: string,
  op: BeatOperation,
): Promise<void> {
  // 読みは静的に import する。動的 import にすると、書込みの開始が余分な非同期の境目の後になり、
  // 保存の途中の入力の扱いが master と変わる（試験の時間の前提が崩れる）。起動 JS の増分は予算で扱う。
  const target = await loadBeatOperationTarget(sceneId);
  if (target.status !== "loaded") {
    throw new GridBeatWriteRejected(target.reason);
  }
  const dbBeats = toInlineBeats(target.beats as unknown as UnplacedBeat[]);
  const dbDoc = JSON.stringify(dbBeats);
  const shown = useUnplacedBeatsStore.getState().getBeats(sceneId);
  const base = chooseGridBeatBase(
    shown,
    getUnplacedBeatBasis(sceneId),
    dbBeats,
  );
  if (!base) throw new GridBeatWriteRejected("stale-base");
  const decided = applyBeatOperation(base, target.placedBeatIds, op);
  if (decided.status === "rejected") {
    throw new GridBeatWriteRejected(decided.reason);
  }
  // applyBeatOperation は入力の行（読込みで形を確かめた行）と op の行をそのまま返すので、置き場の型として読む。
  const next =
    decided.status === "write"
      ? (decided.beats as unknown as UnplacedBeat[])
      : base;

  const prevIndex = shown.findIndex((beat) => beat.id === beatId);
  const prevRow = prevIndex < 0 ? undefined : shown[prevIndex];
  showGridBeatChange(sceneId, beatId, op);
  const listMarkWhenShown = unplacedBeatListMark(sceneId);
  const shownRows = useUnplacedBeatsStore.getState().getBeats(sceneId);
  const shownRow = shownRows.find((beat) => beat.id === beatId);
  const shownDoc = beatDocOf(shownRows);

  let saved: Awaited<ReturnType<typeof saveSceneBeatsOnly>> | null = null;
  if (decided.status === "write") {
    try {
      saved = await saveSceneBeatsOnly(sceneId, {
        unplacedBeatsDoc: JSON.stringify(next),
        projectId: target.projectId,
        baseVersion: target.version,
        expectedTarget: target.expectedTarget,
      });
    } catch (error) {
      revertGridBeatChange(
        sceneId,
        beatId,
        prevRow,
        prevIndex,
        shownRow,
        listMarkWhenShown,
      );
      throw asSaveRejection(error);
    }
  }

  const nextDoc = JSON.stringify(toInlineBeats(next));
  // 書いている間に置き場が変わっていたら（読込みや別の操作）、置き場には触らない。行単位の編集だけなら、下の分岐で基点と版を進める。
  const store = useUnplacedBeatsStore.getState();
  if (beatDocOf(store.getBeats(sceneId)) === shownDoc) {
    if (beatDocOf(store.getBeats(sceneId)) !== nextDoc) {
      store.setBeats(sceneId, next, "load");
    }
    if (saved) {
      recordUnplacedBeatBasis(sceneId, saved.contentVersion, nextDoc);
      handOffSceneVersion(sceneId, {
        from: target.version,
        to: saved.contentVersion,
        unplacedBeatsDoc: JSON.stringify(next),
      });
    } else {
      recordUnplacedBeatBasis(sceneId, target.version, dbDoc);
    }
  } else if (
    saved &&
    shownDoc === nextDoc &&
    !isUnplacedBeatListReplacedSince(sceneId, listMarkWhenShown)
  ) {
    // 書いている間に中央が行単位の編集（追加・編集・削除・並べ替え）をしただけなら、置き場には触らず、
    // 基点と版を保存した内容へ進める。置き場の編集は未保存の変更として残り、次の書込みで運ばれる。
    // 表示した列が保存した列と違う時（別窓の変更を運んだ時）と、この場面の置き場を丸ごと入れ替えた時は進めない。
    recordUnplacedBeatBasis(sceneId, saved.contentVersion, nextDoc);
    handOffSceneVersion(sceneId, {
      from: target.version,
      to: saved.contentVersion,
      unplacedBeatsDoc: JSON.stringify(next),
      storeEdited: true,
    });
  }
  if (saved) {
    useTreeStore.getState().setNodePreview(sceneId, {
      unplaced: saved.unplacedBeatPreview,
      unplacedBeatIds: saved.unplacedBeatIds,
    });
  }
  recordConfirmedGridBeat(
    sceneId,
    beatId,
    next.find((beat) => beat.id === beatId) ?? null,
  );
}

/** 表示のために、操作を置き場へ当てる。編集は編集の版を付ける updateBeat を使う。 */
function showGridBeatChange(
  sceneId: string,
  beatId: string,
  op: BeatOperation,
): void {
  const store = useUnplacedBeatsStore.getState();
  if (op.kind === "delete") {
    store.removeBeat(sceneId, beatId);
  } else if (op.kind === "edit") {
    store.updateBeat(sceneId, beatId, { content: op.content });
  } else if (store.getBeats(sceneId).some((beat) => beat.id === beatId)) {
    store.updateBeat(sceneId, beatId, { content: op.beat.content });
  } else {
    store.addBeat(sceneId, op.beat);
  }
}

function refreshPreview(sceneId: string, rows: UnplacedBeat[]) {
  const { unplacedBeatPreview: unplaced, unplacedBeatIds } =
    buildUnplacedBeatPreview(rows);
  useTreeStore
    .getState()
    .setNodePreview(sceneId, { unplaced, unplacedBeatIds });
}

/** 書けなかった時に、仮に入れた行だけを戻す。置き場の他の変更は残す。 */
function revertGridBeatChange(
  sceneId: string,
  beatId: string,
  prevRow: UnplacedBeat | undefined,
  prevIndex: number,
  shownRow: UnplacedBeat | undefined,
  listMark: UnplacedBeatListMark,
): void {
  const store = useUnplacedBeatsStore.getState();
  const current: UnplacedBeat[] | undefined = store.sceneBeats[sceneId];
  // 作品の切替で置き場を消した後は、戻す先が無い。
  if (!current || (!prevRow && !shownRow)) return;
  const at = current.findIndex((beat) => beat.id === beatId);
  // 表示した行（追加・編集）は、表示した時の内容のままかで決める。消した行（削除）は、行が無いままで、
  // 表示の後にこの場面の置き場が丸ごと入れ替わっていない時だけ戻す。入れ替わっていれば、別の窓の列を
  // そのまま残し、表示だけを読み直す（消した行を戻すと、別の窓が消した行が復活する）。
  const unchanged = shownRow
    ? at >= 0 && JSON.stringify(current[at]) === JSON.stringify(shownRow)
    : at < 0 && !isUnplacedBeatListReplacedSince(sceneId, listMark);
  if (!unchanged) {
    // load は購読先に通知しない。置き場に書き戻さず、仮表示だけを読み直した列に合わせる。
    refreshPreview(sceneId, current);
    return;
  }
  const reverted = current.slice();
  if (at < 0 && prevRow) {
    reverted.splice(Math.min(prevIndex, current.length), 0, prevRow);
  } else if (prevRow) {
    reverted[at] = prevRow;
  } else {
    reverted.splice(at, 1);
  }
  store.setBeats(sceneId, reverted);
}
