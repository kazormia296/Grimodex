import { create } from "zustand";
import { db } from "@/db/client";
import { treeNodes, sceneCodexMentions } from "@/db/schema";
import { eq, and, inArray, type SQL } from "drizzle-orm";
import { upsertSceneBodyMentions } from "@/features/editor/beat/bodyMentionApi";
import { listCodexMatchTargets } from "./codexMatchTargets";
import type { CodexMatchTarget } from "./codexMatcher";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
  subscribeQuiescenceLease,
  waitForQuiescenceMutationAdmission,
} from "@/application/lifecycle/quiescenceLease";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  isBodyMentionIndexReady,
  recordBodyMentionScans,
  type BodyMentionSceneRevision,
} from "./bodyMentionIndexState";
import { readRescanRevision, readRescanScene } from "./mentionRescanSource";

// ---------------------------------------------------------------------------
// Queue state (Zustand — drives status bar "Scanning... N/Total")
// ---------------------------------------------------------------------------

interface RescanState {
  isRunning: boolean;
  progress: number;
  total: number;
}

export const useRescanStore = create<RescanState>()(() => ({
  isRunning: false,
  progress: 0,
  total: 0,
}));

// ---------------------------------------------------------------------------
// Internal serial queue — prevents concurrent runs
//
// 持ち主（始めた時の作業場と作品）と終わる条件:
// - 静止の枠がある間は次の場面へ進まない。解けた後も持ち主が同じなら続ける。
// - 持ち主が変わったら、そこで終える。印の無い場面は次の補いで走査する。
// - 静止の手順は、実行中の 1 件だけを待つ（走査の全体は待たない）。
// - 窓を閉じる枠が取られたら終え、解けても続けない。主窓が作業場を切り替える時、
//   別窓は閉じるよう求められる。閉じ損ねて残った窓から、後で書かないため。
// - 本文は照合の直前に読み、その版が最新の時だけ行を書く（古い本文で、保存後の
//   走査の行を消さないため）。書いた後に版が変わっていれば、新しい本文でやり直す。
// ---------------------------------------------------------------------------

export interface RescanOwner {
  workspace: WorkspaceIdentity | null;
  projectId: string;
  signal: AbortSignal;
}

let running: {
  owner: RescanOwner;
  controller: AbortController;
  promise: Promise<void>;
} | null = null;
let explicitGeneration = 0;
const activeSteps = new Set<Promise<unknown>>();
const controllers = new Set<AbortController>();
export const SCAN_BATCH_SIZE = 20;
// 静止が始まる瞬間に断られた読みを、解けた後にやり直す回数。
const CANCELLED_ATTEMPTS = 3;
// 照合の間に保存が続く場面を、続けてやり直す回数。
const SCENE_ATTEMPTS = 3;

function isSameWorkspace(workspace: WorkspaceIdentity | null): boolean {
  return workspace === null
    ? getCurrentWorkspaceIdentity() === null
    : isCurrentWorkspaceIdentity(workspace);
}

export function stillOwnsRescan(owner: RescanOwner): boolean {
  return (
    !owner.signal.aborted &&
    owner.projectId === getCurrentProjectId() &&
    isSameWorkspace(owner.workspace)
  );
}

export async function withRescanAdmission<T>(
  owner: RescanOwner,
  work: () => PromiseLike<T>,
): Promise<T | undefined> {
  let cancelled = 0;
  while (await waitForQuiescenceMutationAdmission(owner.signal)) {
    if (!stillOwnsRescan(owner)) return;
    // 待ちが解けた直後に別の静止が始まる場合も、開始直前に確認する。
    if (!canScheduleQuiescenceMutation()) continue;
    try {
      return await work();
    } catch (error) {
      cancelled += 1;
      if (!isIpcLifecycleCancellation(error) || cancelled >= CANCELLED_ATTEMPTS)
        throw error;
    }
  }
}

export function runRescanStep<T>(work: () => Promise<T>): Promise<T> {
  const step = work().finally(() => activeSteps.delete(step));
  activeSteps.add(step);
  return step;
}

export function startOwnedRescan(
  projectId: string,
  work: (owner: RescanOwner) => Promise<void>,
  signal?: AbortSignal,
) {
  const controller = new AbortController();
  const owner: RescanOwner = {
    workspace: getCurrentWorkspaceIdentity(),
    projectId,
    signal: controller.signal,
  };
  const abort = () => controller.abort();
  // 読み込み時には購読しない（静止の枠を一部だけ差し替える試験がある）。
  const unsubscribeLease = subscribeQuiescenceLease((change) => {
    if (change.active && change.reason === "window-close") abort();
  });
  const unsubscribeWorkspace = subscribeCurrentWorkspaceIdentity(() => {
    if (!stillOwnsRescan(owner)) abort();
  });
  controllers.add(controller);
  if (signal?.aborted || isQuiescenceLeaseActive("window-close")) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const promise = Promise.resolve()
    .then(() => work(owner))
    .finally(() => {
      unsubscribeLease();
      unsubscribeWorkspace();
      signal?.removeEventListener("abort", abort);
      controllers.delete(controller);
    });
  return { owner, controller, promise };
}

