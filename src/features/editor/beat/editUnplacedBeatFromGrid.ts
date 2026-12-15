import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import {
  commitGridBeatChange,
  prepareUnplacedBeatsForGrid,
} from "./addUnplacedBeatFromGrid";
import { runGridBeatMutation } from "./gridBeatMutationQueue";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";
import type { BeatOperation } from "./applyBeatOperation";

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

/**
 * Load the full text by the ID captured on double-click. A removed Beat
 * must not be replaced by the next Beat at the same preview position.
 * The returned `before` is the row as opened; the save compares it with the
 * DB row and refuses to write when another window has changed that row.
 */
export async function loadBeatTextById(
  sceneId: string,
  beatId: string,
): Promise<{
  id: string;
  text: string;
  hasRuby: boolean;
  before: UnplacedBeat;
} | null> {
  if (!beatId) return null;
  await prepareUnplacedBeatsForGrid(sceneId);
  return resolveGridBeat(
    useUnplacedBeatsStore.getState().getBeats(sceneId),
    beatId,
  );
}

function resolveGridBeat(beats: UnplacedBeat[], beatId: string) {
  // 更新・削除は同じ番号の全件に及ぶので、表示外や空欄も含めて数える。
  const matches = beats.filter((beat) => beat.id === beatId);
  if (matches.length !== 1) return null;
  const [target] = matches;
  const text = beatToPlainText(target);
  if (!text.trim()) return null;
  return {
    id: target.id,
    text,
    hasRuby: containsRuby(target.content),
    before: JSON.parse(JSON.stringify(target)) as UnplacedBeat,
  };
}

/**
 * Replace a Beat's content with plain text (or remove it if empty).
 * Saves immediately and updates the Grid preview. `before` is the row as it
 * was when the editor opened; the write is refused if the DB row differs.
 *
 * NOTE: any inline marks on the original beat are lost — the full editor is
 * the authoritative place for rich editing.
 */
export async function editUnplacedBeatFromGrid(
  sceneId: string,
  beatId: string,
  newText: string,
  before: UnplacedBeat,
): Promise<void> {
  await runGridBeatMutation(sceneId, async () => {
    const trimmed = newText.trim();
    await prepareUnplacedBeatsForGrid(sceneId);
    if (blockUnplacedBeatEditing(sceneId)) {
      throw new Error("Unplaced beats are locked by an inline AI diff");
    }

    const target = resolveGridBeat(
      useUnplacedBeatsStore.getState().getBeats(sceneId),
      beatId,
    );
    if (!target || before.id !== beatId) {
      throw new Error(`Grid Beat edit target is unavailable: ${beatId}`);
    }
    if (target.hasRuby) {
      throw new Error(`Grid cannot edit a Beat with ruby: ${beatId}`);
    }

    const op: BeatOperation = trimmed
      ? { kind: "edit", before, content: [{ type: "text", text: trimmed }] }
      : { kind: "delete", before };
    await commitGridBeatChange(sceneId, beatId, op);
  });
}
