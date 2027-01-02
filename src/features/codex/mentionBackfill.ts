import {
  canScheduleQuiescenceMutation,
  subscribeQuiescenceLease,
  waitForQuiescenceMutationAdmission,
} from "@/application/lifecycle/quiescenceLease";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  cancelEditorAnalysisTask,
  scheduleEditorAnalysisTask,
} from "@/lib/editorAnalysisScheduler";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  listUnindexedBodyMentionScenes,
  readBodyMentionFingerprint,
  recordBodyMentionScans,
  type BodyMentionSceneRevision,
} from "./bodyMentionIndexState";
import { listCodexMatchTargets } from "./codexMatchTargets";
import {
  explicitRescanState,
  runRescanStep,
  scanScene,
  SCAN_BATCH_SIZE,
  startOwnedRescan,
  stillOwnsRescan,
  withRescanAdmission,
  type RescanOwner,
} from "./mentionRescanQueue";
import { rescanMatcherGuard } from "./mentionRescanSource";

const EDITOR_TASK_KEY = "scene-mention-backfill";
const MAX_MATCHER_PASSES = 3;
// 静止が始まる瞬間に版の読み直しを断られた場面を、同じ回でやり直す回数。
const CANCELLED_ATTEMPTS = 3;
const failedScenes = new Set<string>();
let running: ReturnType<typeof startOwnedRescan> | undefined;
let reservation: AbortController | undefined;

/**
 * 項目の名前か別名が変わり得る書込みの後に、走査の足りない場面を補う予約。
 * 呼び名の組が同じなら本文は読まないので、呼ぶ側で変わったかを確かめなくてよい。
 * 走査中も予約は別に持ち、最後の項目読取りに間に合わなかった分を補う。
 */
export function scheduleMentionBackfill(projectId: string): void {
  const workspace = getCurrentWorkspaceIdentity();
  if (!workspace || projectId !== getCurrentProjectId()) return;
  reservation?.abort();
  const { controller } = startOwnedRescan(projectId, async ({ signal }) => {
    await waitForTurn(signal, (finish) => {
      const timer = setTimeout(finish, 2500);
      return () => clearTimeout(timer);
    });
    if (running) await waitForScan(signal, running.promise);
    if (reservation === controller) reservation = undefined;
    if (!signal.aborted) void ensureMentionBackfillOnOpen(projectId, workspace);
  });
  reservation = controller;
}

function failureKey(
  owner: RescanOwner,
  revision: BodyMentionSceneRevision,
): string {
  // 同じ起動中に作業場を開き直しても、失敗が分かっている版は繰り返さない。
  return JSON.stringify([
    owner.workspace?.path,
    owner.projectId,
    revision.sceneId,
    revision.version,
    revision.updatedAt,
  ]);
}

function hasDirtyDocuments(): boolean {
  return useEditorSessionStore.getState().dirtyDocumentIds.size !== 0;
}

// 静止と走査が同じ signal を購読するので、各待ちが自分の購読だけを外す。
function waitForTurn(
  signal: AbortSignal,
  start: (finish: () => void) => (() => void) | void,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      signal.removeEventListener("abort", finish);
      cleanup?.();
      resolve();
    };
    const cleanup = start(finish);
    signal.addEventListener("abort", finish);
  });
}

function waitForEditorTurn(signal: AbortSignal): Promise<void> {
  if (!canScheduleQuiescenceMutation()) return Promise.resolve();
  return waitForTurn(signal, (finish) => {
    const schedule = () => {
      if (hasDirtyDocuments()) return;
      scheduleEditorAnalysisTask({
        key: EDITOR_TASK_KEY,
        kind: "live-reader",
        delayMs: 0,
        run: finish,
      });
    };
    const unsubscribeDirty = useEditorSessionStore.subscribe(
      (state, previous) => {
        if (previous.dirtyDocumentIds.size && !state.dirtyDocumentIds.size)
          schedule();
      },
    );
    const unsubscribeLease = subscribeQuiescenceLease((change) => {
      if (change.active) finish();
    });
    schedule();
    return () => {
      unsubscribeDirty();
      unsubscribeLease();
      cancelEditorAnalysisTask(EDITOR_TASK_KEY);
    };
  });
}

function waitForScan(signal: AbortSignal, pending: Promise<void>) {
  return waitForTurn(signal, (finish) => {
    void pending.then(finish);
  });
}

async function waitForExplicitRescan(
  owner: RescanOwner,
): Promise<number | undefined> {
  while (stillOwnsRescan(owner)) {
    const { generation, pending } = explicitRescanState();
    if (!pending) return generation;
    await waitForScan(owner.signal, pending);
  }
}

