import { registerQuiescenceParticipant } from "@/application/lifecycle/quiescenceParticipants";
import { beatDrafts } from "@/lib/editorQuiescence";

interface Draft {
  id: string;
  generation: number;
  text: string;
  saving?: { generation: number; text: string };
  release: () => void;
  close?: () => void;
}
const drafts = new Map<string, Draft>();
export const getBeatDraft = (field: string) => drafts.get(field);

export function markBeatDraft(field: string, text: string, close: () => void) {
  let draft = drafts.get(field);
  if (!draft) {
    const id = crypto.randomUUID();
    beatDrafts.dirty = true;
    const release = registerQuiescenceParticipant({
      id: `matrix-beat:${id}`,
      flush: () => Promise.reject(new Error("Unresolved beat draft")),
    });
    draft = { id, generation: 0, text, release, close };
    drafts.set(field, draft);
  }
  draft.text = text;
  draft.generation++;
  return draft;
}

export async function finishBeatDraft(
  field: string,
  draft: Draft,
  save?: (text: string) => Promise<void>,
) {
  const { generation, text } = draft;
  if (draft.saving) {
    if (!save && generation !== draft.saving.generation) {
      // 未発行分だけを取り消す。保存が失敗したら発行時の稿を再提示する。
      Object.assign(draft, draft.saving);
      draft.close?.();
    }
    return;
  }
  if (save) {
    draft.saving = { generation, text };
    try {
      await save(text.trim());
    } catch {
      return;
    } finally {
      draft.saving = undefined;
    }
    if (draft.generation !== generation) return;
  }
  if (drafts.get(field) !== draft) return;
  draft.release();
  drafts.delete(field);
  beatDrafts.dirty = drafts.size > 0;
  draft.close?.();
}
