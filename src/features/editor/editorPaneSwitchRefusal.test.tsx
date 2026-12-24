// @vitest-environment happy-dom
import { useLayoutEffect } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PANEL_WINDOWS_STILL_OPEN_MESSAGE } from "@/../electron/shared/panelWorkspaceSwitchError";
import * as quiescence from "@/application/lifecycle/quiescenceCoordinator";
import {
  acquireQuiescenceLease,
  isQuiescenceLeaseActive,
} from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as windowControls from "@/components/WindowControls";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import { useProjectStore } from "@/features/project/projectStore";
import { SceneEditor } from "@/features/tree/SceneEditor";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  applyWorkspaceLifecycleProjectionForTest,
  resetWorkspaceLifecycleProjectionForTest,
} from "@/features/workspace/workspaceLifecycleProjection";
import { WorkspaceViewHost } from "@/features/workspace/WorkspaceViewHost";
import { hasAnyPendingOrFailedAutoSave } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import * as documents from "./document/loadEditorDocument";
import { useEditorSessionStore } from "./editorSessionStore";
import { proseRevertWatch } from "./inlineAi/proseRevertWatch";
import {
  doc,
  editorIn,
  flush,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";
import * as sceneBody from "./sceneBodyBundleApi";
import { useTabStore } from "./tabStore";

const scene = makeNodeData({ id: "scene", status: "draft" });
const stagingId = "proposal";
const original = "反映前の本文";
const proposal = "提案の一文";
const next = "/next.gdx";
const switchRender = vi.fn();

// 作業場ごとの key は実際のホストに任せ、中央の一画面だけを配置する。
vi.mock("./EditorWorkspaceController", () => ({
  EditorWorkspaceController: function CentralPane() {
    const switching = useWorkspaceStore((s) => s.workspaceSwitchInProgress);
    useLayoutEffect(() => {
      if (switching) switchRender(isQuiescenceLeaseActive("workspace-open"));
    }, [switching]);
    return <SceneEditor />;
  },
}));
vi.mock("@/application/composition/runtimeStoreCompositionLoader", () => ({
  ensureRuntimeStoreComposition: async () => {},
}));
vi.mock("@/application/workspace/workspaceHydration", () => ({
  hydrateWorkspaceStores: async () => {},
}));
vi.mock("@/runtime/workspaceViewportContext", () => ({
  useWorkspaceViewportProfile: () => "wide",
}));
vi.mock("./Toolbar", () => ({ Toolbar: () => null }));
vi.mock("./SceneMetaPanel", () => ({ SceneMetaPanel: () => null }));

async function accepted() {
  const storage = installSceneStorage(scene, "[]");
  storage.row.content = doc(original);
  const open = vi.fn<() => Promise<unknown>>();
  const revert = vi.fn();
  vi.stubGlobal("grimodex", {
    ...storage.bridge,
    invoke: async (...args: Parameters<typeof storage.bridge.invoke>) => {
      const [command, request] = args;
      if (command === "open_workspace") return open();
      if (command === "get_global_settings") return { ok: true, value: {} };
      if (
        command === "agent_apply_prose_stage" ||
        command === "agent_revert_prose_stage"
      ) {
        const payload = request!.payload!;
        if (command === "agent_revert_prose_stage") revert(payload.stagingId);
        return storage.bridge.invoke("save_scene_body_bundle", {
          payload: payload.body as Record<string, unknown>,
        });
      }
      return storage.bridge.invoke(...args);
    },
  });
  const path = "/current.gdx";
  setCurrentWorkspaceIdentity({ path, openRevision: 1 });
  useWorkspaceStore.setState({
    view: "editor",
    activeWorkspaceId: "current",
    activeWorkspacePath: path,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceLifecycleStatus: "ready",
    workspaceLifecycleActivation: "ready",
    workspaceLifecycleBindingToken: "current",
  });
  publishCurrentProjectId(scene.projectId);
  useProjectStore.setState({ currentProjectId: scene.projectId });
  seedWritableProject();
  useTreeStore.setState({
    projectId: scene.projectId,
    nodes: [scene],
    scenes: [scene],
    activeSceneId: scene.id,
  });
  useTabStore.getState().openPinned(scene.id);
  const load = vi.spyOn(documents, "loadEditorDocument");
  const { container } = render(<WorkspaceViewHost />);
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
  const editor = editorIn(container);
  expect(editor.getText()).toBe(original);
  const before = editor.getJSON();
  act(() =>
    useProseStagingStore.getState().enqueue({
      sceneId: scene.id,
      stagingId,
      mode: "insert",
      text: proposal,
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: /^反映/ }));
  await waitFor(() =>
    expect(proseRevertWatch.get(scene.id)?.stagingId).toBe(stagingId),
  );
  expect(proseRevertWatch.get(scene.id)?.editor).toBe(editor);
  expect(editor.can().undo()).toBe(true);
  expect(editor.getText()).toContain(proposal);
  expect(JSON.parse(storage.row.content)).toEqual(editor.getJSON());
  expect(useEditorSessionStore.getState().dirtyDocumentIds.size).toBe(0);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
  expect(load).toHaveBeenCalledOnce();
  load.mockClear();

  async function checkRefusal() {
    expect(useWorkspaceStore.getState()).toMatchObject({
      view: "editor",
      activeWorkspacePath: path,
      workspaceOpenRevision: 1,
      workspaceSwitchInProgress: false,
      workspaceHydrated: true,
    });
    expect(isQuiescenceLeaseActive()).toBe(false);
    await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
    expect(editorIn(container)).toBe(editor);
    expect.soft(load.mock.calls.length).toBe(0);
    expect.soft(proseRevertWatch.get(scene.id)?.stagingId).toBe(stagingId);
    expect.soft(editor.can().undo()).toBe(true);
    act(() => {
      expect.soft(editor.commands.undo()).toBe(true);
    });
    expect.soft(editor.getJSON()).toEqual(before);
    await flush();
    expect.soft(revert).toHaveBeenCalledExactlyOnceWith(stagingId);
  }
  return { open, checkRefusal, storage, load, container, editor };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  switchRender.mockClear();
  resetWorkspaceLifecycleProjectionForTest();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  useTabStore.setState(useTabStore.getInitialState());
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  publishCurrentProjectId(null);
});

