import { useLayoutEffect, useRef, useState } from "react";
import {
  narrativeExtractionListSceneProposals,
  type SceneProposalItem,
} from "@/application/narrative-extraction/nativeApi";

export interface UseSceneProposalsArgs {
  readonly workspacePath?: string | null;
  readonly projectId: string | null;
  readonly sceneId: string | null;
  readonly enabled: boolean;
  readonly refreshKey?: unknown;
  readonly completedBatchVersion?: number;
}

export interface UseSceneProposalsResult {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly items: readonly SceneProposalItem[];
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly error: unknown | null;
  readonly loadMore: () => Promise<void>;
  readonly reload: (whileClosed?: boolean) => Promise<boolean>;
}

interface View {
  readonly status: UseSceneProposalsResult["status"];
  readonly items: readonly SceneProposalItem[];
  readonly nextCursor: string | null;
  readonly loadingMore: boolean;
  readonly error: unknown | null;
}

const INITIAL_VIEW: View = {
  status: "idle",
  items: [],
  nextCursor: null,
  loadingMore: false,
  error: null,
};

interface SceneIdentity {
  readonly workspacePath?: string | null;
  readonly projectId: string;
  readonly sceneId: string;
}

interface SceneRead extends SceneIdentity {
  enabled: boolean;
  refreshKey: unknown;
  completedBatchVersion?: number;
  pages: number;
  pending: Promise<boolean> | null;
  queuedRefresh: Promise<boolean> | null;
  view: View;
  publish: (view: View) => void;
}

async function collectPages(
  { projectId, sceneId }: SceneIdentity,
  cursor: string | null,
  items: readonly SceneProposalItem[],
  limit: number,
  shouldStop: () => boolean,
) {
  const byId = new Map(items.map((item) => [item.proposalId, item]));
  const cursors = new Set<string>();
  let read = 0;
  do {
    if (shouldStop()) return null;
    if (cursor !== null) {
      if (cursors.has(cursor)) throw new Error("Repeated proposal cursor");
      cursors.add(cursor);
    }
    const page = await narrativeExtractionListSceneProposals(
      cursor === null ? { projectId, sceneId } : { projectId, sceneId, cursor },
    );
    if (shouldStop()) return null;
    for (const item of page.items) {
      if (!byId.has(item.proposalId)) byId.set(item.proposalId, item);
    }
    cursor = page.nextCursor;
    read++;
  } while (cursor !== null && read < limit);
  return { items: [...byId.values()], nextCursor: cursor, read };
}

export async function collectSceneProposals(
  scene: SceneIdentity,
  shouldStop: () => boolean,
): Promise<readonly SceneProposalItem[] | null> {
  const result = await collectPages(scene, null, [], Infinity, shouldStop);
  return result?.items ?? null;
}

async function readPages(
  scene: SceneRead,
  more: boolean,
  isCurrent: () => boolean,
) {
  const { view: previous } = scene;
  const status = previous.status === "ready" ? "ready" : "loading";
  const publish = (view: View) => {
    scene.view = view;
    scene.publish(view);
  };
  publish({ ...previous, status, loadingMore: more });

  // StrictMode may discard the initial setup before it can start a read.
  await Promise.resolve();
  try {
    if (!isCurrent()) return false;
    if (!scene.enabled && previous.status === "idle") {
      publish(previous);
      return false;
    }
    const result = await collectPages(
      scene,
      more ? previous.nextCursor : null,
      more ? previous.items : [],
      more ? 1 : Math.max(1, scene.pages),
      () => !isCurrent(),
    );
    if (!result || !isCurrent()) return false;
    const { items, nextCursor, read } = result;
    scene.pages = more ? scene.pages + read : read;
    publish({
      status: "ready",
      items,
      nextCursor,
      loadingMore: false,
      error: null,
    });
    return true;
  } catch (error) {
    if (isCurrent()) {
      publish({
        ...previous,
        status: status === "ready" ? "ready" : "error",
        loadingMore: false,
        error,
      });
    }
    return false;
  } finally {
    scene.pending = null;
  }
}

function request(
  scene: SceneRead,
  more: boolean,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent() || (!scene.enabled && scene.view.status === "idle")) {
    return Promise.resolve(false);
  }
  if (
    more &&
    (scene.pending || scene.queuedRefresh || scene.view.nextCursor === null)
  ) {
    return Promise.resolve(false);
  }
  if (!scene.pending) {
    scene.pending = readPages(scene, more, isCurrent);
    return scene.pending;
  }
  // The current read may have started before the write. Keep one trailing
  // refresh for any signals received during that read.
  scene.queuedRefresh ??= scene.pending.then(() => {
    scene.queuedRefresh = null;
    return request(scene, false, isCurrent);
  });
  return scene.queuedRefresh;
}

export function useSceneProposals({
  workspacePath,
  projectId,
  sceneId,
  enabled,
  refreshKey,
  completedBatchVersion,
}: UseSceneProposalsArgs): UseSceneProposalsResult {
  const active = useRef<SceneRead | null>(null);
  const [snapshot, setSnapshot] = useState<(SceneIdentity & View) | null>(null);

  useLayoutEffect(() => {
    setSnapshot(null);
    if (projectId === null || sceneId === null) return;
    active.current = {
      workspacePath,
      projectId,
      sceneId,
      enabled: false,
      refreshKey: undefined,
      pages: 0,
      pending: null,
      queuedRefresh: null,
      view: INITIAL_VIEW,
      publish: (view) =>
        setSnapshot({ workspacePath, projectId, sceneId, ...view }),
    };
    return () => {
      active.current = null;
    };
  }, [workspacePath, projectId, sceneId]);

  useLayoutEffect(() => {
    const scene = active.current;
    if (!scene) return;
    const refresh = !Object.is(refreshKey, scene.refreshKey);
    const batchCompleted =
      enabled &&
      completedBatchVersion !== undefined &&
      completedBatchVersion !== scene.completedBatchVersion;
    scene.enabled = enabled;
    scene.refreshKey = refreshKey;
    if (enabled) scene.completedBatchVersion = completedBatchVersion;
    if (
      (enabled && scene.view.status === "idle") ||
      batchCompleted ||
      (refresh && scene.view.status !== "idle")
    ) {
      void request(scene, false, () => active.current === scene);
    }
  }, [
    workspacePath,
    projectId,
    sceneId,
    enabled,
    refreshKey,
    completedBatchVersion,
  ]);

  const view =
    snapshot &&
    snapshot.workspacePath === workspacePath &&
    snapshot.projectId === projectId &&
    snapshot.sceneId === sceneId
      ? snapshot
      : INITIAL_VIEW;
  const scene = active.current;
  const read = (more: boolean) =>
    scene &&
    scene.workspacePath === workspacePath &&
    scene.projectId === projectId &&
    scene.sceneId === sceneId
      ? request(scene, more, () => active.current === scene)
      : Promise.resolve(false);
  return {
    status: enabled ? view.status : "idle",
    items: view.items,
    hasMore: view.nextCursor !== null,
    loadingMore: view.loadingMore,
    error: view.error,
    loadMore: async () => {
      if (scene?.enabled) await read(true);
    },
    reload: (whileClosed = false) =>
      scene?.enabled || whileClosed ? read(false) : Promise.resolve(false),
  };
}
