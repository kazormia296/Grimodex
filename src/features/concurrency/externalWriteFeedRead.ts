import { db } from "@/db/client";
import { changeEvents } from "@/db/schema";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { armNotificationReload } from "@/features/editor/document/reloadGuard";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  canComparePendingEdits,
  registerExternalWriteTarget,
  useExternalWriteStore,
} from "./externalWriteStore";
import { setUnseenWriteDelivery } from "./keepConflictHold";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";

export type ChangeEventRow = typeof changeEvents.$inferSelect;

/**
 * The feed reads `change_events` as an own-data-read (O-2). Its D2a refusal is
 * temporary from activation stage 2 to stage 7 (and lasting while
 * unavailable), and the renderer cannot tell them apart, so the poll keeps
 * its cursor and retries for about two minutes (longer than the bounded
 * stages), then stops: a finite retry, never an endless one (Negative (11);
 * DR-DA2B-R5). A new Project open starts it again. A stale tick's refusal
 * (its feed was stopped or replaced meanwhile) is not counted: the poll's
 * catch returns before `noteDeniedPoll` when the tick is no longer
 * authoritative, so it never spends the new feed's budget.
 */
const MAX_DENIED_POLLS = 160;
let deniedPolls = 0;
/** 履歴を消した、作品の復元の通知の sequence の最大。 */
let clearedRestoreSequence = 0;
const deliveredSequences = new Map<string, number>();

/**
 * A new feed (or a stopped one) starts with the whole retry budget and no
 * memory of handled restores.
 */
export function resetFeedReadState(): void {
  deniedPolls = 0;
  clearedRestoreSequence = 0;
  setUnseenWriteDelivery(null);
  deliveredSequences.clear();
}

/**
 * ほかの session の作品の復元の通知を読んだら、この窓の「元に戻す・やり直し」の
 * 履歴を全部消す（復元した窓も自分の履歴を消す）。ここに届く行は、ほかの
 * session のもの。同じ行を読み直しても、二度は消さない。
 *
 * 段だけを空にし、再生中の印は変えない。再生中の段は、途中でその印を読む。
 */
export function clearHistoryForRestore(rows: readonly ChangeEventRow[]): void {
  for (const row of rows) {
    if (
      row.opType === "project.snapshot.restore" &&
      row.sequence > clearedRestoreSequence
    ) {
      clearedRestoreSequence = row.sequence;
      useGlobalHistoryStore.getState().duringMove?.invalidate(() => true);
      useGlobalHistoryStore.setState({
        past: [],
        future: [],
        canUndo: false,
        canRedo: false,
      });
    }
  }
}

/** Counts one D2a refusal of a poll and calls `stop` once the budget is spent. */
export function noteDeniedPoll(stop: () => void): void {
  if (++deniedPolls >= MAX_DENIED_POLLS) stop();
}

/** 宛先だけの読み。payload を読まないので、own-data-read にならない。 */
async function fetchExternalRowTargets(
  projectId: string,
  cursor: number,
  sessionId: string,
) {
  const rows = await db
    .select({
      sequence: changeEvents.sequence,
      sessionId: changeEvents.sessionId,
      domain: changeEvents.domain,
      opType: changeEvents.opType,
      entityType: changeEvents.entityType,
      entityId: changeEvents.entityId,
      sceneId: changeEvents.sceneId,
    })
    .from(changeEvents)
    .where(
      and(
        eq(changeEvents.projectId, projectId),
        gt(changeEvents.sequence, cursor),
        ne(changeEvents.sessionId, sessionId),
      ),
    )
    .orderBy(asc(changeEvents.sequence));
  return rows.filter((row) => row.sessionId !== sessionId);
}

function wasDeliveredDuringKeep(document: DocumentKey, sequence: number) {
  const delivered = deliveredSequences.get(encodeDocumentKey(document));
  return delivered !== undefined && sequence <= delivered;
}