it("別窓の拒否の後も同じ文書の取消と編集履歴を保持する", async () => {
  const { open, checkRefusal, editor } = await accepted();
  let refuse!: () => void;
  const panel = new Promise<void>((resolve) => {
    refuse = resolve;
  });
  open.mockImplementationOnce(async () => {
    await panel;
    throw new Error(PANEL_WINDOWS_STILL_OPEN_MESSAGE);
  });
  let opening!: Promise<string>;
  try {
    await act(async () => {
      opening = useWorkspaceStore.getState().openWorkspace(next);
    });
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(switchRender).toHaveBeenCalledWith(true);
    expect(editor.isEditable).toBe(false);
    expect(
      editor.view.dom.closest("[data-editor-document-loading]"),
    ).toHaveAttribute("data-editor-document-loading", "false");
  } finally {
    await act(async () => {
      refuse();
      await expect(opening).resolves.toBe("failed");
    });
  }
  expect(useWorkspaceStore.getState().error).toBe(
    i18next.t("workspace.switchBlockedByPanelWindow"),
  );
  await checkRefusal();
});

it("静止の拒否の後も同じ文書の取消と編集履歴を保持する", async () => {
  const { open, checkRefusal } = await accepted();
  const strict = vi
    .spyOn(quiescence, "flushStrictQuiescence")
    .mockRejectedValueOnce(new quiescence.StrictQuiescenceError([]));
  await act(async () => {
    await expect(
      useWorkspaceStore.getState().openWorkspace(next),
    ).resolves.toBe("failed");
  });
  expect(switchRender).toHaveBeenCalledWith(true);
  expect(strict).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  await checkRefusal();
});

it("静止の解放が切替開始の描画より先でも拒否後は同じ文書を読み直さず履歴と取消を保持する", async () => {
  const { checkRefusal } = await accepted();
  // 開始の通知と解放を同じ描画にまとめ、終了の通知だけを次の描画に分ける。
  act(() => {
    const lease = acquireQuiescenceLease("workspace-open");
    try {
      useWorkspaceStore.setState({
        workspaceSwitchInProgress: true,
        workspaceHydrated: false,
      });
    } finally {
      lease.release();
    }
  });
  expect(switchRender).toHaveBeenCalledExactlyOnceWith(false);
  await act(async () => {
    useWorkspaceStore.setState({
      workspaceHydrated: true,
      error: i18next.t("workspace.switchBlockedByPanelWindow"),
      workspaceSwitchInProgress: false,
    });
  });
  await checkRefusal();
});

it("切替成功時は新しい作業場の同じ ID の文書を一度読み込み、取消の監視と編集履歴を引き継がない", async () => {
  const { open, storage, load, container, editor } = await accepted();
  const project = useProjectStore.getState();
  vi.spyOn(project, "initCurrentProject").mockResolvedValueOnce(undefined);
  vi.spyOn(project, "loadProjectWithinLifecycle").mockResolvedValueOnce(
    undefined,
  );
  open.mockImplementationOnce(async () => {
    storage.row.content = doc("切替先の本文");
    return {
      ok: true,
      value: {
        status: "ready",
        workspace: { workspaceId: "next", name: "next", isExisting: true },
        lifecycle: {
          schemaVersion: 1,
          revision: 2,
          status: "ready",
          activation: "ready",
          bindingToken: "next",
        },
      },
    };
  });
  await act(async () => {
    await expect(
      useWorkspaceStore.getState().openWorkspace(next),
    ).resolves.toBe("opened");
  });
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
  const target = editorIn(container);
  expect(target).not.toBe(editor);
  expect(target.getText()).toBe("切替先の本文");
  expect(load).toHaveBeenCalledOnce();
  expect(proseRevertWatch.get(scene.id)).toBeUndefined();
  expect(target.can().undo()).toBe(false);
});

