// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useProjectStore } from "@/features/project/projectStore";
import * as treeApi from "@/features/tree/api";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { hasPendingOrFailedAutoSaveForDocument } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { runGridBeatMutation } from "./beat/gridBeatMutationQueue";
import {
  type UnplacedBeat,
  useUnplacedBeatsStore,
} from "./beat/unplacedBeatsStore";
import { createEditorInstanceId } from "./document/documentKey";
import { EditorPane } from "./EditorPane";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  clearRetainedEditorRecoveryDraft,
  draftScope,
  retainEditorRecoveryDraft,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import * as peerGuard from "./inlineAi/inlineAiPeerGuard";
import { LinearSceneBlock } from "./LinearSceneBlock";
import {
  doc,
  editorIn,
  flush,
  ID,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";

const projectId = "beat-load";
const path = "/beat-load.gdx";
const key = { kind: "tree", id: ID, storage: "database" } as const;
const scene: TreeNodeData = {
  id: ID,
  projectId,
  parentId: null,
  nodeType: "scene",
  title: "scene",
  synopsis: "",
  sortOrder: "a0",
  status: null,
  intent: null,
  storyTimeOrder: null,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 8,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const other = { ...scene, id: "other" };
const noop = () => {};
const store = useUnplacedBeatsStore.getState;
const current = () => store().getBeats(ID);
const dirty = () => useEditorSessionStore.getState().isDocumentDirty(key);
const beat = (id: string, text = id): UnplacedBeat => ({
  id,
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text }],
});
const saved = beat("saved");
const gen = beat("gen");
const add = () => act(() => store().addBeat(ID, gen));
let db: ReturnType<typeof installSceneStorage>;

beforeEach(() => {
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
  useTreeStore.setState({ projectId, nodes: [scene, other] });
  useExternalWriteStore.getState().clear();
  store().resetForProject();
  db = installSceneStorage(scene, JSON.stringify([saved]));
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetRetainedEditorRecoveryDraftsForTests();
});

function pane(mode: "central" | "linear", node = scene) {
  return mode === "central" ? (
    <EditorPane
      nodeId={node.id}
      groupIndex={0}
      contentType="scene"
      onFocus={noop}
    />
  ) : (
    <LinearSceneBlock
      sceneId={node.id}
      scene={node}
      isMounted
      isActive
      placeholderHeight={100}
      onHeightChange={noop}
      onFocus={noop}
    />
  );
}

function ready(body = "old body") {
  return waitFor(() => {
    const editor = editorIn(document.body);
    expect(editor.state.doc.textContent).toBe(body);
    expect(editor.isEditable).toBe(true);
  });
}

function reload() {
  act(() => {
    expect(
      notifySameRendererDocumentWrite(
        key,
        { domain: "tree", opType: "test" },
        { inlineAiPending: false },
      ),
    ).toBe("reload");
  });
}

// 合成行のスナップショットを取ってから、指定の SELECT の応答を一度だけ止める。
function holdSelect(table = "tree_nodes") {
  const inner = window.grimodex!;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => release());
  let held = false;
  vi.stubGlobal("grimodex", {
    ...inner,
    invoke: async (command: string, args?: Record<string, unknown>) => {
      const result = await inner.invoke(command, args);
      const sql = String(args?.sql);
      if (
        !held &&
        command === "db_execute" &&
        sql.includes(`from "${table}"`) &&
        (table !== "tree_nodes" || sql.includes('"content"'))
      ) {
        held = true;
        await wait;
      }
      return result;
    },
  });
  return {
    held: () => waitFor(() => expect(held).toBe(true)),
    release: () => act(async () => release()),
  };
}

async function expectSaved(added = gen) {
  expect(current()).toEqual([saved, added]);
  expect(dirty()).toBe(true);
  // 本文には打鍵しない。読込み成功時に予約した分だけ流す。
  await flush();
  expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([saved, added]);
  expect(db.bodyWrites()).toHaveLength(1);
  expect(dirty()).toBe(false);
}

async function expectClean() {
  expect(dirty()).toBe(false);
  expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
  await flush();
  expect(db.writeCommands()).toEqual([]);
}