async function runBackfill(owner: RescanOwner): Promise<void> {
  let previous: number | undefined;
  for (let pass = 0; pass < MAX_MATCHER_PASSES; pass++) {
    const generation = await waitForExplicitRescan(owner);
    if (generation === undefined) return;
    // 明示の再走査に止められた分は、最後の書込みの後の予約が 1 回で補う。
    if (previous !== undefined && generation !== previous && reservation)
      return;
    previous = generation;
    const isCurrent = () =>
      stillOwnsRescan(owner) && explicitRescanState().generation === generation;
    const assertCanWrite = () => {
      if (!isCurrent())
        throw new Error("自動走査の持ち主か項目の組が変わりました");
    };
    const readMatcher = () =>
      withRescanAdmission(owner, async () => {
        const entries = await listCodexMatchTargets(owner.projectId);
        const { projectId } = owner;
        return {
          entries,
          fingerprint: await readBodyMentionFingerprint(projectId, entries),
        };
      });
    const matcher = await readMatcher();
    if (!isCurrent()) continue;
    if (!matcher?.entries.length) return;
    const { entries, fingerprint } = matcher;
    const scenes = await withRescanAdmission(owner, () =>
      listUnindexedBodyMentionScenes(owner.projectId, fingerprint),
    );
    if (!scenes) return;
    const matcherGuard = rescanMatcherGuard(owner.projectId, entries);
    const runWhenIdle = async <T>(
      work: () => Promise<T>,
    ): Promise<T | undefined> => {
      // 待ちは静止の口に登録しない。切り替えが入力や保存を待つのを防ぐ。
      while (
        isCurrent() &&
        (await waitForQuiescenceMutationAdmission(owner.signal))
      ) {
        await waitForEditorTurn(owner.signal);
        if (!isCurrent()) return;
        if (!canScheduleQuiescenceMutation() || hasDirtyDocuments()) continue;
        return runRescanStep(work);
      }
    };
    const batch: BodyMentionSceneRevision[] = [];
    const writeBatch = async () => {
      if (!batch.length) return;
      const scans = [...batch];
      try {
        const written = await runWhenIdle(async () => {
          await recordBodyMentionScans(owner.projectId, fingerprint, scans);
          return true;
        });
        // 静止で断られた束は手放さず、次の回で書く。
        if (written) batch.splice(0, scans.length);
      } catch (error) {
        // 切り替えや静止に当たった失敗は覚えない。
        if (!isCurrent() || isIpcLifecycleCancellation(error)) return;
        batch.splice(0, scans.length);
        for (const revision of scans)
          failedScenes.add(failureKey(owner, revision));
      }
    };

    // 版を読み直せなかった場面は末尾に足して、やり直す（足した分も回る）。
    const queue = [...scenes];
    const cancelled = new Map<string, number>();
    let writeAt = SCAN_BATCH_SIZE;
    for (const scene of queue) {
      if (!isCurrent()) break;
      if (failedScenes.has(failureKey(owner, scene))) continue;
      let attempted = scene;
      try {
        const scanned = await runWhenIdle(() =>
          scanScene(owner, scene.sceneId, entries, {
            assertCanWrite,
            matcherGuard,
            shouldScan(revision) {
              attempted = revision;
              return !failedScenes.has(failureKey(owner, revision));
            },
          }),
        );
        if (scanned) batch.push(scanned);
      } catch (error) {
        if (!isCurrent()) continue;
        const count = cancelled.get(scene.sceneId) ?? 0;
        if (!isIpcLifecycleCancellation(error)) {
          failedScenes.add(failureKey(owner, attempted));
        } else if (count < CANCELLED_ATTEMPTS) {
          cancelled.set(scene.sceneId, count + 1);
          queue.push(scene);
        }
      }
      if (batch.length >= writeAt) {
        await writeBatch();
        writeAt = batch.length + SCAN_BATCH_SIZE;
      }
    }

    await writeBatch();
    // 末尾の書き込みが静止の始まりに当たった時の 1 回だけのやり直し。
    await writeBatch();
    if (!stillOwnsRescan(owner)) return;
    if (!isCurrent()) continue;
    const latest = await readMatcher();
    if (!latest) return;
    if (isCurrent() && latest.fingerprint === fingerprint) return;
  }
}

/** 主窓の入力準備後、または項目を書いた窓で、開いている作品の不足分を補う。 */
export function ensureMentionBackfillOnOpen(
  projectId: string,
  workspace: WorkspaceIdentity,
  signal?: AbortSignal,
): Promise<void> {
  if (
    signal?.aborted ||
    projectId !== getCurrentProjectId() ||
    !isCurrentWorkspaceIdentity(workspace)
  ) {
    return Promise.resolve();
  }
  const previous = running;
  if (previous && stillOwnsRescan(previous.owner)) return previous.promise;
  previous?.controller.abort();
  running = startOwnedRescan(
    projectId,
    runBackfill,
    previous?.promise,
    (owner) => {
      if (running?.owner === owner) running = undefined;
    },
    signal,
  );
  return running.promise;
}
