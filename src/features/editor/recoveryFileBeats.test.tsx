// @vitest-environment happy-dom
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureCloseDrafts,
  captureSwitchDrafts,
} from "@/application/bootstrap/closeUnload";
import { exportRecoveryDrafts } from "@/application/lifecycle/exportRecoveryDrafts";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { hasRetiringSave } from "@/hooks/useAutoSave";
import { saveTextFile } from "@/lib/exportFile";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { EditorPane } from "./EditorPane";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import type { UnplacedBeat } from "./beat/unplacedBeatsStore";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import {
  clearRetainedEditorRecoveryDraftsForScopeChange,
  collectEditorRecoveryDrafts,
} from "./editorSaveRegistry";
import {
  append,
  editorIn,
  ID,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";

vi.mock("@/lib/exportFile", () => ({
  saveTextFile: vi.fn(async () => "/tmp/recovery.json"),
}));

const scene = makeNodeData({ id: ID, status: "draft" });
const { projectId } = scene;
const path = "/recovery.gdx";
const noop = () => {};
const store = useUnplacedBeatsStore.getState;
const written = {
  id: "written",
  beatType: "free",
  pov: "entry-1",
  collapsed: true,
  content: [
    {
      type: "text",
      text: "AI の字",
      marks: [{ type: "authorship", attrs: { source: "ai" } }],
    },
  ],
} satisfies UnplacedBeat;
const plain = {
  id: "plain",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "保存済み" }],
} satisfies UnplacedBeat;
const typed = [{ type: "text", text: "打った字" }];
let db: ReturnType<typeof installSceneStorage>;

beforeEach(() => {
  vi.mocked(saveTextFile).mockClear();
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
  useTreeStore.setState({ projectId, nodes: [scene] });
  useExternalWriteStore.getState().clear();
  store().resetForProject();
  clearRetainedEditorRecoveryDraftsForScopeChange();
  db = installSceneStorage(scene, JSON.stringify([written, plain]));
});

async function open(
  surface: "中央" | "Linear",
  beats: UnplacedBeat[] = [written, plain],
) {
  const view = render(
    surface === "中央" ? (
      <EditorPane
        nodeId={ID}
        groupIndex={0}
        contentType="scene"
        onFocus={noop}
      />
    ) : (
      <LinearSceneBlock
        sceneId={ID}
        scene={scene}
        isMounted
        isActive
        placeholderHeight={100}
        onHeightChange={noop}
        onFocus={noop}
      />
    ),
  );
  await waitFor(() => {
    expect(editorIn(view.container).isEditable).toBe(true);
    expect(store().getBeats(ID)).toEqual(beats);
  });
  return view;
}

async function file() {
  await exportRecoveryDrafts([]);
  const contents = vi.mocked(saveTextFile).mock.lastCall?.[2];
  return JSON.parse(String(contents)) as {
    format: string;
    documents: { plainText: string; unplacedBeats?: UnplacedBeat[] }[];
  };
}

describe.each(["中央", "Linear"] as const)("%sの復旧用ファイル", (surface) => {
  it.each(["開いたまま", "離れた後"])(
    "%sの場面の、本文と未配置ビートの列を並べて書く",
    async (when) => {
      const view = await open(surface);
      db.beforeBodySave.mockReturnValue("save failed");
      act(() => {
        append(editorIn(view.container), " + draft");
        store().updateBeat(ID, plain.id, { content: typed });
      });
      if (when === "離れた後") {
        view.unmount();
        await waitFor(() =>
          expect(hasRetiringSave(treeDocumentKey(ID))).toBe(false),
        );
        store().clearScene(ID);
      }

      const { format, documents } = await file();

      expect(format).toBe("grimodex-recovery-v1");
      expect(documents).toEqual([
        expect.objectContaining({
          plainText: "old body + draft",
          unplacedBeats: [written, { ...plain, content: typed }],
        }),
      ]);
    },
  );

  it("ビートだけを編集した場面も書く", async () => {
    await open(surface);
    db.beforeBodySave.mockReturnValue("save failed");
    act(() => store().updateBeat(ID, plain.id, { content: typed }));

    expect((await file()).documents).toEqual([
      expect.objectContaining({
        plainText: "old body",
        unplacedBeats: [written, { ...plain, content: typed }],
      }),
    ]);
  });

  it("未保存の変更が無い場面は、ビートがあっても書かない", async () => {
    await open(surface);

    expect(collectEditorRecoveryDrafts()).toEqual([]);
    expect(captureSwitchDrafts()).toBeUndefined();
  });

  it("ビートが 1 つも無い場面は、列の項目を付けない", async () => {
    db.row.unplacedBeatsDoc = "[]";
    const view = await open(surface, []);
    db.beforeBodySave.mockReturnValue("save failed");
    act(() => append(editorIn(view.container), " + draft"));

    const { documents } = await file();

    expect(documents).toEqual([
      expect.objectContaining({ plainText: "old body + draft" }),
    ]);
    expect(documents[0]).not.toHaveProperty("unplacedBeats");
  });

  it("終了の確かめは、列が選んだ時のままなら通し、変わった後は通さない", async () => {
    await open(surface);
    db.beforeBodySave.mockReturnValue("save failed");
    act(() => store().updateBeat(ID, plain.id, { content: typed }));
    const same = captureCloseDrafts(true);
    expect(same()).toBe(true);
    expect(same()).toBe(true);

    act(() => store().setBeats(ID, [written], "load"));

    expect(same()).toBe(false);
    expect(captureCloseDrafts(true)()).toBe(true);
  });

  it("切り替えの書き出しは、選んだ時の列を持ち、列が変わった後は通さない", async () => {
    await open(surface);
    db.beforeBodySave.mockReturnValue("save failed");
    act(() => store().updateBeat(ID, plain.id, { content: typed }));
    const selected = captureSwitchDrafts();
    expect(selected?.same()).toBe(true);

    // 読込みで入る列は編集の通知を出さない。
    act(() => store().setBeats(ID, [written], "load"));

    expect(selected?.drafts.documents).toEqual([
      expect.objectContaining({
        unplacedBeats: [written, { ...plain, content: typed }],
      }),
    ]);
    expect(selected?.same()).toBe(false);
  });
});
