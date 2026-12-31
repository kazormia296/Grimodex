// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useCommandCenterSearch } from "@/features/commandCenter/hooks/useCommandCenterSearch";
import {
  registerProvider,
  unregisterProvider,
} from "@/features/commandCenter/providers/registry";
import { usePanelStore } from "@/features/commandCenter/store/commandCenterStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runtime, listenMock } = vi.hoisted(() => ({
  runtime: {
    panelWindow: false,
    workspacePath: "/workspace/a" as string | null,
    workspaceOpenRevision: 1,
    workspaceSwitchInProgress: false,
    workspaceHydrated: true,
    projectId: "p1" as string | null,
    handler: null as ((payload: unknown) => void) | null,
    workspaceChanged: null as (() => void) | null,
  },
  listenMock: vi.fn(
    async (_event: string, handler: (payload: unknown) => void) => {
      runtime.handler = handler;
      return vi.fn();
    },
  ),
}));

vi.mock("@/lib/tauri", () => ({ listen: listenMock }));
vi.mock("@/features/layout/multiwindow/panelWindow", () => ({
  isPanelWindow: () => runtime.panelWindow,
}));
vi.mock("@/features/workspace/store", () => {
  const getState = () => ({
    activeWorkspacePath: runtime.workspacePath,
    workspaceOpenRevision: runtime.workspaceOpenRevision,
    workspaceSwitchInProgress: runtime.workspaceSwitchInProgress,
    workspaceHydrated: runtime.workspaceHydrated,
  });
  return {
    useWorkspaceStore: {
      getState,
      subscribe: (listener: (state: ReturnType<typeof getState>) => void) => {
        runtime.workspaceChanged = () => listener(getState());
        return () => {
          runtime.workspaceChanged = null;
        };
      },
    },
  };
});
vi.mock("@/features/project/projectStore", () => ({
  useProjectStore: {
    getState: () => ({ currentProjectId: runtime.projectId }),
  },
}));

import { useReindexProgressStore } from "./reindexProgressStore";
import { useReindexProgressListener } from "./useReindexProgressListener";

function payload(overrides: Record<string, unknown> = {}) {
  return {
    projectId: "p1",
    runId: "run-1",
    sceneIndex: 1,
    sceneId: "scene-1",
    totalScenes: 3,
    chunksIndexed: 5,
    done: false,
    ...overrides,
  };
}

beforeEach(() => {
  listenMock.mockClear();
  runtime.handler = null;
  runtime.panelWindow = false;
  runtime.workspacePath = "/workspace/a";
  runtime.workspaceOpenRevision = 1;
  runtime.workspaceSwitchInProgress = false;
  runtime.workspaceHydrated = true;
  runtime.projectId = "p1";
  useReindexProgressStore.getState().clear();
});

afterEach(() => cleanup());

