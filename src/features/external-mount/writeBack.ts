import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { IpcInvokeError } from "@/lib/tauri";
import { getNode, updateNode } from "@/features/tree/api";
import { parseSourceUri } from "./sourceUri";
import { SceneBodyRenderError } from "@/features/export/exportEngine";
import { pmJsonToMarkdownForWrite } from "./markdownBridge";
import * as mountApi from "./api";
import {
  isCurrentDiskContent,
  rememberDiskContent,
} from "./diskContentBaseline";
import { hasReloadConflict, useExternalRootStore } from "./externalRootStore";
import { scheduleCommittedSceneIndex } from "@/features/semantic-search/sceneIndexAfterSave";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";

interface WriteBackDraft {
  sourceUri: string;
  pmJson: string;
}

interface ScheduledWriteBack extends WriteBackDraft {
  timer: ReturnType<typeof setTimeout>;
}

const scheduledWrites = new Map<string, ScheduledWriteBack>();
const inFlightWrites = new Map<string, Promise<void>>();
const failedWrites = new Map<
  string,
  { draft: WriteBackDraft; error: unknown }
>();
// 作者が「破棄」で捨てた書き戻しの失敗の場面。同じ起動の中だけ覚え、次にその場面を照合した時に
// 取り込みで本文を置き換えず、競合として知らせる。再起動で消える（メモリだけ）。
const discardedWrites = new Set<string>();
let draftGeneration = 0;
const DEBOUNCE_MS = 500;
const MAX_STRICT_DRAIN_ROUNDS = 50;

export function scheduleWriteBack(
  sceneId: string,
  sourceUri: string,
  pmJson: string,
): void {
  draftGeneration++;
  const existing = scheduledWrites.get(sceneId);
  if (existing) clearTimeout(existing.timer);
  failedWrites.delete(sceneId);
  const timer = setTimeout(() => {
    const scheduled = scheduledWrites.get(sceneId);
    if (!scheduled || scheduled.timer !== timer) return;
    scheduledWrites.delete(sceneId);
    void startWriteBack(sceneId, scheduled);
  }, DEBOUNCE_MS);
  scheduledWrites.set(sceneId, { sourceUri, pmJson, timer });
}

export function hasPendingWriteBack(sceneId: string): boolean {
  return (
    scheduledWrites.has(sceneId) ||
    inFlightWrites.has(sceneId) ||
    failedWrites.has(sceneId)
  );
}

/**
 * 「破棄」を選んだ時だけ呼ぶ。失敗した書き戻しの印だけを捨て、予約・書込み中の分と DB・file には
 * 触れない。捨てた場面は、同じ起動の中で次に照合した時に競合として知らせる（置き換えない）。
 */
export function discardFailedWriteBacks(): void {
  for (const sceneId of failedWrites.keys()) discardedWrites.add(sceneId);
  failedWrites.clear();
}

export function hasDiscardedWriteBack(sceneId: string): boolean {
  return discardedWrites.has(sceneId);
}

export function forgetDiscardedWriteBack(sceneId: string): void {
  discardedWrites.delete(sceneId);
}

function hasPendingWriteBackForScenes(sceneIds: ReadonlySet<string>): boolean {
  return [...sceneIds].some((sceneId) => hasPendingWriteBack(sceneId));
}

/**
 * Cancel a debounced draft and wait for an already-started native write to
 * settle. A reload-conflict winner can then rewrite the chosen external
 * version without an older local write completing afterwards.
 */
export async function cancelWriteBack(sceneId: string): Promise<void> {
  if (hasPendingWriteBack(sceneId)) draftGeneration++;
  for (let round = 0; round < MAX_STRICT_DRAIN_ROUNDS; round++) {
    const scheduled = scheduledWrites.get(sceneId);
    if (scheduled) {
      clearTimeout(scheduled.timer);
      scheduledWrites.delete(sceneId);
    }
    failedWrites.delete(sceneId);

    const inFlight = inFlightWrites.get(sceneId);
    if (!inFlight) return;
    await inFlight.catch(() => {});
    // Own the settled slot immediately. The background finally observes that
    // it is no longer current and cannot reinsert a failed stale draft.
    if (inFlightWrites.get(sceneId) === inFlight) {
      inFlightWrites.delete(sceneId);
    }
    failedWrites.delete(sceneId);
  }
  throw new Error("External write-back cancellation did not reach quiescence");
}

function isWriteConflict(error: unknown): boolean {
  return (
    error instanceof IpcInvokeError &&
    error.code === "EXTERNAL_MOUNT_WRITE_CONFLICT"
  );
}

