import type { Editor } from "@tiptap/core";
import { blockIfUnlicensed } from "@/features/license/gate";
import {
  blockUnplacedBeatEditing,
  isEditorBusyWithInlineAi,
  isEditorLockedByInlineAiPeer,
} from "../inlineAi/inlineAiPeerGuard";
import { guardInlineAiPending } from "../inlineAi/pendingGuard";
import { getEditorDocumentKey } from "../inlineAi/editorDocumentRegistry";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
// ライセンスゲートは本モジュールの各関数先頭で一括 enforcement する。
// TipTap の editable:false はユーザー DOM 入力しか止めず、commands/dispatch に
// よるプログラム的書き込み（配置ボタン・D&D・SceneBeatNodeView）は素通りする
// ため、エディタ側のゲートだけでは本文編集を塞げない（設計書 §13.2）。
import { BEAT_STREAM_META } from "@/features/editor/GeneratedProseBlockNode";
import { findBeatById, findGeneratedBlockForBeat } from "./insertBeatStream";
import { extractBeatTextFromNode } from "./listPlacedBeats";
import { useUnplacedBeatsStore, type UnplacedBeat } from "./unplacedBeatsStore";
import { isUnplacedBeatLoading } from "./unplacedBeatLoad";
import { useRoleSuggestionsStore } from "./roleSuggestionsStore";
import type { BeatType } from "./beatTypes";

/**
 * Delete only the sceneBeat node. The linked generatedProseBlock (if any)
 * stays in the document; the appendTransaction in GeneratedProseBlockNode
 * will unwrap it on the next tick because its beatId no longer resolves.
 *
 * Returns true if a beat was found and removed.
 */
export function deleteBeatOnly(
  editor: Editor,
  beatId: string,
  sceneId?: string | null,
): boolean {
  if (blockIfUnlicensed()) return false;
  const beat = findBeatById(editor, beatId);
  if (!beat) return false;
  const { tr } = editor.state;
  tr.delete(beat.beatPos, beat.beatPos + beat.beatSize);
  editor.view.dispatch(tr);
  useRoleSuggestionsStore.getState().clearBeat(beatId, sceneId);
  return true;
}

/**
 * Delete the sceneBeat and its linked generatedProseBlock (if it sits as
 * the immediate next sibling). Done in one transaction so undo is one step.
 */
export function deleteBeatAndProse(
  editor: Editor,
  beatId: string,
  sceneId?: string | null,
): boolean {
  if (blockIfUnlicensed()) return false;
  const beat = findBeatById(editor, beatId);
  if (!beat) return false;
  const block = findGeneratedBlockForBeat(editor, beatId);
  const { tr } = editor.state;
  // Delete from the beat's start through the end of the block (or just the
  // beat if there is no block). Higher-position-first ordering isn't needed
  // because we compute one combined range.
  const from = beat.beatPos;
  const to = block
    ? block.blockPos + block.blockSize
    : beat.beatPos + beat.beatSize;
  tr.delete(from, to);
  editor.view.dispatch(tr);
  useRoleSuggestionsStore.getState().clearBeat(beatId, sceneId);
  return true;
}

/**
 * Convert a sceneBeat to a regular paragraph carrying the same inline content.
 * Mentions, bracket-instructions text, and any other inline marks survive.
 *
 * Implementation: replace the sceneBeat node with a paragraph whose content
 * is the beat's content fragment.
 */
export function convertBeatToText(editor: Editor, beatId: string): boolean {
  if (blockIfUnlicensed()) return false;
  const beat = findBeatById(editor, beatId);
  if (!beat) return false;
  const beatNode = editor.state.doc.nodeAt(beat.beatPos);
  if (!beatNode) return false;
  const paragraphType = editor.schema.nodes["paragraph"];
  if (!paragraphType) return false;

  const para = paragraphType.create(null, beatNode.content);
  const { tr } = editor.state;
  tr.replaceWith(beat.beatPos, beat.beatPos + beat.beatSize, para);
  editor.view.dispatch(tr);
  return true;
}

/**
 * Replace the linked generatedProseBlock with a fresh empty block.
 * Uses BEAT_STREAM_META so appendTransaction does not flip modified=true.
 * The caller should then invoke generate() to stream new content.
 */
export function replaceBeatBlock(
  editor: Editor,
  beatId: string,
  sceneId?: string | null,
): boolean {
  if (isEditorLockedByInlineAiPeer(editor)) return false;
  if (blockIfUnlicensed()) return false;
  const block = findGeneratedBlockForBeat(editor, beatId);
  if (!block) return false;
  // リンクされたブロックの直前は対象の beat。空指示の通知は generate() に任せる。
  const beatNode = editor.state.doc.resolve(block.blockPos).nodeBefore;
  if (!beatNode || !extractBeatTextFromNode(beatNode).trim()) return false;

  const blockType = editor.schema.nodes["generatedProseBlock"];
  const paraType = editor.schema.nodes["paragraph"];
  if (!blockType || !paraType) return false;

  const emptyBlock = blockType.create(
    { beatId, modified: false },
    paraType.create(),
  );
  const { tr } = editor.state;
  tr.setMeta(BEAT_STREAM_META, true);
  tr.replaceWith(block.blockPos, block.blockPos + block.blockSize, emptyBlock);
  editor.view.dispatch(tr);
  if (!editor.state.doc.nodeAt(block.blockPos)?.eq(emptyBlock)) return false;
  useRoleSuggestionsStore.getState().clearBeat(beatId, sceneId);
  return true;
}