describe("useReindexProgressListener", () => {
  it("does not subscribe in a panel window", () => {
    runtime.panelWindow = true;
    renderHook(() => useReindexProgressListener());
    expect(listenMock).not.toHaveBeenCalled();
  });

  it("別窓は現在の作品の終了通知だけで再検索し、進捗表示を引き取らない", async () => {
    vi.useFakeTimers();
    runtime.panelWindow = true;
    const search = vi.fn(async () => ({
      id: "semantic",
      title: "semantic",
      order: 2,
      items: [],
    }));
    registerProvider({
      id: "semantic",
      title: "semantic",
      order: 2,
      hideWhenEmpty: true,
      cacheKeyExtras: (extras) => String(extras.indexGeneration),
      search,
    });
    try {
      const panel = renderHook(() => useCommandCenterSearch(usePanelStore));
      act(() => usePanelStore.getState().setQuery("hello"));
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledOnce();
      act(() => {
        runtime.handler?.(payload());
        runtime.handler?.(payload({ projectId: "p2", done: true }));
        runtime.handler?.(payload({ runId: undefined, done: true }));
        runtime.workspaceSwitchInProgress = true;
        runtime.handler?.(payload({ done: true, sceneIndex: 3 }));
      });
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledOnce();
      expect(listenMock).toHaveBeenCalledWith(
        "semantic:reindex_progress",
        expect.any(Function),
      );
      act(() => {
        runtime.workspaceSwitchInProgress = false;
        runtime.workspaceChanged?.();
      });
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledTimes(2);
      act(() => runtime.handler?.(payload({ done: true, sceneIndex: 3 })));
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledTimes(2);
      act(() =>
        runtime.handler?.(payload({ runId: "interrupted", done: true })),
      );
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledTimes(3);
      expect(useReindexProgressStore.getState()).toMatchObject({
        active: false,
        running: false,
        current: null,
      });
      runtime.workspaceSwitchInProgress = true;
      runtime.handler?.(payload({ runId: "old-revision", done: true }));
      runtime.workspaceOpenRevision++;
      runtime.workspaceSwitchInProgress = false;
      runtime.workspaceChanged?.();
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledTimes(3);
      panel.unmount();
      expect(runtime.workspaceChanged).toBeNull();
      const generation = useReindexProgressStore.getState().indexGeneration;
      runtime.handler?.(payload({ runId: "late", done: true }));
      expect(useReindexProgressStore.getState().indexGeneration).toBe(
        generation,
      );
    } finally {
      unregisterProvider("semantic");
      usePanelStore.getState().reset();
      vi.useRealTimers();
    }
  });

  it("メイン窓で中断の通知を成功として表示せず、呼出しの失敗で一度だけ更新する", () => {
    const progress = useReindexProgressStore.getState();
    progress.begin("/workspace/a", 1, "p1", "run-1");
    renderHook(() => useReindexProgressListener());
    runtime.handler?.(payload({ done: true }));
    expect(useReindexProgressStore.getState().finished).toBe(false);
    progress.fail("run-1");
    progress.finish("run-1");
    expect(useReindexProgressStore.getState().indexGeneration).toBe(
      progress.indexGeneration + 1,
    );
  });

  it("accepts progress for the active workspace/project/run", () => {
    useReindexProgressStore.getState().begin("/workspace/a", 1, "p1", "run-1");
    renderHook(() => useReindexProgressListener());
    runtime.handler?.(payload());
    expect(useReindexProgressStore.getState().current?.sceneId).toBe("scene-1");
  });

  it("ignores foreign project and foreign run events", () => {
    useReindexProgressStore.getState().begin("/workspace/a", 1, "p1", "run-1");
    renderHook(() => useReindexProgressListener());
    runtime.handler?.(payload({ projectId: "p2" }));
    runtime.handler?.(payload({ runId: "run-old" }));
    expect(useReindexProgressStore.getState().current).toBeNull();
  });

  it("rejects the old workspace even when projectId is the same", () => {
    useReindexProgressStore
      .getState()
      .begin("/workspace/a", 1, "default-project", "run-a");
    runtime.workspacePath = "/workspace/b";
    runtime.projectId = "default-project";
    renderHook(() => useReindexProgressListener());
    runtime.handler?.(
      payload({ projectId: "default-project", runId: "run-a" }),
    );
    expect(useReindexProgressStore.getState().current).toBeNull();
  });

  it("rejects an old DB revision when path and projectId are unchanged", () => {
    useReindexProgressStore
      .getState()
      .begin("/workspace/a", 1, "default-project", "run-a");
    runtime.workspaceOpenRevision = 2;
    runtime.projectId = "default-project";
    renderHook(() => useReindexProgressListener());
    runtime.handler?.(
      payload({ projectId: "default-project", runId: "run-a" }),
    );
    expect(useReindexProgressStore.getState().current).toBeNull();
  });

  it("rejects progress while workspace hydration is in flight", () => {
    useReindexProgressStore.getState().begin("/workspace/a", 1, "p1", "run-1");
    runtime.workspaceSwitchInProgress = true;
    renderHook(() => useReindexProgressListener());
    runtime.handler?.(payload());
    expect(useReindexProgressStore.getState().current).toBeNull();
  });

  it("rejects a legacy payload with no projectId/runId", () => {
    useReindexProgressStore
      .getState()
      .begin("/workspace/a", 1, "p1", "legacy-active-run");
    renderHook(() => useReindexProgressListener());
    const { projectId: _projectId, runId: _runId, ...legacy } = payload();
    runtime.handler?.(legacy);
    expect(useReindexProgressStore.getState().current).toBeNull();
  });

  it("rejects a legacy payload when there is no active run", () => {
    renderHook(() => useReindexProgressListener());
    const { projectId: _projectId, runId: _runId, ...legacy } = payload();
    runtime.handler?.(legacy);
    expect(useReindexProgressStore.getState().current).toBeNull();
  });

  it("rejects a legacy payload left behind by the previous workspace", () => {
    useReindexProgressStore
      .getState()
      .begin("/workspace/a", 1, "default-project", "legacy-run-a");
    runtime.workspacePath = "/workspace/b";
    runtime.projectId = "default-project";
    renderHook(() => useReindexProgressListener());
    const { projectId: _projectId, runId: _runId, ...legacy } = payload();
    runtime.handler?.(legacy);
    expect(useReindexProgressStore.getState().current).toBeNull();
  });

  it("does not misattribute an old project's legacy event to a new active run", () => {
    runtime.projectId = "project-b";
    useReindexProgressStore
      .getState()
      .begin("/workspace/a", 1, "project-b", "new-run-with-legacy-backend");
    renderHook(() => useReindexProgressListener());
    const {
      projectId: _projectId,
      runId: _runId,
      ...legacy
    } = payload({
      done: true,
    });
    runtime.handler?.(legacy);
    expect(useReindexProgressStore.getState().current).toBeNull();
  });
});