describe.each(["central", "linear"] as const)("%s", (mode) => {
  it.each(["読み直し", "初回読込み"])(
    "%s中の追加を置き場と DB に残す",
    async (when) => {
      const open = () => render(pane(mode));
      if (when === "読み直し") {
        open();
        await ready();
      }
      const read = holdSelect();
      if (when === "読み直し") reload();
      else open();
      await read.held();
      add();
      expect(current()).toContainEqual(gen);
      expect(dirty()).toBe(false);
      await read.release();
      await ready();
      await expectSaved();
    },
  );

  it("追加なしの初回と読み直しは未保存にせず書かない", async () => {
    render(pane(mode));
    await ready();
    await expectClean();
    const read = holdSelect();
    reload();
    await read.held();
    await read.release();
    await ready();
    expect(current()).toEqual([saved]);
    await expectClean();
  });

  it("消した追加は戻さず、読んだ列と同じ id は重ねない", async () => {
    const read = holdSelect();
    render(pane(mode));
    await read.held();
    add();
    act(() => {
      store().removeBeat(ID, gen.id);
      store().addBeat(ID, beat(saved.id, "duplicate"));
    });
    await read.release();
    await ready();
    expect(current()).toEqual([saved]);
    await expectClean();
  });

  it("連続した通知で古い応答を先に返しても、追加の最新の内容を残す", async () => {
    render(pane(mode));
    await ready();
    const first = holdSelect();
    reload();
    await first.held();
    add();
    const second = holdSelect();
    reload();
    await second.held();
    await first.release();
    const edited = beat(gen.id, "edited");
    act(() => store().updateBeat(ID, gen.id, { content: edited.content }));
    await second.release();
    await ready();
    await expectSaved(edited);
  });

  it("後発が先に成功したら、古い応答を待たず追加の記録を終える", async () => {
    const first = holdSelect();
    render(pane(mode));
    await first.held();
    add();
    reload();
    await ready();
    await expectSaved();
    db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([saved]) });
    reload();
    await waitFor(() => expect(current()).toEqual([saved]));
    await first.release();
    await ready();
    expect(current()).toEqual([saved]);
    expect(dirty()).toBe(false);
  });

  it("読込み失敗で予約せず、次の読込みには追加を持ち越さない", async () => {
    const error = vi.spyOn(toast, "error");
    db.row.content = "{";
    const read = holdSelect();
    render(pane(mode));
    await read.held();
    add();
    await read.release();
    await waitFor(() => expect(error).toHaveBeenCalled());
    await expectClean();
    db.row.content = doc("old body");
    reload();
    await ready();
    expect(current()).toEqual([saved]);
    await expectClean();
  });

  it("列を反映した後、帰属を待つ間の追加も保存する", async () => {
    const read = holdSelect("authorship_spans");
    render(pane(mode));
    await read.held();
    expect(current()).toEqual([saved]);
    add();
    await read.release();
    await ready();
    await expectSaved();
  });

  it("Grid の書込み中は追加を残しても自分では保存しない", async () => {
    const read = holdSelect();
    render(pane(mode));
    await read.held();
    await runGridBeatMutation(ID, async () => {
      add();
      await read.release();
      await ready();
      expect(current()).toEqual([saved, gen]);
      await expectClean();
    });
  });

  it.each(["閉じる", "場面を替える"])(
    "応答前に%sと、次の読込みに古い追加を引き継がない",
    async (action) => {
      const read = holdSelect();
      const view = render(pane(mode));
      await read.held();
      add();
      if (action === "閉じる") {
        view.unmount();
        render(pane(mode));
      } else {
        vi.spyOn(treeApi, "loadSceneFull").mockResolvedValueOnce({
          ...db.row,
          content: doc("other body"),
        });
        view.rerender(pane(mode, other));
        await ready("other body");
        view.rerender(pane(mode));
      }
      await ready();
      expect(current()).toEqual([saved]);
      await read.release();
      await expectClean();
    },
  );
});

it.each(["拒否", "プロジェクトの切替"])(
  "%s で無効な追加の id は合流しない",
  async (reason) => {
    const read = holdSelect();
    render(pane("central"));
    await read.held();
    if (reason === "拒否")
      vi.spyOn(peerGuard, "blockUnplacedBeatEditing").mockReturnValueOnce(true);
    add();
    if (reason !== "拒否") act(() => store().resetForProject());
    expect(current()).toEqual([]);
    act(() => store().setBeats(ID, [gen], "sync"));
    await read.release();
    await ready();
    expect(current()).toEqual([saved]);
    await expectClean();
  },
);

it("central 下書きの選択中に元の下書きがなくなり読み直しても追加を残す", async () => {
  const instance = createEditorInstanceId();
  retainEditorRecoveryDraft(
    key,
    instance,
    { plainText: "draft", prosemirror: JSON.parse(doc("draft")) },
    { scope: draftScope(projectId), version: 0 },
  );
  render(pane("central"));
  const restore = await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
  add();
  clearRetainedEditorRecoveryDraft(key, instance);
  fireEvent.click(restore);
  await ready();
  await expectSaved();
});
