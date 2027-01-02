import type { DocumentKey } from "@/features/editor/document/documentKey";
import {
  retainedDraftFor,
  type RetainedDraft,
} from "@/features/editor/editorSaveRegistry";
import { resolveRetiringEditorSave } from "@/hooks/useAutoSave";
import { beatDocOfList } from "./unplacedBeatBasis";

/**
 * 場面を開き直す読込みで、保存できなかった下書きを取る。退いた画面の保存は本文を下書きから、列を置き場から
 * 取る。列に変更がある下書きは、読込みが置き場の列を替えると組にならないので、その保存を止めて下書きのまま持つ。
 */
export function retainedDraftForLoad(
  key: DocumentKey,
  scope: string,
): RetainedDraft | undefined {
  const draft = retainedDraftFor(key, scope);
  const beats = draft?.base.beats;
  if (beats && beatDocOfList(beats.list) !== beats.readDoc) {
    resolveRetiringEditorSave(key, draft.instanceId, true);
  }
  return draft;
}