/** 押した時の位置以降で、poll が通り過ぎた、帯の出ない行も拾う。 */
export function startUnseenWriteDelivery(
  projectId: string,
  readCursor: () => number,
  isCurrent: () => boolean,
): void {
  setUnseenWriteDelivery(() => {
    const cursor = readCursor();
    return async (document) => {
      const rows = await fetchExternalRowTargets(
        projectId,
        cursor,
        getRecorderSessionId(),
      );
      if (!isCurrent()) {
        throw new AlreadyNotifiedSaveError("The external write feed changed");
      }
      const key = encodeDocumentKey(document);
      const delivered = deliveredSequences.get(key) ?? 0;
      const unseen = resolveDetailTargets(rows, projectId)
        .filter(
          (row) =>
            row.sequence > delivered && mayRewriteDocument(row, document),
        )
        .at(-1);
      if (!unseen) return;
      deliveredSequences.set(key, unseen.sequence);
      useExternalWriteStore.getState().pushConflict({
        documentKey: document,
        sceneId: document.id,
        domain: unseen.domain,
        opType: unseen.opType,
        entityId: unseen.entityId,
      });
    };
  });
}

type ExternalRowTarget = Awaited<
  ReturnType<typeof fetchExternalRowTargets>
>[number] & { detailDefinitionId?: string };

const NARRATIVE_COMMITS = new Set([
  "narrative.commit.apply",
  "narrative.commit.undo",
  "narrative.commit.redo",
]);

export function isNarrativeCommit(row: ExternalRowTarget) {
  return row.domain === "narrative" && NARRATIVE_COMMITS.has(row.opType);
}

/** 改名元の項目や取消しの先頭の ID は、波及した文書の一覧ではない。 */
const UNADDRESSED_OPS = new Set([
  "codex.renamePropagate",
  "codex.renameUndo",
  "project.snapshot.restore",
  ...NARRATIVE_COMMITS,
]);
const SCENE_BODY_DOMAINS = new Set(["editor", "revision", "tree"]);

export function isSceneRestore(row: ExternalRowTarget) {
  return row.domain === "revision" && row.opType === "content.restore";
}

interface DetailValues {
  projectId: string;
  entryId: string;
  byValueId: ReadonlyMap<string, string>;
}

// 分割表示の片方を閉じても、もう片方の一覧は残す。
const detailValues = new Set<DetailValues>();

export function registerDetailValues(values: DetailValues) {
  detailValues.add(values);
  return () => {
    detailValues.delete(values);
  };
}

/** codex_writes は値の行の直後に、同じトランザクションで持ち主への通知を足す。 */
export function resolveDetailTargets<T extends ExternalRowTarget>(
  rows: readonly T[],
  projectId: string,
) {
  if (!detailValues.size) return rows;
  return rows.map((row, index) => {
    const value = rows[index - 1];
    if (
      row.domain !== "codex" ||
      row.opType !== "entry.update" ||
      row.entityType !== "codex_entry" ||
      value?.domain !== "codex" ||
      value.opType !== "detail.value.upsert" ||
      value.entityType !== "detail" ||
      !value.entityId ||
      value.sessionId !== row.sessionId ||
      value.sequence + 1 !== row.sequence
    )
      return row;
    for (const list of detailValues) {
      if (list.projectId !== projectId || list.entryId !== row.entityId)
        continue;
      const detailDefinitionId = list.byValueId.get(value.entityId);
      if (detailDefinitionId) return { ...row, detailDefinitionId };
    }
    return row;
  });
}

interface DetailTarget {
  entryId: string;
  definitionId: string;
  key: DocumentKey;
  dirty: () => boolean;
  compare: () => void;
}

// 分割表示では同じ鍵でも、編集中の各欄がそれぞれの土台を持つ。
const detailTargets = new Map<string, Set<DetailTarget>>();

