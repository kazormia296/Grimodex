import { useLayoutEffect, useRef, useState } from "react";
import {
  narrativeExtractionListSceneProposals,
  type SceneProposalItem,
} from "@/application/narrative-extraction/nativeApi";

export interface UseSceneProposalsArgs {
  readonly projectId: string | null;
  readonly sceneId: string | null;
  readonly enabled: boolean;
  readonly refreshKey?: unknown;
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
  readonly projectId: string;
  readonly sceneId: string;
}

interface SceneRead extends SceneIdentity {
  enabled: boolean;
  refreshKey: unknown;
  pages: number;
  pending: Promise<boolean> | null;
  queuedRefresh: Promise<boolean> | null;
  view: View;
  publish: (view: View) => void;
}

async function readPages(
  scene: SceneRead,
  more: boolean,
  isCurrent: () => boolean,
) {
  const { projectId, sceneId, view: previous } = scene;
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
    const items = more ? [...previous.items] : [];
    const seen = new Set(items.map((item) => item.proposalId));
    const pageCount = more ? 1 : Math.max(1, scene.pages);
    let cursor = more ? previous.nextCursor : null;
    let read = 0;
    do {
      const page = await narrativeExtractionListSceneProposals(
        cursor === null
          ? { projectId, sceneId }
          : { projectId, sceneId, cursor },
      );
      if (!isCurrent()) return false;
      for (const item of page.items) {
        if (seen.has(item.proposalId)) continue;
        seen.add(item.proposalId);
        items.push(item);
      }
      cursor = page.nextCursor;
      read++;
    } while (cursor !== null && read < pageCount);

    scene.pages = more ? scene.pages + read : read;
    publish({
      status: "ready",
      items,
      nextCursor: cursor,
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
  projectId,
  sceneId,
  enabled,
  refreshKey,
}: UseSceneProposalsArgs): UseSceneProposalsResult {
  const active = useRef<SceneRead | null>(null);
  const [snapshot, setSnapshot] = useState<(SceneIdentity & View) | null>(null);

  useLayoutEffect(() => {
    setSnapshot(null);
    if (projectId === null || sceneId === null) return;
    active.current = {
      projectId,
      sceneId,
      enabled: false,
      refreshKey: undefined,
      pages: 0,
      pending: null,
      queuedRefresh: null,
      view: INITIAL_VIEW,
      publish: (view) => setSnapshot({ projectId, sceneId, ...view }),
    };
    return () => {
      active.current = null;
    };
  }, [projectId, sceneId]);

  useLayoutEffect(() => {
    const scene = active.current;
    if (!scene) return;
    const refresh = !Object.is(refreshKey, scene.refreshKey);
    scene.enabled = enabled;
    scene.refreshKey = refreshKey;
    if (
      (enabled && scene.view.status === "idle") ||
      (refresh && scene.view.status !== "idle")
    ) {
      void request(scene, false, () => active.current === scene);
    }
  }, [projectId, sceneId, enabled, refreshKey]);

  const view =
    snapshot?.projectId === projectId && snapshot.sceneId === sceneId
      ? snapshot
      : INITIAL_VIEW;
  const scene = active.current;
  const read = (more: boolean) =>
    scene && scene.projectId === projectId && scene.sceneId === sceneId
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
