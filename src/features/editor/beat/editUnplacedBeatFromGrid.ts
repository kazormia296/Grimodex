import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import {
  commitGridBeatChange,
  prepareUnplacedBeatsForGrid,
} from "./addUnplacedBeatFromGrid";
import { runGridBeatMutation } from "./gridBeatMutationQueue";
import {
  getConfirmedGridBeat,
  getUnplacedBeatBasis,
} from "./unplacedBeatBasis";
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
  const shown = resolveGridBeat(
    useUnplacedBeatsStore.getState().getBeats(sceneId),
    beatId,
  );
  if (!shown || !writingBeats.has(writingKey(sceneId, beatId))) return shown;
  // この番号の書込みが進んでいる間の表示の行には、まだ確定していない手元の変更が入ることがある。
  // その時は、基点（DB が持つと読んだ行）を基点にする。表示の文はそのまま使う。
  const known = basisRowOf(sceneId, beatId);
  return known ? { ...shown, before: known } : shown;
}

/** 書込みが進んでいる番号（場面と番号の組）の数。表示に未確定の変更が入る間だけ数える。 */
const writingBeats = new Map<string, number>();

function writingKey(sceneId: string, beatId: string): string {
  return `${sceneId}\u0000${beatId}`;
}

async function withBeatWriting<T>(
  sceneId: string,
  beatId: string,
  write: () => Promise<T>,
): Promise<T> {
  const key = writingKey(sceneId, beatId);
  writingBeats.set(key, (writingBeats.get(key) ?? 0) + 1);
  try {
    return await write();
  } finally {
    const count = (writingBeats.get(key) ?? 1) - 1;
    if (count > 0) writingBeats.set(key, count);
    else writingBeats.delete(key);
  }
}

/** 基点（DB が持つと読んだ列）の中の、この番号の行。 */
function basisRowOf(sceneId: string, beatId: string): UnplacedBeat | undefined {
  const doc = getUnplacedBeatBasis(sceneId)?.doc;
  if (!doc) return undefined;
  const parsed: unknown = JSON.parse(doc);
  if (!Array.isArray(parsed)) return undefined;
  const matches = (parsed as UnplacedBeat[]).filter(
    (beat) => beat != null && typeof beat === "object" && beat.id === beatId,
  );
  return matches.length === 1
    ? (JSON.parse(JSON.stringify(matches[0])) as UnplacedBeat)
    : undefined;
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
 * was when the editor opened; when that row is a different beat's (a cancel
 * that runs after another number was opened), this window's last confirmed row
 * for `beatId` is the base instead. The write is refused if the DB row differs.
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

    // 開いた行が同じ番号ならそれを基点にする。別の番号の行が残っていた時（同じ欄で別の番号を開いた後の
    // 取消の保存）は、この番号をこの窓が最後に確定した行を基点にする（取消は元の番号で行う）。
    const expected =
      before.id === beatId ? before : getConfirmedGridBeat(sceneId, beatId);
    const target = resolveGridBeat(
      useUnplacedBeatsStore.getState().getBeats(sceneId),
      beatId,
    );
    if (!target || !expected || expected.id !== beatId) {
      throw new Error(`Grid Beat edit target is unavailable: ${beatId}`);
    }
    if (target.hasRuby) {
      throw new Error(`Grid cannot edit a Beat with ruby: ${beatId}`);
    }

    const op: BeatOperation = trimmed
      ? {
          kind: "edit",
          before: expected,
          content: [{ type: "text", text: trimmed }],
        }
      : { kind: "delete", before: expected };
    await withBeatWriting(sceneId, beatId, () =>
      commitGridBeatChange(sceneId, beatId, op),
    );
  });
}