export function registerDetailTarget(target: DetailTarget) {
  const close = registerExternalWriteTarget(target.key, target.dirty);
  const id = target.key.id;
  const fields = detailTargets.get(id) ?? new Set<DetailTarget>();
  fields.add(target);
  detailTargets.set(id, fields);
  return () => {
    fields.delete(target);
    if (!fields.size) detailTargets.delete(id);
    close();
  };
}

function changesDetailDefinition(row: ExternalRowTarget) {
  return (
    row.domain === "codex" &&
    row.entityType === "detail" &&
    (row.opType === "detail.definition.delete" ||
      row.opType === "detail.definition.update")
  );
}

/** タグの関連も項目の版を進める。断片のタグは版を進めない。 */
export function isCodexEntryTarget(entityType: string | null) {
  return entityType === "codex_entry" || entityType === "codex_tags";
}

export function mayRewriteDocument(
  row: ExternalRowTarget,
  document: DocumentKey,
  dirty = true,
): boolean {
  if (isSceneRestore(row)) {
    const id =
      row.sceneId ?? (row.entityType === "scene" ? row.entityId : null);
    return document.kind === "tree" && (!id || id === document.id);
  }
  if (UNADDRESSED_OPS.has(row.opType)) {
    return (
      !row.sceneId || (document.kind === "tree" && document.id === row.sceneId)
    );
  }
  switch (document.kind) {
    case "tree":
      return row.sceneId === document.id && SCENE_BODY_DOMAINS.has(row.domain);
    case "codex":
      if (document.phaseId !== null)
        return row.entityType === "phase" && row.entityId === document.phaseId;
      // 初回の入力中はまだ値がなく、定義が消えても項目の行は来ない。
      if (changesDetailDefinition(row)) {
        return (
          dirty &&
          !!document.draftOnly &&
          !!row.entityId &&
          (document.id.startsWith("detail-value:") ||
            document.id.startsWith("detail-override:")) &&
          document.id.endsWith(`:${row.entityId}`)
        );
      }
      if (document.draftOnly && document.id.startsWith("detail-override:")) {
        if (row.entityType === "phase")
          return (
            dirty &&
            !!row.entityId &&
            document.id.startsWith(`detail-override:${row.entityId}:`)
          );
        return (
          dirty &&
          isCodexEntryTarget(row.entityType) &&
          [...(detailTargets.get(document.id) ?? [])].some((field) => {
            if (field.entryId !== row.entityId) return false;
            if (!row.detailDefinitionId) return true;
            return field.definitionId === row.detailDefinitionId;
          })
        );
      }
      return (
        isCodexEntryTarget(row.entityType) &&
        (row.entityId === document.id ||
          (!!document.draftOnly &&
            !!row.entityId &&
            document.id.startsWith(`detail-value:${row.entityId}:`)))
      );
    case "snippet":
      return row.entityType === "snippet" && row.entityId === document.id;
    case "chronicle-event":
      return row.entityId === document.id && eventChangesDocumentAggregate(row);
  }
}

/** 後続の改名の波及などで共有の帯が出た鍵には、自動照合を送らない。 */
export function flushDraftComparisons(
  comparisons: ReadonlySet<string>,
  isAuthoritative: () => boolean,
) {
  for (const key of comparisons) {
    if (!isAuthoritative()) return;
    if (!hasExternalEditConflictForStateKey(key))
      useExternalWriteStore.getState().bumpReloadNonce(key);
  }
}

