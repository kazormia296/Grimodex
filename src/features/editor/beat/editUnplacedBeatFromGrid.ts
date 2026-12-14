import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import { saveSceneBeatsOnly } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  prepareUnplacedBeatsForGrid,
  revertGridBeat,
  type GridBeatWriteSnapshot,
} from "./addUnplacedBeatFromGrid";
import { runGridBeatMutation } from "./gridBeatMutationQueue";
import { handOffSceneVersion } from "../sceneVersionHandoff";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";

export function beatToPlainText(beat: UnplacedBeat): string {
  return (beat.content ?? [])
    .map((n) => (typeof n.text === "string" ? n.text : ""))
    .join("");
}

/**
 * Grid の欄は文字だけを扱う。ルビを含むビートを書き換えると親文字と読みの両方が消えるので、
 * Grid では編集させない（問 105）。以前の欄の block の中も見る。
 */
function containsRuby(nodes: unknown): boolean {
  return (
    Array.isArray(nodes) &&
    nodes.some(
      (node: { type?: string; content?: unknown } | null) =>
        node?.type === "ruby" || containsRuby(node?.content),
    )
  );
}

async function hydrateIfEmpty(
  sceneId: string,
): Promise<{ beats: UnplacedBeat[]; writeSnapshot: GridBeatWriteSnapshot }> {
  const writeSnapshot = await prepareUnplacedBeatsForGrid(sceneId);
  return {
    beats: useUnplacedBeatsStore.getState().getBeats(sceneId),
    writeSnapshot,
  };
}

/**
 * Load the full text by the ID captured on double-click. A removed Beat
 * must not be replaced by the next Beat at the same preview position.
 */
export async function loadBeatTextById(
  sceneId: string,
  beatId: string,
): Promise<{ id: string; text: string; hasRuby: boolean } | null> {
  if (!beatId) return null;
  const { beats } = await hydrateIfEmpty(sceneId);
  return resolveGridBeat(beats, beatId);
}

function resolveGridBeat(beats: UnplacedBeat[], beatId: string) {
  // 更新・削除は同じ番号の全件に及ぶので、表示外や空欄も含めて数える。
  const matches = beats.filter((beat) => beat.id === beatId);
  if (matches.length !== 1) return null;
  const [target] = matches;
  const text = beatToPlainText(target);
  if (!text.trim()) return null;
  return { id: target.id, text, hasRuby: containsRuby(target.content) };
}

/**
 * Replace a Beat's content with plain text (or remove it if empty).
 * Saves immediately and updates the Grid preview.
 *
 * NOTE: any inline marks on the original beat are lost — the full editor is
 * the authoritative place for rich editing.
 */
export async function editUnplacedBeatFromGrid(
  sceneId: string,
  beatId: string,
  newText: string,
): Promise<void> {
  await runGridBeatMutation(sceneId, async () => {
    const trimmed = newText.trim();
    const { writeSnapshot } = await hydrateIfEmpty(sceneId);
    if (blockUnplacedBeatEditing(sceneId)) {
      throw new Error("Unplaced beats are locked by an inline AI diff");
    }

    const store = useUnplacedBeatsStore.getState();
    const prevBeats = store.getBeats(sceneId);
    const target = resolveGridBeat(prevBeats, beatId);
    if (!target) {
      throw new Error(`Grid Beat edit target is unavailable: ${beatId}`);
    }
    if (target.hasRuby) {
      throw new Error(`Grid cannot edit a Beat with ruby: ${beatId}`);
    }

    if (!trimmed) {
      store.removeBeat(sceneId, beatId);
    } else {
      store.updateBeat(sceneId, beatId, {
        content: [{ type: "text", text: trimmed }],
      });
    }

    const beats = store.getBeats(sceneId);
    const written = beats.find((beat) => beat.id === beatId);
    const unplacedBeatsDoc = JSON.stringify(beats);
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
