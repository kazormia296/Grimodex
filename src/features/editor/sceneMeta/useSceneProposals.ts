import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  readonly reload: () => Promise<void>;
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
  generation: number;
  pending: boolean;
  view: View;
}

export function useSceneProposals({
  projectId,
  sceneId,
  enabled,
  refreshKey,
}: UseSceneProposalsArgs): UseSceneProposalsResult {
  const active = useRef<SceneRead | null>(null);
  const [snapshot, setSnapshot] = useState<(SceneIdentity & View) | null>(null);

  const readPage = useCallback(
    async (scene: SceneRead, cursor: string | null) => {
      const generation = ++scene.generation;
      const isCurrent = () =>
        active.current === scene && scene.generation === generation;
      const { projectId, sceneId, view: previous } = scene;
      const publish = (view: View) => {
        scene.view = view;
        setSnapshot({ projectId, sceneId, ...view });
      };

      scene.pending = true;
      const loadingMore = cursor !== null;
      const status = previous.status === "ready" ? "ready" : "loading";
      if (status !== previous.status || loadingMore !== previous.loadingMore) {
        publish({ ...previous, status, loadingMore });
      }

      if (previous.status === "idle") {
        // StrictMode can discard the first effect setup before its read starts.
        await Promise.resolve();
        if (!isCurrent()) return;
        if (!scene.enabled) {
          scene.pending = false;
          publish(previous);
          return;
        }
      }

      try {
        const page = await narrativeExtractionListSceneProposals(
          cursor === null
            ? { projectId, sceneId }
            : { projectId, sceneId, cursor },
        );
        if (!isCurrent()) return;

        const items = loadingMore ? [...previous.items] : [];
        const seen = new Set(items.map((item) => item.proposalId));
        for (const item of page.items) {
          if (seen.has(item.proposalId)) continue;
          seen.add(item.proposalId);
          items.push(item);
        }
        publish({
          status: "ready",
          items,
          nextCursor: page.nextCursor,
          loadingMore: false,
          error: null,
        });
      } catch (error) {
        if (!isCurrent()) return;
        publish({
          ...previous,
          status: status === "ready" ? "ready" : "error",
          loadingMore: false,
          error,
        });
      } finally {
        if (isCurrent()) scene.pending = false;
      }
    },
    [],
  );

  useLayoutEffect(() => {
    setSnapshot(null);
    if (projectId === null || sceneId === null) return;
    active.current = {
      projectId,
      sceneId,
      enabled: false,
      refreshKey: undefined,
      generation: 0,
      pending: false,
      view: INITIAL_VIEW,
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
      (refresh && scene.view.status === "ready")
    ) {
      void readPage(scene, null);
    }
  }, [projectId, sceneId, enabled, refreshKey, readPage]);

  const actions = useMemo(() => {
    const request = async (more: boolean) => {
      const scene = active.current;
      if (
        !enabled ||
        !scene?.enabled ||
        scene.projectId !== projectId ||
        scene.sceneId !== sceneId
      )
        return;
      const { nextCursor } = scene.view;
      if (more && (scene.pending || nextCursor === null)) return;
      await readPage(scene, more ? nextCursor : null);
    };
    return { loadMore: () => request(true), reload: () => request(false) };
  }, [enabled, projectId, sceneId, readPage]);

  const view =
    snapshot?.projectId === projectId && snapshot.sceneId === sceneId
      ? snapshot
      : INITIAL_VIEW;
  return {
    status: enabled ? view.status : "idle",
    items: view.items,
    hasMore: view.nextCursor !== null,
    loadingMore: view.loadingMore,
    error: view.error,
    ...actions,
  };
}
