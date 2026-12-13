import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import { saveSceneBeatsOnly } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  prepareUnplacedBeatsForGrid,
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
 * Load the full plain-text content of a Beat at the given grid-preview index.
 * Returns null if not found (scene without beats, index out of range).
 */
export async function loadBeatTextByIndex(
  sceneId: string,
  index: number,
): Promise<{ id: string; text: string; hasRuby: boolean } | null> {
  const { beats } = await hydrateIfEmpty(sceneId);
  // 一覧の番号は、文字の無いビートを飛ばして数える（extractUnplacedBeatPreview）。
  const target = beats.filter((beat) => beatToPlainText(beat).trim())[index];
  if (!target) return null;
  return {
    id: target.id,
    text: beatToPlainText(target),
    hasRuby: containsRuby(target.content),
  };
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
    const target = prevBeats.find((b) => b.id === beatId);
    if (!target) {
      throw new Error(`Grid Beat edit target is unavailable: ${beatId}`);
    }
    if (containsRuby(target.content)) {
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
    const unplacedBeatsDoc = JSON.stringify(beats);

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
      store.setBeats(sceneId, prevBeats);
      throw error;
    }
    handOffSceneVersion(sceneId, {
      from: writeSnapshot.baseVersion,
      to: contentVersion,
      unplacedBeatsDoc,
    });

    if (store.getBeats(sceneId) !== beats) return;
    useTreeStore.getState().setNodePreview(sceneId, {
      unplaced: unplacedBeatPreview,
      unplacedBeatIds,
    });
  });
}
