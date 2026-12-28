import { guardBeatDraft } from "./beatDraftGuard";

interface Draft {
  id: string;
  release: (remaining: number) => void;
  generation: number;
  text: string;
  saving?: { generation: number; text: string };
  failed?: boolean;
  close?: () => void;
  stopWatching?: () => void;
}
const drafts = new Map<string, Draft>();
export const getBeatDraft = (field: string) => drafts.get(field);
// 欄を閉じずに稿を解放する（列の非表示・Matrix の取外し）。保存中の稿は未発行分だけ取り消し、
// 保存に失敗した稿は取消か再試行まで残す。
export function finishBeatDrafts(match: (field: string) => boolean) {
  for (const [field, draft] of [...drafts])
    if (match(field) && !draft.failed) void finishBeatDraft(field, draft);
}
// 稿の field は [場面の範囲, 列] の JSON。列が読めなければ null。
export function beatFieldColumn(field: string): unknown {
  try {
    return (JSON.parse(field) as unknown[])[1] ?? null;
  } catch {
    return null;
  }
}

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
    draft.failed = false;
    try {
      await save(text.trim());
    } catch {
      draft.failed = true;
      return;
    } finally {
      draft.saving = undefined;
    }
    if (draft.generation !== generation) return;
  }
  releaseBeatDraft(field, draft);
}

export function releaseBeatDraft(field: string, draft: Draft) {
  if (drafts.get(field)?.id !== draft.id) return;
  drafts.delete(field);
  draft.stopWatching?.();
  draft.release(drafts.size);
  draft.close?.();
}