async function flushWriteBack(
  sceneId: string,
  sourceUri: string,
  pmJson: string,
): Promise<void> {
  const parsed = parseSourceUri(sourceUri);
  if (!parsed) return;
  // 保管中の場面は書かずに終える。本文は DB にあり、表示にする時の照合で扱う。
  if ((await getNode(sceneId))?.archivedAt) return;
  const { rootId, relPath } = parsed;
  const enqueueConflict = async (incomingContent: string) => {
    const incomingMtime = await mountApi.getExternalFileMtime(rootId, relPath);
    // 読み直す間に届いた競合を古い読みで置き換えない。
    if (hasReloadConflict(sceneId)) return;
    useExternalRootStore.getState().enqueueConflict({
      sceneId,
      rootId,
      relPath,
      incomingContent,
      incomingMtime,
    });
  };
  // 描画できない本文は、file に触れる前に失敗にする（空の行で置き換えない）。
  let markdown: string;
  try {
    markdown = pmJsonToMarkdownForWrite(pmJson);
  } catch {
    throw new SceneBodyRenderError(sceneId);
  }
  const incomingContent = await mountApi.readExternalFile(rootId, relPath);
  // 書き込む場合は、競合の確認から書込みの開始まで await を挟まない。
  if (hasReloadConflict(sceneId)) {
    throw new Error("External write-back is waiting for the reload conflict");
  }
  if (
    incomingContent !== markdown &&
    !isCurrentDiskContent(sceneId, sourceUri, incomingContent)
  ) {
    await enqueueConflict(incomingContent);
    throw new Error("External write-back is waiting for the reload conflict");
  }
  // この書込みの除外を置く前に、直前の書込みの除外（その通知を待つもの）を覚えておく。
  const mutes = useExternalRootStore.getState();
  const previousMute = mutes.mutedWrites.find(
    (m) => m.rootId === rootId && m.relPath === relPath,
  );
  mutes.mutePath(rootId, relPath);
  rememberDiskContent(sceneId, sourceUri, markdown, true);
  let sourceMtime: string;
  try {
    sourceMtime = await mountApi.writeExternalFile(
      rootId,
      relPath,
      markdown,
      incomingContent,
    );
  } catch (error) {
    if (!isWriteConflict(error)) {
      // この書込みの通知は来ないので、除外はこの書込みの前の期限に合わせる。前の除外が無ければ外す。
      const remaining = previousMute ? previousMute.until - Date.now() : 0;
      useExternalRootStore
        .getState()
        .mutePath(rootId, relPath, Math.max(0, remaining));
      throw error;
    }
    // 書けなかった本文を控えから外し、次の監視通知も受け付ける。
    rememberDiskContent(sceneId, sourceUri, incomingContent);
    useExternalRootStore.getState().mutePath(rootId, relPath, 0);
    try {
      await enqueueConflict(await mountApi.readExternalFile(rootId, relPath));
    } catch {
      // 読み直せなくても、元の競合を通知して下書きを次の照合に残す。
    }
    throw error;
  }
  rememberDiskContent(sceneId, sourceUri, markdown);
  // persistSceneBody commits this exact snapshot to the DB before scheduling
  // OUT. Rewriting it after the slower disk await lets an old disk write land
  // after a newer editor save and roll the DB back. OUT therefore owns only
  // the external file plus sync metadata/index publication.
  await updateNode(sceneId, { sourceMtime });
  scheduleCommittedSceneIndex(sceneId);
}

function startWriteBack(sceneId: string, draft: WriteBackDraft): Promise<void> {
  const previous = inFlightWrites.get(sceneId);
  const write = (previous ? previous.catch(() => {}) : Promise.resolve()).then(
    () => flushWriteBack(sceneId, draft.sourceUri, draft.pmJson),
  );
  inFlightWrites.set(sceneId, write);
  void write
    .then(() => {
      if (inFlightWrites.get(sceneId) !== write) return;
      failedWrites.delete(sceneId);
      // 書けたら file と DB は揃うので、捨てた印も要らない。
      discardedWrites.delete(sceneId);
    })
    .catch((error: unknown) => {
      if (inFlightWrites.get(sceneId) === write) {
        failedWrites.set(sceneId, { draft, error });
        if (isWriteConflict(error)) {
          toast.error(i18next.t("externalMount.toast.writeConflict"));
        }
      }
    })
    .finally(() => {
      if (inFlightWrites.get(sceneId) === write) {
        inFlightWrites.delete(sceneId);
      }
    });
  return write;
}

/**
 * Flush every debounced/in-flight external-file write before a destructive
 * lifecycle boundary. Failed drafts remain available for an explicit retry.
 */