registerQuiescenceProvider({
  id: createQuiescenceProviderId("scene-mention-rescan"),
  stage: "scene-writes",
  async flush() {
    // 別の枠が先にあると、閉じる枠の取得は購読に届かない。
    if (isQuiescenceLeaseActive("window-close")) {
      for (const controller of controllers) controller.abort();
    }
    // 照合や印の書き込みに失敗した場面は、次の補いに任せる。
    await Promise.allSettled(activeSteps);
  },
});

async function loadRescanScenes(owner: RescanOwner, forEntryId: string | null) {
  const sceneScope = and(
    eq(treeNodes.nodeType, "scene"),
    eq(treeNodes.projectId, owner.projectId),
  );
  let targetIds: string[] | undefined;
  if (forEntryId !== null) {
    // Scenes that currently mention this entry (source='body').
    const mentioned = await withRescanAdmission(owner, () =>
      db
        .select({ sceneId: sceneCodexMentions.sceneId })
        .from(sceneCodexMentions)
        .where(
          and(
            eq(sceneCodexMentions.codexEntryId, forEntryId),
            eq(sceneCodexMentions.source, "body"),
          ),
        ),
    );
    if (!mentioned) return;
    // Entry currently matches nothing: a name/alias change may newly match
    // anywhere, and this also covers rename re-establishment (the prior
    // rescan stripped every row before the new name existed in prose).
    // Scan every scene.
    if (mentioned.length > 0) {
      // Rescan scenes that currently mention this entry (their rows may need
      // pruning) OR have no body row yet (never scanned → may hold new
      // matches). Resolve the target scene ids first, then load content for
      // only those scenes via inArray instead of pulling every scene's body.
      const indexed = await withRescanAdmission(owner, () =>
        db
          .select({ sceneId: sceneCodexMentions.sceneId })
          .from(sceneCodexMentions)
          .where(eq(sceneCodexMentions.source, "body")),
      );
      if (!indexed) return;
      const sceneRows = await withRescanAdmission(owner, () =>
        db.select({ id: treeNodes.id }).from(treeNodes).where(sceneScope),
      );
      if (!sceneRows) return;
      const mentionedIds = new Set(mentioned.map((row) => row.sceneId));
      const indexedIds = new Set(indexed.map((row) => row.sceneId));
      targetIds = sceneRows
        .map((row) => row.id)
        .filter((id) => mentionedIds.has(id) || !indexedIds.has(id));
      if (targetIds.length === 0) return [];
    }
  }
  const targetScope = targetIds
    ? and(sceneScope, inArray(treeNodes.id, targetIds))
    : sceneScope;
  const rows = await withRescanAdmission(owner, () =>
    db.select({ id: treeNodes.id }).from(treeNodes).where(targetScope),
  );
  return rows?.map((row) => row.id);
}

/** 行を書き、その本文の版が書いた後も最新なら、印に使う版を返す。 */
export async function scanScene(
  owner: RescanOwner,
  sceneId: string,
  entries: CodexMatchTarget[],
  options?: {
    assertCanWrite: () => void;
    shouldScan: (revision: BodyMentionSceneRevision) => boolean;
    matcherGuard: SQL;
  },
): Promise<BodyMentionSceneRevision | undefined> {
  const assertOwner = () => {
    if (!stillOwnsRescan(owner)) throw new Error("走査の持ち主が変わりました");
    options?.assertCanWrite();
  };
  let scene = await readRescanScene(sceneId);
  for (let attempt = 0; scene && attempt < SCENE_ATTEMPTS; attempt++) {
    const revision = {
      sceneId,
      version: scene.version,
      updatedAt: scene.updatedAt,
    };
    assertOwner();
    if (options && !options.shouldScan(revision)) return;
    await upsertSceneBodyMentions(
      sceneId,
      scene.content,
      entries,
      assertOwner,
      { version: revision.version, updatedAt: revision.updatedAt },
      options?.matcherGuard,
    );
    assertOwner();
    const latest = await readRescanRevision(sceneId, options?.matcherGuard);
    if (!latest) return;
    if (
      latest.version === scene.version &&
      latest.updatedAt === scene.updatedAt
    ) {
      return revision;
    }
    scene = await readRescanScene(sceneId);
  }
}

