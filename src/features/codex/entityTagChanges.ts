/**
 * Codex の項目・断片のタグを、「足す・外す」の操作として保存する。
 *
 * 画面の一覧は、他の詳細欄・Undo・MCP がタグを変えても新しくならない。手元の一覧を
 * 丸ごと書くと、その間の変更が黙って戻るので、書く直前に DB の今の集合を読んで
 * 操作を当てはめる。`entity_tags_set` は全件の置換で版の照合が無いため、読みと
 * 書きの間に別の process が同じ項目のタグを書いた場合は、その分が失われる。
 * 同じ画面（renderer）の中の操作は、項目ごとに順番に並べる。
 *
 * 読んでから書くので、書き先の project は操作の時点で決め、project の切替や終了は
 * この列の完了を待つ。切替の間は新しい読み取りが拒まれるので、列の失敗で切替を
 * 止めない（失敗は呼び出し側が知らせる）。
 */
import {
  listEntryTags,
  listSnippetEntryTags,
  setEntryTags,
  setSnippetEntryTags,
  type CodexTag,
} from "./tagApi";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";

export type TaggedEntityKind = "codex" | "snippet";

export interface EntityTagChange {
  add?: readonly string[];
  remove?: readonly string[];
}

export interface AppliedEntityTagChange {
  /** 書いた後に DB から読んだ集合。読み直せなければ null（保存は済んでいる）。 */
  tags: CodexTag[] | null;
  /** この操作で実際に足した・外した id（Undo はこれを逆にする）。 */
  added: string[];
  removed: string[];
}

const chains = new Map<string, Promise<unknown>>();

export function listEntityTags(
  kind: TaggedEntityKind,
  entityId: string,
): Promise<CodexTag[]> {
  return kind === "codex"
    ? listEntryTags(entityId)
    : listSnippetEntryTags(entityId);
}

async function applyNow(
  kind: TaggedEntityKind,
  entityId: string,
  change: EntityTagChange,
  projectId: string,
): Promise<AppliedEntityTagChange> {
  const current = (await listEntityTags(kind, entityId)).map((tag) => tag.id);
  const remove = new Set(change.remove ?? []);
  const removed = current.filter((id) => remove.has(id));
  const added = (change.add ?? []).filter(
    (id) => !current.includes(id) && !remove.has(id),
  );
  if (added.length > 0 || removed.length > 0) {
    const next = [...current.filter((id) => !remove.has(id)), ...added];
    const set = kind === "codex" ? setEntryTags : setSnippetEntryTags;
    await set(entityId, next, { projectId });
  }
  const tags = await listEntityTags(kind, entityId).catch(() => null);
  return { tags, added, removed };
}

export function applyEntityTagChange(
  kind: TaggedEntityKind,
  entityId: string,
  change: EntityTagChange,
): Promise<AppliedEntityTagChange> {
  const key = `${kind}\u0000${entityId}`;
  const projectId = getCurrentProjectId();
  const run = (chains.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => applyNow(kind, entityId, change, projectId));
  chains.set(key, run);
  void run
    .finally(() => {
      if (chains.get(key) === run) chains.delete(key);
    })
    .catch(() => {
      // 失敗の扱いは呼び出し側が持つ。
    });
  void trackPendingEditorWrite(
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}
