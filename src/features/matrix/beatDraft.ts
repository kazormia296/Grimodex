import { guardBeatDraft } from "./beatDraftGuard";

interface Draft {
  id: string;
  release: (remaining: number) => void;
  generation: number;
  text: string;
  saving?: { generation: number; text: string };
  close?: () => void;
}
const drafts = new Map<string, Draft>();
export const getBeatDraft = (field: string) => drafts.get(field);

export function markBeatDraft(field: string, text: string, close: () => void) {
  let draft = drafts.get(field);
  if (!draft) {
    const id = crypto.randomUUID();
    draft = { id, generation: 0, text, close, release: guardBeatDraft(id) };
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
  if (drafts.get(field)?.id !== draft.id) return;
  drafts.delete(field);
  draft.release(drafts.size);
  draft.close?.();
}