async function runRescan(owner: RescanOwner, forEntryId: string | null) {
  // For a partial rescan we still pass all entries to the matcher (changing
  // one entry's pattern can affect other entries' matches via Aho-Corasick).
  // We limit the *scene* set for performance only when a single entry changed.
  const entries = await withRescanAdmission(owner, () =>
    listCodexMatchTargets(owner.projectId),
  );
  if (!entries) return;
  const allEntries: CodexMatchTarget[] = entries.map((entry) => ({
    id: entry.id,
    name: entry.name,
    type: entry.type,
    aliases: entry.aliases ?? undefined,
    excludedAliases: entry.excludedAliases ?? undefined,
  }));
  const sceneIds = await loadRescanScenes(owner, forEntryId);
  if (!sceneIds || !stillOwnsRescan(owner)) return;
  useRescanStore.setState({
    isRunning: true,
    progress: 0,
    total: sceneIds.length,
  });

  // 印は、照合と行の書き込みが済んだ場面だけ。状態の JSON を 1 件ごとに
  // 書き直さないよう束ねる。
  const successfulScans: BodyMentionSceneRevision[] = [];
  const writeScans = async () => {
    if (successfulScans.length === 0) return;
    const batch = [...successfulScans];
    await withRescanAdmission(owner, () =>
      runRescanStep(async () => {
        await recordBodyMentionScans(owner.projectId, allEntries, batch);
        // 書けた分だけを手放す。断られた分は次の回でまとめて書く。
        successfulScans.splice(0, batch.length);
      }).catch(() => {}),
    );
  };

  // 書けない状態が続いても、場面ごとに書き直しを試さない。
  let writeAt = SCAN_BATCH_SIZE;
  // 静止で断られた場面は末尾に足して、解けた後にやり直す（足した分も回る）。
  const queue = [...sceneIds];
  const cancelled = new Map<string, number>();
  let processed = 0;
  for (const sceneId of queue) {
    const admitted = await withRescanAdmission(owner, async () => {
      await runRescanStep(async () => {
        try {
          const scanned = await scanScene(owner, sceneId, allEntries);
          if (scanned) successfulScans.push(scanned);
        } catch (error) {
          const count = cancelled.get(sceneId) ?? 0;
          if (!isIpcLifecycleCancellation(error) || count >= CANCELLED_ATTEMPTS)
            throw error;
          // 版を読み直せないと、書いた行が古いか分からない。
          cancelled.set(sceneId, count + 1);
          queue.push(sceneId);
        }
      }).catch(() => {});
      return true;
    });
    if (!admitted || !stillOwnsRescan(owner)) break;
    processed += 1;
    useRescanStore.setState({
      progress: Math.min(processed, sceneIds.length),
    });
    if (successfulScans.length >= writeAt) {
      await writeScans();
      writeAt = successfulScans.length + SCAN_BATCH_SIZE;
    }
  }
  await writeScans();
  // 末尾の書き込みが静止の始まりに当たった時の 1 回だけのやり直し。
  await writeScans();
}

/**
 * Enqueue a full or partial rescan of scene body mentions.
 *
 * - If forEntryId is given, only scenes that currently reference that entry
 *   (or all scenes) are rescanned with the updated pattern set.
 * - forEntryId が null なら全場面を走査する（設定の「作り直し」、Matrix、相互参照の集計）。
 *
 * Concurrent calls with the same owner (workspace and project) are coalesced.
 * A call with a different owner stops the current run and starts after it. The
 * promise resolves also when the run is stopped.
 */
export function enqueueRescan(
  forEntryId: string | null = null,
  projectId: string = getCurrentProjectId(),
): Promise<void> {
  // 作品を切り替える前の依頼が遅れて届いても、今の走査を止めない。
  if (projectId !== getCurrentProjectId()) return Promise.resolve();

  const previous = running;
  if (
    previous &&
    !previous.owner.signal.aborted &&
    previous.owner.projectId === projectId &&
    isSameWorkspace(previous.owner.workspace)
  ) {
    return previous.promise;
  }

  previous?.controller.abort();
  explicitGeneration += 1;
  const run = startOwnedRescan(projectId, async (owner) => {
    await previous?.promise;
    await runRescan(owner, forEntryId);
  });
  const promise = run.promise
    .catch(() => {})
    .finally(() => {
      if (running?.promise === promise) {
        running = null;
        useRescanStore.setState({ isRunning: false, progress: 0, total: 0 });
      }
    });
  running = { ...run, promise };
  return promise;
}

export function explicitRescanState() {
  return { generation: explicitGeneration, pending: running?.promise };
}

/**
 * Check whether every current scene revision has been scanned with the current
 * Codex matcher inputs. Zero-mention scenes are represented by the state marker.
 */
export async function needsBodyBackfill(
  projectId: string = getCurrentProjectId(),
): Promise<boolean> {
  const entries = await listCodexMatchTargets(projectId);
  return !(await isBodyMentionIndexReady(projectId, entries));
}