export async function flushAllWriteBacksStrict(): Promise<void> {
  // A failure recorded by background debounce gets one explicit lifecycle
  // retry. A failure produced by this strict attempt is reported immediately;
  // retrying it again inside the same call could turn a transient-looking
  // second outcome into a false success.
  const retryableAtStart = [...failedWrites.entries()];
  failedWrites.clear();

  for (let round = 0; round < MAX_STRICT_DRAIN_ROUNDS; round++) {
    for (const [sceneId, scheduled] of [...scheduledWrites]) {
      clearTimeout(scheduled.timer);
      scheduledWrites.delete(sceneId);
      // The newly scheduled draft is authoritative for this scene. An older
      // in-flight failure may have landed after scheduleWriteBack cleared it.
      failedWrites.delete(sceneId);
      startWriteBack(sceneId, scheduled);
    }
    if (round === 0) {
      for (const [sceneId, failed] of retryableAtStart) {
        // A newer scheduled/in-flight draft supersedes this failed snapshot.
        if (!inFlightWrites.has(sceneId) && !scheduledWrites.has(sceneId)) {
          startWriteBack(sceneId, failed.draft);
        }
      }
    }

    if (inFlightWrites.size > 0) {
      await Promise.allSettled([...new Set(inFlightWrites.values())]);
    }

    // A write can be scheduled while an earlier native write is awaiting.
    // Re-snapshot instead of allowing Project/Workspace/window destruction to
    // proceed with that new debounce still armed against the old workspace.
    if (scheduledWrites.size > 0 || inFlightWrites.size > 0) continue;
    if (failedWrites.size > 0) {
      throw new AggregateError(
        [...failedWrites.values()].map(({ error }) => error),
        "One or more external write-backs failed",
      );
    }
    return;
  }

  throw new Error("External write-backs did not reach quiescence");
}

/**
 * Flush only the external-file drafts owned by a narrative corpus. Other
 * mounted Scenes remain debounced and cannot block an unrelated snapshot.
 */
export async function flushWriteBacksForScenes(
  sceneIds: readonly string[],
): Promise<void> {
  const targets = new Set(sceneIds);
  if (targets.size === 0) return;

  const retryableAtStart = [...failedWrites.entries()].filter(([sceneId]) =>
    targets.has(sceneId),
  );
  for (const [sceneId] of retryableAtStart) failedWrites.delete(sceneId);

  for (let round = 0; round < MAX_STRICT_DRAIN_ROUNDS; round++) {
    for (const [sceneId, scheduled] of [...scheduledWrites]) {
      if (!targets.has(sceneId)) continue;
      clearTimeout(scheduled.timer);
      scheduledWrites.delete(sceneId);
      failedWrites.delete(sceneId);
      startWriteBack(sceneId, scheduled);
    }
    if (round === 0) {
      for (const [sceneId, failed] of retryableAtStart) {
        if (!inFlightWrites.has(sceneId) && !scheduledWrites.has(sceneId)) {
          startWriteBack(sceneId, failed.draft);
        }
      }
    }

    const targetWrites = [...inFlightWrites.entries()]
      .filter(([sceneId]) => targets.has(sceneId))
      .map(([, write]) => write);
    if (targetWrites.length > 0) {
      await Promise.allSettled([...new Set(targetWrites)]);
    }

    if (hasPendingWriteBackForScenes(targets)) {
      const failures = [...failedWrites.entries()].filter(([sceneId]) =>
        targets.has(sceneId),
      );
      const hasActiveTarget = [...targets].some(
        (sceneId) =>
          scheduledWrites.has(sceneId) || inFlightWrites.has(sceneId),
      );
      if (!hasActiveTarget && failures.length > 0) {
        throw new AggregateError(
          failures.map(([, { error }]) => error),
          "One or more scoped external write-backs failed",
        );
      }
      continue;
    }
    return;
  }

  throw new Error("Scoped external write-backs did not reach quiescence");
}

registerQuiescenceProvider({
  id: createQuiescenceProviderId("external-file-write-back"),
  stage: "external-write-back",
  flush: flushAllWriteBacksStrict,
  discard: discardFailedWriteBacks,
  generation: () => draftGeneration,
  recovery: () =>
    [...failedWrites.entries()].map(([sceneId, { draft }]) => ({
      kind: "external-write-back",
      id: sceneId,
      sourceUri: draft.sourceUri,
      prosemirror: draft.pmJson,
    })),
});

/** Test helper */
export function _resetWriteBackTimers(): void {
  for (const scheduled of scheduledWrites.values()) {
    clearTimeout(scheduled.timer);
  }
  scheduledWrites.clear();
  inFlightWrites.clear();
  failedWrites.clear();
  discardedWrites.clear();
}
