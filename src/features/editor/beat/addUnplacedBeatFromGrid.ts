import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import { saveSceneBeatsOnly, loadSceneFull } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { runGridBeatMutation } from "./gridBeatMutationQueue";
import { handOffSceneVersion } from "../sceneVersionHandoff";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";

function hasHydratedScene(sceneId: string): boolean {
  return Object.prototype.hasOwnProperty.call(
    useUnplacedBeatsStore.getState().sceneBeats,
    sceneId,
  );
}

/**
 * 保存に失敗した時は、この操作で変えた 1 件だけを今の列で戻す。列を丸ごと戻すと、保存の間に
 * 読込みや生成が入れた分を消し、次の保存がそれを確定させる。
 */
export function revertGridBeat(
  sceneId: string,
  beatId: string,
  prevBeats: UnplacedBeat[],
  written: UnplacedBeat | undefined,
): void {
  const store = useUnplacedBeatsStore.getState();
  const beats = store.getBeats(sceneId);
  const now = beats.find((beat) => beat.id === beatId);
  // 読込みや別の編集がこの番号を変えていれば、そちらを残す。
  if (now !== written) return;
  const index = prevBeats.findIndex((beat) => beat.id === beatId);
  const next = beats.filter((beat) => beat !== now);
  if (index >= 0) {
    next.splice(now ? beats.indexOf(now) : index, 0, prevBeats[index]);
  }
  store.setBeats(sceneId, next);
}

/**
 * Resolve the full Beat aggregate before opening Grid's local add editor.
 *
 * Strict lifecycle leases block new reads, so a typed add-Beat draft must not
 * defer this prerequisite SELECT until participant flush. An explicit empty
 * array is cached as hydrated; malformed/unavailable data rejects instead of
 * being overwritten as though the scene had no existing Beats.
 */
export interface GridBeatWriteSnapshot {
  projectId: string;
  baseVersion: number;
}

export async function prepareUnplacedBeatsForGrid(
  sceneId: string,
): Promise<GridBeatWriteSnapshot> {
  // Always read the aggregate revision immediately before a mutation. The
  // in-memory beat list may be reused, but its OCC baseline must not be.
  const { unplacedBeatsDoc, projectId, version } = await loadSceneFull(sceneId);
  const parsed: unknown = JSON.parse(unplacedBeatsDoc);
  if (!Array.isArray(parsed)) {
    throw new Error(`Invalid unplaced Beats document for scene: ${sceneId}`);
  }
  if (!hasHydratedScene(sceneId)) {
    useUnplacedBeatsStore
      .getState()
      .setBeats(sceneId, parsed as UnplacedBeat[], "load");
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
    const writeSnapshot = await prepareUnplacedBeatsForGrid(sceneId);
    if (blockUnplacedBeatEditing(sceneId)) {
      throw new Error("Unplaced beats are locked by an inline AI diff");
    }
    const store = useUnplacedBeatsStore.getState();
    const prevBeats = store.getBeats(sceneId);
    const trimmed = text.trim();
    const existing = prevBeats.find((beat) => beat.id === beatId);

    if (!trimmed) {
      if (!existing) return;
      store.removeBeat(sceneId, beatId);
    } else if (existing) {
      store.updateBeat(sceneId, beatId, {
        content: [{ type: "text", text: trimmed }],
      });
    } else {
      store.addBeat(sceneId, {
        id: beatId,
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: trimmed }],
      });
    }

    const written = store.getBeats(sceneId).find((beat) => beat.id === beatId);
    const unplacedBeatsDoc = JSON.stringify(store.getBeats(sceneId));
    let unplacedBeatPreview: string | null;
    let contentVersion: number;
    try {
      ({ unplacedBeatPreview, contentVersion } = await saveSceneBeatsOnly(
        sceneId,
        {
          unplacedBeatsDoc,
          projectId: writeSnapshot.projectId,
          baseVersion: writeSnapshot.baseVersion,
        },
      ));
    } catch (error) {
      revertGridBeat(sceneId, beatId, prevBeats, written);
      throw error;
    }
    handOffSceneVersion(sceneId, {
      from: writeSnapshot.baseVersion,
      to: contentVersion,
      unplacedBeatsDoc,
    });
    useTreeStore
      .getState()
      .setNodePreview(sceneId, { unplaced: unplacedBeatPreview });
  });
}
