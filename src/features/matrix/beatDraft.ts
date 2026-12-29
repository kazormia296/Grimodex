import {
  parseChangePayload,
  payloadString,
  payloadStringArray,
} from "@/features/concurrency/changeEventPayload";
import { subscribeExternalWrites } from "@/features/concurrency/externalWriteListReloads";
import {
  beatInputKey,
  beatInputScope,
  type BeatInputScope,
} from "@/features/editor/beat/beatInputState";
import { useTreeStore } from "@/features/tree/treeStore";
import { subscribeTreeNodeDeletions } from "@/features/tree/treeNodeDeletions";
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

// 削除が確定した場面は保存中・保存失敗後の稿も開き直せない。
export function finishBeatDrafts(
  target:
    | ((field: string) => boolean)
    | (BeatInputScope & { deletedIds: readonly string[] }),
) {
  if (!drafts.size) return;
  if (typeof target !== "function") {
    const deleted = new Set(
      target.deletedIds.map((id) => beatInputKey(target, id)),
    );
    for (const [field, draft] of [...drafts]) {
      const scope = beatFieldPart(field, 0);
      if (typeof scope === "string" && deleted.has(scope))
        releaseBeatDraft(field, draft);
    }
    return;
  }
  // 列の非表示・Matrix の取外しでは、保存に失敗した稿は取消か再試行まで残す。
  for (const [field, draft] of [...drafts])
    if (target(field) && !draft.failed) void finishBeatDraft(field, draft);
}

// 稿の field は [場面の範囲, 列] の JSON。
function beatFieldPart(field: string, index: 0 | 1): unknown {
  try {
    return (JSON.parse(field) as unknown[])[index] ?? null;
  } catch {
    return null;
  }
}
export const beatFieldColumn = (field: string) => beatFieldPart(field, 1);

// 再読込で行が消えただけでは破棄しない。外部の削除行は sceneId が null の場合もある。
function watchDeletions() {
  const stopTree = subscribeTreeNodeDeletions((deletedIds) =>
    finishBeatDrafts({ ...beatInputScope(), deletedIds }),
  );
  const stopExternal = subscribeExternalWrites((events) => {
    const scope = beatInputScope();
    const deletedIds: string[] = [];
    const roots: string[] = [];
    for (const event of events) {
      if (event.projectId !== scope.projectId || !isTreeDelete(event)) continue;
      const payload = parseChangePayload(event.payload);
      const id =
        event.entityId ?? event.sceneId ?? payloadString(payload, "id");
      if (id) {
        deletedIds.push(id);
        roots.push(id);
      }
      for (const child of payloadStringArray(payload, "deletedIds"))
        deletedIds.push(child);
    }
    if (deletedIds.length) finishBeatDrafts({ ...scope, deletedIds });
    // 木の folder の削除は配下の場面の id を含まないので、削除された項目が再読込で
    // 木から消えていることを確かめた上で、配下の場面の稿を解放する。
    if (roots.length) releaseGoneScenes(scope, roots);
  });
  return () => {
    stopTree();
    stopExternal();
  };
}

function isTreeDelete(event: { domain: string; opType: string }) {
  return event.domain === "tree" && event.opType === "tree.node.delete";
}

// 配下の場面が再読込で木から消えた稿を解放する（読込中・別の作品の木では判定しない）。
function releaseGoneScenes(scope: BeatInputScope, roots: readonly string[]) {
  const tree = useTreeStore.getState();
  if (tree.isLoading || tree.projectId !== scope.projectId) return;
  const live = new Set(tree.nodes.map((n) => beatInputKey(scope, n.id)));
  // 削除された項目が木に残っていれば、再読込の一時的な消失とみなして何もしない。
  if (roots.every((id) => live.has(beatInputKey(scope, id)))) return;
  for (const [field, draft] of [...drafts]) {
    const key = beatFieldPart(field, 0);
    if (typeof key === "string" && isSameProject(key, scope) && !live.has(key))
      releaseBeatDraft(field, draft);
  }
}

function isSameProject(key: string, scope: BeatInputScope) {
  try {
    const [workspace, projectId] = JSON.parse(key) as unknown[];
    return (
      projectId === scope.projectId &&
      JSON.stringify(workspace) === JSON.stringify(scope.workspace)
    );
  } catch {
    return false;
  }
}
let stopDeletions: (() => void) | undefined;

export function markBeatDraft(field: string, text: string, close: () => void) {
  let draft = drafts.get(field);
  if (!draft) {
    const id = crypto.randomUUID();
    draft = { id, generation: 0, text, close, release: guardBeatDraft(id) };
    drafts.set(field, draft);
    stopDeletions ??= watchDeletions();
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
  if (!drafts.size) {
    stopDeletions?.();
    stopDeletions = undefined;
  }
  draft.stopWatching?.();
  draft.release(drafts.size);
  draft.close?.();
}
