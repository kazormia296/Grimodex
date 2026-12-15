import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import { saveSceneBeatsOnly, loadSceneFull } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { runGridBeatMutation } from "./gridBeatMutationQueue";
import { handOffSceneVersion } from "../sceneVersionHandoff";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";
import { applyBeatOperation, type BeatOperation } from "./applyBeatOperation";
import { loadBeatOperationTarget } from "./loadBeatOperationTarget";
import { toInlineBeats } from "./inlineBeatContent";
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
      await commitGridBeatChange(sceneId, beatId, {
        kind: "delete",
        before,
      });
      return;
    }
    const content: UnplacedBeat["content"] = [{ type: "text", text: trimmed }];
    await commitGridBeatChange(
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
  return null;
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
  const target = await loadBeatOperationTarget(sceneId);
  if (target.status !== "loaded") {
    throw new Error(`Grid Beat write is rejected: ${target.reason}`);
  }
  const dbBeats = toInlineBeats(target.beats as unknown as UnplacedBeat[]);
  const dbDoc = JSON.stringify(dbBeats);
  const shown = useUnplacedBeatsStore.getState().getBeats(sceneId);
  const base = chooseGridBeatBase(
    shown,
    getUnplacedBeatBasis(sceneId),
    dbBeats,
  );
  if (!base) throw new Error("Grid Beat write is rejected: stale-base");
  const decided = applyBeatOperation(base, target.placedBeatIds, op);
  if (decided.status === "rejected") {
    throw new Error(`Grid Beat write is rejected: ${decided.reason}`);
  }
  // applyBeatOperation は入力の行（読込みで形を確かめた行）と op の行をそのまま返すので、置き場の型として読む。
  const next =
    decided.status === "write"
      ? (decided.beats as unknown as UnplacedBeat[])
      : base;

  const prevIndex = shown.findIndex((beat) => beat.id === beatId);
  const prevRow = prevIndex < 0 ? undefined : shown[prevIndex];
  showGridBeatChange(sceneId, beatId, op);
  const shownDoc = beatDocOf(
    useUnplacedBeatsStore.getState().getBeats(sceneId),
  );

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
      revertGridBeatChange(sceneId, beatId, prevRow, prevIndex);
      throw error;
    }
  }

  const nextDoc = JSON.stringify(toInlineBeats(next));
  // 書いている間に置き場が変わっていたら（読込みや別の操作）、置き場・基点・版の引継ぎに触らない。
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

/** 書けなかった時に、仮に入れた行だけを戻す。置き場の他の変更は残す。 */
function revertGridBeatChange(
  sceneId: string,
  beatId: string,
  prevRow: UnplacedBeat | undefined,
  prevIndex: number,
): void {
  const store = useUnplacedBeatsStore.getState();
  const current: UnplacedBeat[] | undefined = store.sceneBeats[sceneId];
  // 作品の切替で置き場を消した後は、戻す先が無い。
  if (current === undefined) return;
  const at = current.findIndex((beat) => beat.id === beatId);
  let reverted: UnplacedBeat[];
  if (!prevRow) {
    if (at < 0) return;
    reverted = current.filter((beat) => beat.id !== beatId);
  } else if (at >= 0) {
    reverted = current.map((beat) => (beat.id === beatId ? prevRow : beat));
  } else {
    const pos = Math.min(prevIndex, current.length);
    reverted = [...current.slice(0, pos), prevRow, ...current.slice(pos)];
  }
  store.setBeats(sceneId, reverted);
}
