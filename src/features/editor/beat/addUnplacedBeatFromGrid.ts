import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import { buildUnplacedBeatPreview } from "./unplacedBeatPreview";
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

/** 保存の失敗では、この操作の分だけを今の列で戻す。列を丸ごと戻すと、待ちの間の分が消える。 */
export function revertGridBeat(
  sceneId: string,
  beatId: string,
  prevBeats: UnplacedBeat[],
  written: UnplacedBeat | undefined,
  opened: number | null,
): void {
  // 作品の切替で置き場を消した後は、戻す先が無い。
  if (!hasHydratedScene(sceneId)) return;
  const store = useUnplacedBeatsStore.getState();
  const current = store.getBeats(sceneId);
  if (!Array.isArray(current)) return;
  const original = prevBeats.find((beat) => beat.id === beatId);
  // 本文がこの操作のままの行だけを戻し、種別などの後の変更は残す。
  let changed = false;
  const next = current.flatMap((beat) => {
    if (!written || beat?.id !== beatId || beat.content !== written.content)
      return [beat];
    changed = true;
    if (!original) return [];
    return [
      beat === written ? original : { ...beat, content: original.content },
    ];
  });
  // 行が無くなっていれば（削除の失敗、読込み）元の位置へ戻す。番号があれば今の行を残す。
  if (original && !current.some((beat) => beat?.id === beatId)) {
    next.splice(prevBeats.indexOf(original), 0, original);
    changed = true;
  }
  const sameTree = () =>
    opened === useTreeStore.getState().hydratedWorkspaceOpenRevision;
  // 複製も同じ本文を持つ。実際に戻した時だけ書き、開き直した後は中央経由の表示更新も止める。
  try {
    if (changed) store.setBeats(sceneId, next, sameTree() ? "user" : "load");
  } catch {
    // 書換え後の同期通知先で表示を作れなくても、元の保存例外を返す。
  }
  // 同期通知の後でもう一度確かめる。
  if (!sameTree()) return;
  // 知らせが届かない時も、カードの表示は今の列に合わせる。
  let preview;
  try {
    preview = buildUnplacedBeatPreview(next);
  } catch {
    // 不正な行で保存の例外を覆わない。表示は書き換えない。
    return;
  }
  const { unplacedBeatPreview: unplaced, unplacedBeatIds } = preview;
  useTreeStore
    .getState()
    .setNodePreview(sceneId, { unplaced, unplacedBeatIds });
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
    if (prevBeats.filter((beat) => beat.id === beatId).length > 1) {
      throw new Error(`Grid Beat edit target is unavailable: ${beatId}`);
    }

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
    const opened = useTreeStore.getState().hydratedWorkspaceOpenRevision;
    let unplacedBeatPreview: string | null;
    let unplacedBeatIds: string[] | undefined;
    let contentVersion: number;
    try {
      ({ unplacedBeatPreview, unplacedBeatIds, contentVersion } =
        await saveSceneBeatsOnly(sceneId, {
          unplacedBeatsDoc,
          projectId: writeSnapshot.projectId,
          baseVersion: writeSnapshot.baseVersion,
        }));
    } catch (error) {
      revertGridBeat(sceneId, beatId, prevBeats, written, opened);
      throw error;
    }
    handOffSceneVersion(sceneId, {
      from: writeSnapshot.baseVersion,
      to: contentVersion,
      unplacedBeatsDoc,
    });
    useTreeStore.getState().setNodePreview(sceneId, {
      unplaced: unplacedBeatPreview,
      unplacedBeatIds,
    });
  });
}