async function renderLifecycle(
  revision: number,
  status: "transition" | "ready",
  bindingToken: string,
) {
  await act(async () => {
    applyWorkspaceLifecycleProjectionForTest(
      useWorkspaceStore.getState,
      useWorkspaceStore.setState,
      {
        schemaVersion: 1,
        revision,
        status,
        bindingToken,
        activation: status === "transition" ? "none" : "ready",
      },
    );
  });
}

it("切替の描画を同じ編集器の Ready で終えても、native の切替は読み直し、取消の監視と編集履歴を引き継がない", async () => {
  const { editor, load, container } = await accepted();
  const revert = vi.spyOn(sceneBody, "revertProseStageWithSceneBody");
  const pane = editor.view.dom.closest("[data-editor-document-loading]");
  await renderLifecycle(2, "transition", "current");
  expect(pane).toHaveAttribute("data-editor-document-loading", "true");
  await renderLifecycle(3, "ready", "current");
  await waitFor(() =>
    expect(pane).toHaveAttribute("data-editor-document-loading", "false"),
  );
  expect(load).toHaveBeenCalledOnce();
  expect(editorIn(container)).toBe(editor);
  expect(editor.can().undo()).toBe(false);
  await flush();
  expect(revert).not.toHaveBeenCalled();
});

it("切替の描画を別の作業場の Ready で終えると、起動画面へ移り、編集器は作り直される", async () => {
  const { open, storage, container, editor } = await accepted();
  const previous = editor.view.dom;
  // 起動画面のネイティブ窓操作はこの描画に含めない。
  vi.spyOn(windowControls, "WindowControls").mockReturnValue(null);
  await renderLifecycle(2, "transition", "current");
  await renderLifecycle(3, "ready", "next");
  expect(useWorkspaceStore.getState().view).toBe("launcher");
  expect(previous).not.toBeInTheDocument();

  const project = useProjectStore.getState();
  vi.spyOn(project, "initCurrentProject").mockResolvedValueOnce(undefined);
  vi.spyOn(project, "loadProjectWithinLifecycle").mockResolvedValueOnce(
    undefined,
  );
  open.mockImplementationOnce(async () => {
    storage.row.content = doc("切替先の本文");
    return {
      ok: true,
      value: {
        status: "ready",
        workspace: { workspaceId: "next", name: "next", isExisting: true },
        lifecycle: {
          schemaVersion: 1,
          revision: 4,
          status: "ready",
          activation: "ready",
          bindingToken: "next",
        },
      },
    };
  });
  await act(async () => {
    await expect(
      useWorkspaceStore.getState().openWorkspace(next),
    ).resolves.toBe("opened");
  });
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
  const target = editorIn(container);
  expect(target).not.toBe(editor);
  expect(target.view.dom).not.toBe(previous);
  expect(target.getText()).toBe("切替先の本文");
});

it("作業場の revision だけが進むと、同じ文書を読み直し、取消を引き継がない", async () => {
  const { load } = await accepted();
  const revert = vi.spyOn(sceneBody, "revertProseStageWithSceneBody");
  cleanup();
  const { container } = render(<SceneEditor />);
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
  const editor = editorIn(container);
  expect(editor.getText()).toContain(proposal);
  // アンマウントを経た編集器にも、読み直しの前に履歴と取消の監視を用意する。
  act(() =>
    useProseStagingStore.getState().enqueue({
      sceneId: scene.id,
      stagingId: "second",
      mode: "insert",
      text: "次の提案",
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: /^反映/ }));
  await waitFor(() =>
    expect(proseRevertWatch.get(scene.id)?.stagingId).toBe("second"),
  );
  expect(editor.can().undo()).toBe(true);
  expect(load).toHaveBeenCalledOnce();
  load.mockClear();

  await act(async () => {
    useWorkspaceStore.setState({ workspaceOpenRevision: 2 });
  });
  await waitFor(() => expect(editorIn(container).isEditable).toBe(true));
  expect(editorIn(container)).toBe(editor);
  expect(load).toHaveBeenCalledOnce();
  expect(editor.can().undo()).toBe(false);
  await flush();
  expect(revert).not.toHaveBeenCalled();
});
