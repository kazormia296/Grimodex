/**
 * ゴミ箱の断片を本文へ入れる時の、言及の今の名前を決める。
 *
 * AI へ渡す文字と同じ判定（visibleMentionNames: hidden・Phase の解決を含む）を使う。
 * 作品の一覧が読めていない時、作品が違う時は名前を作らない（その時、文字に落ちる言及は挿入が断られる）。
 */
import type { Editor } from "@tiptap/core";
import { visibleMentionNames } from "@/features/codex/context/codexMentionAi";
import { useCodexStore } from "@/features/codex/codexStore";
import { getEditorDocumentKey } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { codexMentionIdsOfTrashItem } from "./editorInsert";
import type { TrashItemData } from "./types";

export async function codexNamesForTrashInsert(
  item: TrashItemData,
  editor: Editor,
): Promise<ReadonlyMap<string, string>> {
  const ids = codexMentionIdsOfTrashItem(item);
  if (ids.length === 0) return new Map();
  const projectId = getCurrentProjectId();
  const codex = useCodexStore.getState();
  const rows =
    item.projectId === projectId &&
    codex.completionTargetsProjectId === projectId
      ? codex.completionTargets.map((row) => ({ id: row.id, name: row.name }))
      : [];
  if (rows.length === 0) return new Map();
  return visibleMentionNames(ids, rows, projectId, [sceneIdOfEditor(editor)]);
}

/** 挿入先の画面が映す場面の id（場面の文書でない時は null）。文書キーは `tree:<storage>:<id>`。 */
function sceneIdOfEditor(editor: Editor): string | null {
  const match = getEditorDocumentKey(editor)?.match(
    /^tree:(?:database|file):(.+)$/,
  );
  return match ? decodeURIComponent(match[1]) : null;
}
