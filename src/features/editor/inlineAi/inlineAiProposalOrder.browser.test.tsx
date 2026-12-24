import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProseStagingStore as store } from "@/features/agent-writes/proseStagingStore";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { documentKeyForEditor } from "../document/documentKey";
import { saveDocument } from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { repairTabGroups } from "../tabGroupInvariant";
import { useTabStore } from "../tabStore";
import type { StagedProsePorts } from "./applyStagedProse";
import { useInlineAiStore } from "./inlineAiStore";
import { proseRevertWatch } from "./proseRevertWatch";
import { useAgentProseStaging } from "./useAgentProseStaging";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock(
  "@/application/externalWrites/externalWriteProjectors",
  async (original) => ({
    ...(await original<
      typeof import("@/application/externalWrites/externalWriteProjectors")
    >()),
    getExternalWriteProjectors: () => ({}),
  }),
);
vi.mock("@/features/agent-writes/prose", async (original) => ({
  ...(await original<typeof import("@/features/agent-writes/prose")>()),
  loadLatestProposedProse: async () => null,
  loadProposedProseById: async (stagingId: string) => ({
    sceneId,
    stagingId,
    mode: "append",
    text: stagingId,
  }),
}));
vi.mock("../editorSaveRegistry", { spy: true });
vi.mock("../tabGroupInvariant", { spy: true });

const sceneId = "scene";
const key = documentKeyForEditor("scene", sceneId);
const ai = useInlineAiStore.getState;
const editors: Editor[] = [];
const ports: StagedProsePorts = {
  isCurrentEditor: () => true,
  captureSave: () => ({
    editGeneration: 0,
    binding: {
      kind: "tree",
      nodeType: "scene",
      id: sceneId,
      storage: "database",
      loadedVersion: 1,
    },
  }),
  persist: async (apply) => {
    apply.payload.beforeSend();
    apply.project(2);
  },
  reload: vi.fn(),
};
function pane(group: 0 | 1) {
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark],
    content: "<p>本文</p>",
  });
  editors.push(editor);
  document.body.append(editor.view.dom);
  const hook = renderHook(() => {
    const diff = useInlineAiDiff(editor, group);
    return useAgentProseStaging(editor, sceneId, diff, group, ports);
  });
  return { editor, actions: hook.result };
}
function arrive(entityId: string) {
  const projectId = getCurrentProjectId();
  return act(() =>
    processExternalEventsForTest(
      [
        {
          id: 1,
          eventUid: entityId,
          projectId,
          sceneId,
          domain: "prose",
          opType: "prose.propose",
          entityType: "prose_staging",
          entityId,
          payload: "{}",
          sessionId: "external",
          sequence: 1,
          timestamp: 1,
          prevHash: "0",
          hash: "1",
        },
      ],
      projectId,
    ),
  );
}

beforeEach(() => {
  seedWritableProject();
  useTreeStore.setState({ projectId: getCurrentProjectId() });
  vi.mocked(saveDocument).mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  for (const editor of editors.splice(0)) {
    editor.view.dom.remove();
    editor.destroy();
  }
  stopExternalWriteFeed();
  proseRevertWatch.clearAll();
  store.setState(store.getInitialState(), true);
  useEditorSessionStore.getState().resetForProject();
  vi.mocked(repairTabGroups).mockReset();
  useTabStore.setState(useTabStore.getInitialState());
  useTreeStore.setState(useTreeStore.getInitialState());
  ai().reset();
});

it("保存の確認中に届いた提案は先頭を反映した後に表示する", async () => {
  const { editor, actions } = pane(0);
  let release!: () => void;
  const saving = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(saveDocument).mockReturnValueOnce(saving);
  act(() => useEditorSessionStore.getState().setDocumentDirty(key, true));
  await arrive("先頭");
  await waitFor(() => expect(saveDocument).toHaveBeenCalledOnce());
  await arrive("次案");
  await act(async () => {
    useEditorSessionStore.getState().setDocumentDirty(key, false);
    release();
  });
  await waitFor(() => expect(ai().stagingId).toBe("先頭"));
  expect(editor.view.dom.textContent).toBe("本文先頭");
  await act(() => actions.current.acceptWithStaging());
  await waitFor(() => expect(ai().stagingId).toBe("次案"));
  expect(editor.view.dom.textContent).toBe("本文先頭次案");
});

it("同じ場面の分割表示では受取りの画面だけに差分を出す", async () => {
  vi.mocked(repairTabGroups).mockImplementation((_prev, next) => next);
  const tab = {
    nodeId: sceneId,
    contentType: "scene",
    isPreview: false,
  } as const;
  useTabStore.setState({
    tabs: [tab],
    secondaryTabs: [tab],
    activeTabId: sceneId,
    secondaryActiveTabId: sceneId,
    secondaryGroupOpen: true,
    activeGroupIndex: 1,
  });
  const left = pane(0);
  const right = pane(1);
  await arrive("追記");
  await waitFor(() => expect(ai().status).toBe("diffShown"));
  expect(ai().activeEditor).toBe(right.editor);
  expect(left.editor.view.dom.textContent).toBe("本文");
  expect(right.editor.view.dom.textContent).toBe("本文追記");
});