export function notifyEditorDocument(
  documentKey: DocumentKey,
  event: ChangeEventRow,
  hold: boolean,
  reloaded?: Map<string, "reload" | "compare">,
  comparisons?: Set<string>,
): void {
  // 「保持」の途中で先に届けた行は、poll が追いついた時に二度届けない。
  if (wasDeliveredDuringKeep(documentKey, event.sequence)) return;
  const key = encodeDocumentKey(documentKey);
  // 同じ poll で既に発行した印。読み直し済みの文書も、後の行で編集中なら帯へ回す。
  const issued = reloaded?.get(key);
  // 比べるに回した文書は、同じ poll の後の行も帯や再読の判定へ進める。
  const compared = issued === "compare";
  const state = useEditorSessionStore.getState();
  const dirty =
    state.isDocumentDirty?.(documentKey) ??
    state.dirtyDocumentIds.has(documentKey.id);
  const extStore = useExternalWriteStore.getState();
  if (
    comparisons &&
    dirty &&
    !hold &&
    documentKey.kind === "codex" &&
    !documentKey.draftOnly &&
    documentKey.phaseId === null &&
    event.domain === "codex" &&
    isCodexEntryTarget(event.entityType) &&
    event.entityId === documentKey.id &&
    !isUnaddressedWrite(event) &&
    !extStore.conflicts.some(({ sceneId }) => sceneId === documentKey.id) &&
    canComparePendingEdits(key, state.dirtyEditorInstances?.[key])
  ) {
    if (!issued) {
      comparisons.add(key);
      reloaded?.set(key, "compare");
    }
    return;
  }
  // 比べる照合の後で、編集が無く保持でもない文書は、読み直しを増やさない。
  if (compared && !dirty && !hold) return;
  // 読み直し済みの文書は、編集も保持も無い後続の行だけを読み直しの後ろに回す。
  if (issued === "reload" && !dirty && !hold) return;
  if (
    dirty ||
    hold ||
    compared ||
    !armNotificationReload(
      documentKey,
      extStore.reloadNonce,
      () =>
        useEditorSessionStore.getState().isDocumentDirty?.(documentKey) ===
        true,
    )
  ) {
    if (
      documentKey.kind === "codex" &&
      documentKey.draftOnly &&
      (event.domain === "codex" || isUnaddressedWrite(event)) &&
      // 既存の帯には「保持」中の再通知も従来どおり届ける。
      !extStore.conflicts.some(
        ({ documentKey: other }) => other && encodeDocumentKey(other) === key,
      )
    ) {
      const fields = [...(detailTargets.get(documentKey.id) ?? [])].filter(
        (target) => target.dirty(),
      );
      for (const field of fields) field.compare();
      if (fields.length) return;
    }
    extStore.pushConflict({
      documentKey,
      sceneId: documentKey.id,
      domain: event.domain,
      opType: event.opType,
      entityId: event.entityId,
    });
  } else {
    reloaded?.set(key, "reload");
    extStore.bumpReloadNonce(documentKey);
  }
}

/** 通常の宛先がなく、表示中の文書だけに届ける行。 */
export function targetsOpenDocumentsOnly(event: ExternalRowTarget) {
  return (
    isUnaddressedWrite(event) ||
    changesDetailDefinition(event) ||
    (isSceneRestore(event) && !event.sceneId) ||
    (event.domain === "codex" &&
      event.entityType === "phase" &&
      ["phase.create", "phase.update", "phase.delete"].includes(event.opType))
  );
}

export function isUnaddressedWrite(event: ExternalRowTarget) {
  // apply の書換え先は未確定。保持中の確認と年表の再読だけを続ける。
  return (
    UNADDRESSED_OPS.has(event.opType) &&
    event.opType !== "narrative.commit.apply"
  );
}

export function eventChangesDocumentAggregate(event: {
  entityType: string | null;
  opType: string;
}): boolean {
  return (
    event.entityType === "event" &&
    (event.opType === "event.create" ||
      event.opType === "event.update" ||
      event.opType === "event.participants" ||
      event.opType === "event.delete")
  );
}

export async function fetchExternalRows(
  projectId: string,
  cursor: number,
  sessionId: string,
): Promise<ChangeEventRow[]> {
  const rows = await db
    .select()
    .from(changeEvents)
    .where(
      and(
        eq(changeEvents.projectId, projectId),
        gt(changeEvents.sequence, cursor),
        ne(changeEvents.sessionId, sessionId),
      ),
    )
    .orderBy(asc(changeEvents.sequence));
  deniedPolls = 0;
  return rows.filter((row) => row.sessionId !== sessionId);
}