/**
 * Delete all content between this beat and the next sceneBeat (or doc end).
 * The beat node itself is preserved; only the prose/generated content after it
 * is removed. Returns false if the beat is not found or there is nothing to clear.
 */
export function clearBeatContent(editor: Editor, beatId: string): boolean {
  if (blockIfUnlicensed()) return false;
  const beat = findBeatById(editor, beatId);
  if (!beat) return false;

  const from = beat.beatPos + beat.beatSize;
  const docSize = editor.state.doc.content.size;

  let nextBeatPos: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (
      node.type.name === "sceneBeat" &&
      node.attrs.id !== beatId &&
      pos >= from &&
      nextBeatPos === null
    ) {
      nextBeatPos = pos;
      return false;
    }
    return true;
  });

  const to = nextBeatPos ?? docSize;
  if (from >= to) return false;

  const { tr } = editor.state;
  tr.delete(from, to);
  editor.view.dispatch(tr);
  return true;
}

/** Linear は場面ごとの editor を使い、ペイン用の文書キーを登録しない。 */
export function beatEditorOwner(editor: Editor, sceneId: string) {
  const key = getEditorDocumentKey(editor);
  if (
    key !== null &&
    key !== encodeDocumentKey(documentKeyForEditor("scene", sceneId))
  )
    return null;
  return () =>
    !editor.isDestroyed &&
    editor.isEditable &&
    getEditorDocumentKey(editor) === key;
}

export function placedBeatContent(beat: UnplacedBeat) {
  return {
    type: "sceneBeat",
    attrs: {
      id: beat.id,
      beatType: beat.beatType,
      pov: beat.pov,
      collapsed: false,
    },
    content: beat.content?.length ? beat.content : undefined,
  };
}

/** 未配置から消すのは、本文への挿入を確認できたときだけ。 */
export function placeBeatAtEnd(
  editor: Editor,
  sceneId: string,
  beat: UnplacedBeat,
): boolean {
  if (isEditorBusyWithInlineAi(editor)) {
    guardInlineAiPending();
    return false;
  }
  if (blockUnplacedBeatEditing(sceneId) || blockIfUnlicensed()) return false;
  if (findBeatById(editor, beat.id)) return false;
  editor.commands.insertContentAt(
    editor.state.doc.content.size,
    placedBeatContent(beat),
  );
  if (!findBeatById(editor, beat.id)) return false;
  useUnplacedBeatsStore.getState().removeBeat(sceneId, beat.id);
  return true;
}

/**
 * Move a Placed beat back to the Unplaced list.
 * The sceneBeat node is removed from the doc; its linked generatedProseBlock
 * (if any) stays in the doc and is unwrapped to normal paragraphs by the
 * existing appendTransaction in GeneratedProseBlockNode.
 */
export function unplaceBeat(
  editor: Editor,
  beatId: string,
  sceneId: string,
): boolean {
  if (isUnplacedBeatLoading(sceneId)) return false;
  if (blockUnplacedBeatEditing(sceneId)) return false;
  if (isEditorLockedByInlineAiPeer(editor)) return false;
  if (blockIfUnlicensed()) return false;
  if (isEditorBusyWithInlineAi(editor)) {
    guardInlineAiPending();
    return false;
  }
  const beat = findBeatById(editor, beatId);
  if (!beat) return false;
  const beatNode = editor.state.doc.nodeAt(beat.beatPos);
  if (!beatNode) return false;

  const unplaced: UnplacedBeat = {
    id: beatId,
    beatType: (beatNode.attrs.beatType ?? "free") as BeatType,
    pov: (beatNode.attrs.pov ?? null) as string | null,
    collapsed: false,
    content: (beatNode.content.toJSON() ?? []) as UnplacedBeat["content"],
  };

  const { tr } = editor.state;
  tr.delete(beat.beatPos, beat.beatPos + beat.beatSize);
  editor.view.dispatch(tr);
  if (findBeatById(editor, beatId)) return false;

  // 場面の onTransaction が既に置き場へ加えた場合は二重に加えない。
  const store = useUnplacedBeatsStore.getState();
  if (!store.getBeats(sceneId).some((item) => item.id === beatId)) {
    store.addBeat(sceneId, unplaced);
  }
  return true;
}

/**
 * Move a placed beat (+ its generatedProseBlock if present) to a new position
 * in the document. `targetPos` is a ProseMirror doc position; the beat will be
 * inserted at that position (adjusted for the deletion).
 */
export function moveBeatToPosition(
  editor: Editor,
  beatId: string,
  targetPos: number,
): boolean {
  if (blockIfUnlicensed()) return false;
  if (isEditorBusyWithInlineAi(editor)) {
    guardInlineAiPending();
    return false;
  }
  const beat = findBeatById(editor, beatId);
  if (!beat) return false;

  const beatStart = beat.beatPos;
  const beatEnd = beat.beatPos + beat.beatSize;

  const gen = findGeneratedBlockForBeat(editor, beatId);
  const blockNode = gen ? editor.state.doc.nodeAt(gen.blockPos) : null;
  const rangeEnd =
    gen && blockNode ? gen.blockPos + blockNode.nodeSize : beatEnd;

  if (targetPos > beatStart && targetPos < rangeEnd) return false;

  const moveSize = rangeEnd - beatStart;
  const insertAt =
    targetPos > rangeEnd ? targetPos - moveSize : Math.max(0, targetPos);

  const content = editor.state.doc.slice(beatStart, rangeEnd).content;
  const mtr = editor.state.tr;
  mtr.delete(beatStart, rangeEnd);
  mtr.insert(insertAt, content);
  editor.view.dispatch(mtr);
  return true;
}
