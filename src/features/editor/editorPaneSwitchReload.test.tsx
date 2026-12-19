// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { EditorPane } from "./EditorPane";
import { beatDocOfList } from "./beat/unplacedBeatBasis";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import type { EditorInstanceId } from "./document/documentKey";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import {
  draftScope,
  hasRetainedRecoveryDraftForDocument,
  registeredEditorInstances,
  retainEditorRecoveryDraft,
} from "./editorSaveRegistry";
import {
  append,
  doc,
  docText,
  editorIn,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";
import { useTabStore } from "./tabStore";

const X = "scene-x";
const Y = "scene-y";
const beat = {
  id: "x-beat",
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "X beat" }],
};

function CentralPane() {
  const id = useTabStore((state) => state.activeTabId);
  if (!id) return null;
  return (
    <EditorPane
      nodeId={id}
      contentType="scene"
      groupIndex={0}
      onFocus={() => {}}
    />
  );
}

async function openX() {
  const y = installSceneStorage(makeNodeData({ id: Y, status: "draft" }), "[]");
  const x = installSceneStorage(makeNodeData({ id: X, status: "draft" }), "[]");
  x.row.content = doc("X body");
  y.row.content = doc("Y body");
  const { projectId } = x.node;
  const path = "/switch.gdx";
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: path,
    activeWorkspacePath: path,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useProjectStore.setState({ currentProjectId: projectId });
  useTreeStore.setState({ projectId, nodes: [x.node, y.node] });
  useExternalWriteStore.getState().clear();
  useTabStore.getState().resetForProject();
  useTabStore.getState().openPinned(X);

  const { container } = render(<CentralPane />);
  await waitFor(() => {
    expect(editorIn(container).isEditable).toBe(true);
    expect(editorIn(container).getText()).toBe("X body");
  });
  const pane = container.querySelector<HTMLElement>(
    "[data-editor-loaded-document-id]",
  )!;
  append(editorIn(container), " + edit");
  act(() => useUnplacedBeatsStore.getState().addBeat(X, beat));
  return { x, y, pane };
}

type Scene = ReturnType<typeof installSceneStorage>;

async function switchWithReload(x: Scene, y: Scene) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = vi.fn();
  vi.stubGlobal("grimodex", {
    ...x.bridge,
    invoke: async (...args: Parameters<typeof x.bridge.invoke>) => {
      const [command, request] = args;
      if (
        command === "save_scene_body_bundle" &&
        request?.payload?.sceneId === X
      ) {
        held();
        await gate;
      }
      if (
        request?.params?.includes(Y) ||
        request?.payload?.sceneId === Y ||
        request?.payload?.nodeId === Y
      )
        return y.bridge.invoke(...args);
      return x.bridge.invoke(...args);
    },
  });

  try {
    act(() => useTabStore.getState().openPinned(Y));
    await waitFor(() => expect(held).toHaveBeenCalled());
    y.outsideWrite({ content: doc("Y latest") });
    await act(async () => {
      expect(
        notifySameRendererDocumentWrite(
          treeDocumentKey(Y),
          { domain: "tree", opType: "test" },
          { inlineAiPending: false },
        ),
      ).toBe("reload");
    });
  } finally {
    await act(async () => release());
  }
}

it("切替中に Y の通知が届いて X の保存が失敗しても、中央に X の編集と未配置ビートが残る", async () => {
  const { x, y, pane } = await openX();
  const before = { ...x.row };
  x.beforeBodySave.mockReturnValue("X save failed");
  await switchWithReload(x, y);
  await waitFor(() => expect(pane.dataset.editorDocumentLoading).toBe("false"));
  expect(x.beforeBodySave).toHaveBeenCalledOnce();
  expect(pane.dataset.editorLoadedDocumentId).toBe(X);
  expect(pane.querySelector(".tiptap")).toHaveTextContent("X body + edit");
  expect(editorIn(pane).isEditable).toBe(true);
  expect(useUnplacedBeatsStore.getState().getBeats(X)).toEqual([beat]);
  expect(x.row).toEqual(before);
});

it("切替中に Y の通知が届いたら、X の保存後に Y の最新の本文を開く", async () => {
  const { x, y, pane } = await openX();
  await switchWithReload(x, y);
  await waitFor(() => expect(pane.dataset.editorLoadedDocumentId).toBe(Y));
  expect(x.afterWrite).toHaveBeenCalledBefore(y.afterSelect);
  expect(pane.querySelector(".tiptap")).toHaveTextContent("Y latest");
  expect(docText(x.row.content)).toBe("X body + edit");
  expect(JSON.parse(x.row.unplacedBeatsDoc)).toEqual([beat]);
});

it("切替中に Y の通知が届いても、Y の保持下書きを選んで復元できる", async () => {
  const { x, y, pane } = await openX();
  const [instance] = registeredEditorInstances(X);
  expect(instance).toBeDefined();
  const key = treeDocumentKey(Y);
  retainEditorRecoveryDraft(
    key,
    instance as EditorInstanceId,
    { plainText: "Y draft", prosemirror: JSON.parse(doc("Y draft")) },
    {
      scope: draftScope(y.node.projectId),
      version: y.row.version,
      beats: { readDoc: beatDocOfList([]), list: [] },
    },
  );
  await switchWithReload(x, y);
  expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
  fireEvent.click(await screen.findByText(i18next.t("sceneLoad.restoreDraft")));
  await waitFor(() => expect(pane.dataset.editorLoadedDocumentId).toBe(Y));
  expect(pane.querySelector(".tiptap")).toHaveTextContent("Y draft");
  expect(docText(y.row.content)).toBe("Y latest");
});

it("同じ X の再読込みでは未保存の編集を書かず、外の版を表示する", async () => {
  const { x, pane } = await openX();
  x.outsideWrite({ content: doc("X latest") });
  act(() =>
    useExternalWriteStore.getState().bumpReloadNonce(treeDocumentKey(X)),
  );
  await waitFor(() => expect(editorIn(pane).getText()).toBe("X latest"));
  expect(x.bodyWrites()).toEqual([]);
});
