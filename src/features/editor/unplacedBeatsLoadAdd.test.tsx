// @vitest-environment happy-dom
import { DndContext, useDndContext } from "@dnd-kit/core";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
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
import {
  captureCloseDrafts,
  discardCloseDrafts,
} from "@/application/bootstrap/closeUnload";
import { createCloseQuiescenceController } from "@/application/lifecycle/closeQuiescenceController";
import { flushStrictQuiescence } from "@/application/lifecycle/quiescenceCoordinator";
import {
  _resetQuiescenceLeasesForTests,
  acquireQuiescenceLease,
  type QuiescenceLeaseReason,
} from "@/application/lifecycle/quiescenceLease";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import {
  externalDocumentStateKey,
  RETIRED_SAVE_OP_TYPE,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import * as mountApi from "@/features/external-mount/api";
import {
  forgetDiskContents,
  rememberDiskContent,
} from "@/features/external-mount/diskContentBaseline";
import { resolveReloadConflict } from "@/features/external-mount/mountManager";
import { useExternalRootStore } from "@/features/external-mount/externalRootStore";
import {
  _resetWriteBackTimers,
  flushAllWriteBacksStrict,
} from "@/features/external-mount/writeBack";
import { useProjectStore } from "@/features/project/projectStore";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import * as treeApi from "@/features/tree/api";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import {
  flushAllAutoSaves,
  hasPendingOrFailedAutoSaveForDocument,
  hasRetiringSave,
  subscribeAutoSaveUnsavedState,
} from "@/hooks/useAutoSave";
import { debugLog } from "@/lib/debugLog";
import { externalEditConflictArrival } from "@/lib/externalEditConflictRegistry";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { setAiProviderReady } from "@/test-utils/aiProviderReady";
import { seedWritableProject } from "@/test-utils/writableProject";
import type { CloseControl } from "@/types/grimodex-bridge.d.ts";
import { addUnplacedBeatFromGrid } from "./beat/addUnplacedBeatFromGrid";
import { placeBeatAtEnd, unplaceBeat } from "./beat/beatOperations";
import {
  beatDocOf,
  beatDocOfList,
  getUnplacedBeatBasis,
  recordUnplacedBeatBasis,
  retainedBeatsOf,
} from "./beat/unplacedBeatBasis";
import { generateBeatsFromSynopsis } from "./beat/generateBeatsFromSynopsis";
import { listPlacedBeatsFromJson } from "./beat/listPlacedBeats";
import * as stream from "./beat/streamInlineAiText";
import {
  isUnplacedBeatLoading,
  keepBeatsThroughLoad,
  setBeatComposing,
} from "./beat/unplacedBeatLoad";
import {
  allowBeatDiscard,
  isBeatDiscardAllowed,
  type UnplacedBeat,
  unplacedBeatEditRevision,
  useUnplacedBeatsStore,
} from "./beat/unplacedBeatsStore";
import { BeatsHeader } from "./BeatsHeader";
import {
  createEditorInstanceId,
  encodeDocumentKey,
} from "./document/documentKey";
import * as sidecars from "./document/sceneSidecars";
import { EditorPane } from "./EditorPane";
import { useCursorSettingsStore } from "./cursorSettingsStore";
import {
  announcePersistedBinding,
  clearRetainedEditorRecoveryDraft,
  collectEditorRecoveryDrafts,
  discardDocumentInGroup,
  discardRegisteredDocumentDrafts,
  draftScope,
  retainEditorRecoveryDraft,
  saveDocument,
  saveScene,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import * as registry from "./inlineAi/editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { handOffSceneVersion } from "./sceneVersionHandoff";
import { TabBar } from "./TabBar";
import { useTabStore } from "./tabStore";
import {
  buildLinearPinnedIndexes,
  extractLinearVirtualIndexes,
} from "./linearVirtualization";
import { SceneBeatNode } from "./SceneBeatNode";
import {
  append,
  doc,
  docText,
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
  synopsis: "synopsis",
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
const saved: UnplacedBeat = {
  id: "saved",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "saved" }],
};
const generated = { content: [{ type: "text", text: "generated" }] };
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
  // 同じ欄を両方の表示の横に置き、本文を閉じた後の解除も観測する。
  useSettingsStore.setState({
    cache: { "editor.sceneMetaPanelOpen": "false" },
  });
  seedWritableProject();
  setAiProviderReady();
  useTreeStore.setState({ projectId, nodes: [scene, other] });
  useExternalWriteStore.getState().clear();
  store().resetForProject();
  db = installSceneStorage(scene, JSON.stringify([saved]));
});

afterEach(() => {
  vi.restoreAllMocks();
});

const modes = ["central", "linear"] as const;
type Mode = (typeof modes)[number];
function pane(mode: Mode, node = scene, groupIndex: 0 | 1 = 0) {
  return mode === "central" ? (
    <EditorPane
      nodeId={node.id}
      groupIndex={groupIndex}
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

function DropState() {
  const { droppableContainers } = useDndContext();
  const zone = droppableContainers.get("unplaced-drop-zone");
  return <span data-testid="drop-disabled">{String(zone?.disabled)}</span>;
}

function header(editor: Editor | null = null) {
  return render(
    <DndContext>
      <BeatsHeader sceneId={ID} editor={editor} setMentionPopup={noop} />
      <DropState />
    </DndContext>,
  );
}

const add = () => screen.getByTestId("beats-add-button");
const generate = () => screen.getByTestId("beats-generate-from-synopsis");
const duplicate = () =>
  screen.getByText(i18next.t("editor.beat.unplacedMenuItems.duplicate"));

function ready(root: HTMLElement, body = "old body") {
  return waitFor(() => {
    const editor = editorIn(root);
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

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => release());
  return { wait, release };
}

// 合成行のスナップショットを取ってから、指定の SELECT の応答を一度だけ止める。
function holdSelect(table = "tree_nodes") {
  const inner = window.grimodex!;
  const { wait, release } = gate();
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

async function pause(mode: Mode, when: string) {
  const view = render(null);
  if (when === "読み直し") {
    view.rerender(pane(mode));
    await ready(view.container);
  }
  const read = holdSelect();
  if (when === "読み直し") reload();
  else view.rerender(pane(mode));
  await read.held();
  return async () => {
    await read.release();
    await ready(view.container);
  };
}

function generationResponse() {
  let finish!: () => void;
  const response = new Promise<stream.InlineAiTextResult>((resolve) => {
    finish = () =>
      resolve({
        ok: true,
        text: JSON.stringify({ beats: [{ instructions: "generated" }] }),
      });
  });
  return { response, finish: () => act(async () => finish()) };
}

async function startGeneration() {
  const { response, finish } = generationResponse();
  const send = vi.spyOn(stream, "streamInlineAiText").mockReturnValue(response);
  const onDone = vi.fn();
  const pending = generateBeatsFromSynopsis(ID, { onDone });
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  return { finish, pending, onDone };
}

async function expectSaved() {
  expect.soft(dirty()).toBe(true);
  expect.soft(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
  // 本文には打鍵しない。未配置の購読で予約された分だけを流す。
  await flush();
  expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(current());
  expect(db.bodyWrites()).toHaveLength(1);
  expect(dirty()).toBe(false);
}

function placedEditor() {
  const editor = new Editor({
    extensions: [StarterKit, SceneBeatNode],
    content: {
      type: "doc",
      content: [{ type: "sceneBeat", attrs: { id: "placed" } }],
    },
  });
  onTestFinished(() => editor.destroy());
  return editor;
}

async function reloadFromBanner(root: HTMLElement) {
  db.outsideWrite({ content: doc("outside") });
  act(() => {
    useExternalWriteStore.getState().pushConflict({
      documentKey: key,
      sceneId: ID,
      domain: "editor",
      opType: "scene.update",
      entityId: ID,
    });
  });
  fireEvent.click(screen.getByTestId("external-edit-reload"));
  await ready(root, "outside");
  expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
}

it("中央で読めない列に追加して失敗し、帯から読み直しても閉じる時に確認する", async () => {
  db.row.unplacedBeatsDoc = "[";
  useTabStore.getState().openPinned(ID);
  onTestFinished(() => useTabStore.setState(useTabStore.getInitialState()));
  const view = render(pane("central"));
  await ready(view.container);
  act(() => store().addBeat(ID, saved));
  await expect(flush()).rejects.toThrow();
  expect(dirty()).toBe(true);
  await reloadFromBanner(view.container);
  expect(current()).toEqual([saved]);
  expect.soft(dirty()).toBe(true);
  const bar = render(<TabBar />);
  fireEvent.click(bar.getByTitle(i18next.t("common.close")));
  expect(screen.getByText(i18next.t("editor.tab.unsavedOne"))).toBeVisible();
  expect(useTabStore.getState().activeTabId).toBe(ID);
});

function ActivePane() {
  const id = useTabStore((state) => state.activeTabId);
  return pane("central", id === ID ? scene : other);
}

it.each(["別の場面", "別のタブ"])(
  "中央の読み直し後は追加を取り消すまで%sへの切替を戻す",
  async (target) => {
    db.row.unplacedBeatsDoc = "[";
    const tabs = useTabStore.getState();
    onTestFinished(() => useTabStore.setState(useTabStore.getInitialState()));
    if (target === "別のタブ") tabs.openPinned(other.id);
    tabs.openPinned(ID);
    const view = render(<ActivePane />);
    await ready(view.container);
    act(() => store().addBeat(ID, saved));
    await expect(flush()).rejects.toThrow();
    await reloadFromBanner(view.container);
    vi.spyOn(treeApi, "loadSceneFull").mockResolvedValue({
      ...db.row,
      content: doc("other body"),
      unplacedBeatsDoc: "[]",
    });
    const switchToOther = () =>
      act(async () => {
        if (target === "別のタブ") tabs.setActiveTab(other.id);
        else tabs.openPinned(other.id);
      });
    const notice = vi.spyOn(toast, "error");
    await switchToOther();
    expect(useTabStore.getState().activeTabId).toBe(ID);
    expect(notice).toHaveBeenCalled();
    expect(current()).toEqual([saved]);
    expect(dirty()).toBe(true);
    expect(db.bodyWrites()).toEqual([]);
    act(() => store().removeBeat(ID, saved.id));
    await flush();
    expect(dirty()).toBe(false);
    expect(db.row.unplacedBeatsDoc).toBe("[");
    await switchToOther();
    await ready(view.container, "other body");
  },
);

describe("中央の場面の保持", () => {
  function conflict(opType = "scene.update") {
    act(() =>
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: ID,
        domain: "editor",
        opType,
        entityId: ID,
      }),
    );
  }
  const apply = () => screen.getByText(i18next.t("externalWrite.merge.apply"));
  const mine = "old body手元";
  async function reviewing() {
    const tabs = useTabStore.getState();
    onTestFinished(() => useTabStore.setState(useTabStore.getInitialState()));
    tabs.openPinned(other.id);
    tabs.openPinned(ID);
    const view = render(<ActivePane />);
    await ready(view.container);
    const editor = editorIn(view.container);
    append(editor, "手元");
    act(() =>
      store().updateBeat(ID, saved.id, {
        content: [{ type: "text", text: "手元のビート" }],
      }),
    );
    db.outsideWrite({
      content: doc("外の本文"),
      unplacedBeatsDoc: JSON.stringify([
        { ...saved, content: [{ type: "text", text: "外のビート" }] },
      ]),
    });
    conflict();
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    expect(apply()).toBeVisible();
    return { view, editor };
  }
  function untouched() {
    expect(db.bodyWrites()).toEqual([]);
    expect(docText(db.row.content)).toBe("外の本文");
    expect(db.row.unplacedBeatsDoc).toContain("外のビート");
  }

  it.each([false, true])(
    "通常の競合と前の画面の保存に合わせて保存する帯を出す（Zen=%s）",
    async (zenMode) => {
      const previous = useCursorSettingsStore.getState().zenMode;
      onTestFinished(() =>
        useCursorSettingsStore.setState({ zenMode: previous }),
      );
      useCursorSettingsStore.setState({ zenMode });
      const view = render(pane("central"));
      await ready(view.container);
      conflict(RETIRED_SAVE_OP_TYPE);
      expect(screen.getByTestId("external-edit-conflict")).toHaveTextContent(
        i18next.t("externalWrite.mergeRetiredSaveBody"),
      );
      conflict();
      expect(screen.getByTestId("external-edit-conflict")).toHaveTextContent(
        i18next.t("externalWrite.mergeConflictBody"),
      );
    },
  );

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "欄で読めない未配置ビートは保存を押すたびに理由を知らせ、原文と欄を残す（Zen=%s、打鍵=%s）",
    async (zenMode, typed) => {
      const previous = useCursorSettingsStore.getState().zenMode;
      onTestFinished(() =>
        useCursorSettingsStore.setState({ zenMode: previous }),
      );
      useCursorSettingsStore.setState({ zenMode });
      const view = render(pane("central"));
      await ready(view.container);
      const field = editorIn(header().container);
      if (typed) append(field, "追記");
      const unreadable = [
        { ...saved, content: [{ type: "unknownInline", text: "原文" }] },
      ];
      const raw = JSON.stringify(unreadable);
      db.outsideWrite({ content: doc("外の本文"), unplacedBeatsDoc: raw });
      act(() => store().setBeats(ID, unreadable, "load"));
      conflict();
      const notice = vi.spyOn(toast, "error");
      for (let attempt = 1; attempt <= 2; attempt++) {
        await act(async () =>
          fireEvent.click(screen.getByTestId("external-edit-keep")),
        );
        await act(async () => fireEvent.click(apply()));
        expect(notice).toHaveBeenCalledTimes(attempt);
        expect(notice).toHaveBeenLastCalledWith(
          i18next.t("externalWrite.unplacedBeatSaveBlocked"),
        );
        expect(screen.getByTestId("external-edit-conflict")).toBeVisible();
        expect(field.getText()).toBe(typed ? "saved追記" : "saved");
        expect(current()).toEqual(unreadable);
        expect(db.bodyWrites()).toEqual([]);
        expect(db.row.unplacedBeatsDoc).toBe(raw);
      }
    },
  );

  it("確認待ちでタブを閉じて中央が外れても下書きから回収でき、保存側は変わらない", async () => {
    const { view } = await reviewing();
    view.unmount();
    await act(async () => {});
    expect(collectEditorRecoveryDrafts()).toContainEqual(
      expect.objectContaining({ plainText: mine }),
    );
    untouched();
  });

  it("確認待ちで別の場面のタブへ切り替えても手元の本文が残り、保存側は変わらない", async () => {
    const { view } = await reviewing();
    await act(async () => useTabStore.getState().setActiveTab(other.id));
    expect(useTabStore.getState().activeTabId).toBe(ID);
    await ready(view.container, mine);
    untouched();
  });

  it("確認待ちでアプリを終了すると flush が終了を止め、手元と保存側の本文が残る", async () => {
    const { editor } = await reviewing();
    const close = vi.fn(async () => {});
    const onFailure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: flushStrictQuiescence,
      close,
      onFailure,
    });
    try {
      await act(async () => {
        for (const phase of ["request", "continue"] as const) {
          controller.handleCloseRequest({
            request: { requestId: 1, phase },
            preventDefault: noop,
          });
        }
        await vi.waitFor(() => expect(onFailure).toHaveBeenCalled());
      });
      expect(onFailure.mock.calls[0][0].failures).toContainEqual(
        expect.objectContaining({ stage: "autosave" }),
      );
      expect(close).not.toHaveBeenCalled();
      expect(editor.getText()).toBe(mine);
      untouched();
    } finally {
      act(() => controller.cancel());
    }
  });

  it("確認待ちの flush は手元も保存側も書き換えない", async () => {
    const { editor } = await reviewing();
    await expect(flush()).rejects.toThrow();
    expect(editor.getText()).toBe(mine);
    expect(apply()).toBeVisible();
    untouched();
  });

  it("確認中の直接保存も拒み、やめた後も帯と手元の本文を残す", async () => {
    const { editor } = await reviewing();
    await expect(saveDocument(key)).rejects.toThrow();
    await act(async () =>
      fireEvent.click(
        screen.getByText(i18next.t("externalWrite.merge.cancel")),
      ),
    );
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();
    expect(editor.getText()).toBe(mine);
    untouched();
  });

  it("打鍵のない画面でも確認中に外れた本文は下書きに残す", async () => {
    const view = render(pane("central"));
    await ready(view.container);
    db.outsideWrite({ content: doc("外の本文") });
    conflict();
    fireEvent.click(screen.getByTestId("external-edit-keep"));
    await screen.findByText(i18next.t("externalWrite.merge.apply"));
    view.unmount();
    expect(collectEditorRecoveryDrafts()).toContainEqual(
      expect.objectContaining({ plainText: "old body" }),
    );
    expect(docText(db.row.content)).toBe("外の本文");
    expect(db.bodyWrites()).toEqual([]);
  });

  it("保存側だけで変わった未配置は確認なしで手元の本文と合わせる", async () => {
    const view = render(pane("central"));
    await ready(view.container);
    append(editorIn(view.container), "手元");
    const outside = {
      ...saved,
      content: [{ type: "text", text: "外のビート" }],
    };
    db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([outside]) });
    conflict();
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
    await flush();
    expect(docText(db.row.content)).toBe(mine);
    expect(current()).toEqual([outside]);
    expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([outside]);
  });

  it("保持の読取り中に次の版が届くと、確認も上書きもしない", async () => {
    const view = render(pane("central"));
    await ready(view.container);
    append(editorIn(view.container), "手元");
    db.outsideWrite({ content: doc("外の本文") });
    conflict();
    const read = holdSelect();
    fireEvent.click(screen.getByTestId("external-edit-keep"));
    await read.held();
    db.outsideWrite({ content: doc("後の書込み") });
    conflict();
    await read.release();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();
    expect(docText(db.row.content)).toBe("後の書込み");
    expect(editorIn(view.container).getText()).toBe(mine);
    expect(db.bodyWrites()).toEqual([]);
  });

  it("本文と未配置の選択を同じ版で保存し、元に戻すで保存前に戻らない", async () => {
    const { editor } = await reviewing();
    expect(editor.can().undo()).toBe(true);
    expect(
      screen.getByText(i18next.t("externalWrite.merge.undoNote")),
    ).toBeVisible();
    const choices = screen.getAllByText(
      i18next.t("externalWrite.merge.useSaved"),
      { selector: "label" },
    );
    expect(choices).toHaveLength(2);
    fireEvent.click(choices[0]);
    await act(async () => fireEvent.click(apply()));
    await flush();
    expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([1]);
    expect(docText(db.row.content)).toBe("外の本文");
    expect(editor.getText()).toBe("外の本文");
    expect(current()).toHaveLength(2);
    expect(current()[0].id).not.toBe(current()[1].id);
    expect(db.row.unplacedBeatsDoc).toContain("手元のビート");
    expect(db.row.unplacedBeatsDoc).toContain("外のビート");
    expect(getUnplacedBeatBasis(ID)).toEqual({
      version: 2,
      doc: db.row.unplacedBeatsDoc,
    });
    expect(editor.commands.undo()).toBe(false);
    expect(editor.getText()).toBe("外の本文");
  });

  it("確認中の次の通知で保持を中止し、帯と手元の本文を残す", async () => {
    const { editor } = await reviewing();
    db.outsideWrite({ content: doc("次の外の本文") });
    conflict();
    await act(async () => fireEvent.click(apply()));
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();
    expect(editor.getText()).toBe(mine);
    expect(db.bodyWrites()).toEqual([]);
    expect(docText(db.row.content)).toBe("次の外の本文");
  });

  it("別画面が保存した版の引き継ぎで確認した版を進めない", async () => {
    await reviewing();
    await act(async () => fireEvent.click(apply()));
    db.outsideWrite({ title: "次の題" });
    act(() =>
      announcePersistedBinding(
        key,
        createEditorInstanceId("peer"),
        { ...key, nodeType: "scene", loadedVersion: db.row.version },
        undefined,
        undefined,
        1,
      ),
    );
    await expect(flush()).rejects.toThrow();
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();
    expect(docText(db.row.content)).toBe("外の本文");
    expect(db.row.unplacedBeatsDoc).not.toContain("手元のビート");
  });

  it("保存時に版だけ進んでも再試行せず、元の帯を出す", async () => {
    await reviewing();
    await act(async () => fireEvent.click(apply()));
    db.outsideWrite({});
    await expect(flush()).rejects.toThrow();
    expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([1]);
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();
    expect(docText(db.row.content)).toBe("外の本文");
    expect(db.row.unplacedBeatsDoc).not.toContain("手元のビート");
  });
});

describe.each(modes)("%s: 読めない未配置列", (mode) => {
  const raw = JSON.stringify([saved]).slice(0, -1);

  beforeEach(() => {
    db.row.unplacedBeatsDoc = raw;
  });

  it("帯からの読み直し後は終了時の保存と未保存の通知に追加分が残る", async () => {
    const report = vi.fn();
    onTestFinished(subscribeAutoSaveUnsavedState(report));
    const view = render(pane(mode));
    await ready(view.container);
    act(() => store().addBeat(ID, saved));
    await expect(flush()).rejects.toThrow();
    await reloadFromBanner(view.container);
    expect.soft(report).toHaveBeenLastCalledWith(true);
    const close = vi.fn(async () => {});
    const onFailure = vi.fn();
    const controller = createCloseQuiescenceController({
      hasImmediateVeto: () => false,
      flush: flushStrictQuiescence,
      close,
      onFailure,
    });
    try {
      await act(async () => {
        for (const phase of ["request", "continue"] as const) {
          controller.handleCloseRequest({
            request: { requestId: 1, phase },
            preventDefault: noop,
          });
        }
        await vi.waitFor(() => expect(onFailure).toHaveBeenCalled());
      });
      expect(close).not.toHaveBeenCalled();
      expect(onFailure.mock.calls[0][0].failures).toContainEqual(
        expect.objectContaining({ stage: "autosave" }),
      );
    } finally {
      act(() => controller.cancel());
    }
    expect(dirty()).toBe(true);
    expect(current()).toEqual([saved]);
    expect(db.bodyWrites()).toEqual([]);
    act(() => store().removeBeat(ID, saved.id));
    await flush();
    expect(report).toHaveBeenLastCalledWith(false);
    expect(db.row.unplacedBeatsDoc).toBe(raw);
    await reloadFromBanner(view.container);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
    expect(dirty()).toBe(false);
  });

  it("中央と分割し、相手の本文を受けた側で交互に保存する", async () => {
    const left = render(pane("central"));
    await ready(left.container);
    const right = render(pane(mode, scene, 1));
    await ready(right.container);
    for (const [writer, reader, text] of [
      [left, right, "a"],
      [right, left, "b"],
      [left, right, "c"],
    ] as const) {
      const expected = docText(db.row.content) + text;
      append(editorIn(writer.container), text);
      await flush();
      expect(docText(db.row.content)).toBe(expected);
      expect(db.row.unplacedBeatsDoc).toBe(raw);
      await ready(reader.container, expected);
    }
    expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([0, 1, 2]);
  });

  it("競合の帯で編集中の内容を保持し、相手の版に対して保存する", async () => {
    const view = render(pane(mode));
    await ready(view.container);
    append(editorIn(view.container), "x");
    db.outsideWrite({ content: doc("outside") });
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: ID,
        domain: "editor",
        opType: "scene.update",
        entityId: ID,
      });
    });
    fireEvent.click(screen.getByTestId("external-edit-keep"));
    if (mode === "central") {
      fireEvent.click(
        await screen.findByText(i18next.t("externalWrite.merge.useMine")),
      );
      fireEvent.click(screen.getByText(i18next.t("externalWrite.merge.apply")));
    }
    await waitFor(() =>
      expect(screen.queryByTestId("external-edit-keep")).toBeNull(),
    );
    await flush();
    expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([1]);
    expect(docText(db.row.content)).toBe("old bodyx");
    expect(db.row.unplacedBeatsDoc).toBe(raw);
  });

  it("同じ原文で届いた本文を受けて、続けてその版で保存する", async () => {
    const view = render(pane(mode));
    await ready(view.container);
    const contentJson = doc("peer");
    db.outsideWrite({ content: contentJson });
    act(() =>
      handOffSceneVersion(ID, {
        from: 0,
        to: 1,
        contentJson,
        unplacedBeatsDoc: raw,
      }),
    );
    expect(editorIn(view.container).state.doc.textContent).toBe("peer");
    append(editorIn(view.container), "x");
    await flush();
    expect(docText(db.row.content)).toBe("peerx");
    expect(db.row.unplacedBeatsDoc).toBe(raw);
  });

  it("外で原文が変わったら日付の版を引き継がず、新しい列を残す", async () => {
    const view = render(pane(mode));
    await ready(view.container);
    // 同じ版のまま、置き場の表示とは一致する別の列になった。
    db.row.unplacedBeatsDoc = "[]";
    await act(() =>
      useTreeStore
        .getState()
        .updateChronicleDate(ID, { chronicleStartTime: 1 }),
    );
    append(editorIn(view.container), "x");
    await expect(flush()).rejects.toThrow("scene content conflict");
    expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([0]);
    expect(db.row.unplacedBeatsDoc).toBe("[]");
    expect(docText(db.row.content)).toBe("old body");
  });

  function externalScene() {
    const sourceUri = "external-root://root/s.md";
    const node = { ...scene, sourceUri };
    useTreeStore.setState({ nodes: [node] });
    db = installSceneStorage(node, raw);
    rememberDiskContent(ID, sourceUri, "old body");
    onTestFinished(() => {
      _resetWriteBackTimers();
      forgetDiskContents();
    });
    let disk = "old body";
    vi.spyOn(mountApi, "readExternalFile").mockImplementation(async () => disk);
    const write = vi
      .spyOn(mountApi, "writeExternalFile")
      .mockImplementation(async (_root, _path, text) => {
        disk = text;
        return "2026-05-24T12:00:00.000Z";
      });
    // 書き戻し後の時刻同期だけ代役にし、日付・物語内順は本物の引き継ぎを通す。
    const update = treeApi.updateNode;
    const sync = vi
      .spyOn(treeApi, "updateNode")
      .mockImplementation((id, patch, options) =>
        patch.sourceMtime === undefined
          ? update(id, patch, options)
          : Promise.resolve(undefined),
      );
    return { node, write, sync };
  }

  it.each(["変更なし", "日付", "物語内順"])(
    "外部フォルダの場面は本文を保存し、ファイルにも書き戻す（%s）",
    async (change) => {
      const { node, write, sync } = externalScene();
      const view = render(pane(mode, node));
      await ready(view.container);
      if (change === "日付") {
        await act(() =>
          useTreeStore
            .getState()
            .updateChronicleDate(ID, { chronicleStartTime: 1 }),
        );
      } else if (change === "物語内順") {
        await act(() =>
          useTreeStore.getState().updateStoryTime(ID, "a1", "label"),
        );
      }
      append(editorIn(view.container), "x");
      await flush();
      await flushAllWriteBacksStrict();
      expect(write.mock.calls.map((call) => call.slice(0, 3))).toContainEqual([
        "root",
        "s.md",
        expect.stringContaining("old bodyx"),
      ]);
      expect(sync).toHaveBeenCalledWith(ID, {
        sourceMtime: expect.any(String),
      });
      expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([
        change === "変更なし" ? 0 : 1,
      ]);
      expect(db.bodyWrites()[0]?.unplacedBeatsDoc).toBe(raw);
      expect(docText(db.row.content)).toBe("old bodyx");
      expect(db.row.unplacedBeatsDoc).toBe(raw);
    },
  );

  it.each(["database", "file"])(
    "分割で中央の本文を受け、日付を変えてから保存する（%s）",
    async (storage) => {
      const external = storage === "file" ? externalScene() : null;
      const node = external?.node ?? scene;
      const left = render(pane("central", node));
      await ready(left.container);
      const right = render(pane(mode, node, 1));
      await ready(right.container);
      append(editorIn(left.container), "a");
      await flush();
      await ready(right.container, "old bodya");
      await act(() =>
        useTreeStore
          .getState()
          .updateChronicleDate(ID, { chronicleStartTime: 1 }),
      );
      append(editorIn(right.container), "b");
      await flush();
      expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([0, 2]);
      expect(docText(db.row.content)).toBe("old bodyab");
      expect(db.row.unplacedBeatsDoc).toBe(raw);
      if (external) {
        await flushAllWriteBacksStrict();
        expect(
          external.write.mock.calls.map((call) => call.slice(0, 3)),
        ).toContainEqual([
          "root",
          "s.md",
          expect.stringContaining("old bodyab"),
        ]);
      }
    },
  );

  it("メモは本文だけを保存する", async () => {
    const node = { ...scene, nodeType: "note" as const };
    useTreeStore.setState({ nodes: [node] });
    db = installSceneStorage(node, raw);
    const view = render(pane(mode, node));
    await ready(view.container);
    append(editorIn(view.container), "x");
    await flush();
    expect(docText(db.row.content)).toBe("old bodyx");
    expect(db.row.unplacedBeatsDoc).toBe(raw);
  });

  it("別の中央画面で配置済みプレビューを埋めた後の版で保存する", async () => {
    const body = JSON.parse(doc("old body"));
    body.content.unshift({
      type: "sceneBeat",
      attrs: { id: "placed" },
      content: [{ type: "text", text: "beat" }],
    });
    db.row.content = JSON.stringify(body);
    useTreeStore.setState({
      nodePreviews: { [ID]: { placed: '["beat"]', unplaced: null } },
    });
    const view = render(pane(mode));
    await ready(view.container, "beatold body");
    act(() => useTreeStore.setState({ nodePreviews: {} }));
    const peer = render(pane("central", scene, 1));
    await ready(peer.container, "beatold body");
    expect(db.writeCommands()).toEqual(["tree_node_patch"]);
    append(editorIn(view.container), "x");
    await flush();
    expect(db.bodyWrites().map((p) => p.baseVersion)).toEqual([1]);
    expect(docText(db.row.content)).toBe("beatold bodyx");
    expect(db.row.unplacedBeatsDoc).toBe(raw);
  });

  it("分割・再表示後も、追加を取り消すまで未保存のまま残す", async () => {
    header();
    const view = render(pane(mode));
    await ready(view.container);
    act(() => store().addBeat(ID, saved));
    await expect(flush()).rejects.toThrow();
    expect(dirty()).toBe(true);
    if (mode === "central") {
      const peer = render(pane("central", scene, 1));
      await ready(peer.container);
    } else {
      view.rerender(
        <LinearSceneBlock
          sceneId={ID}
          isMounted={false}
          isActive={false}
          placeholderHeight={100}
          onHeightChange={noop}
          onFocus={noop}
        />,
      );
      view.rerender(pane(mode));
      await waitFor(() => {
        // 通しは下書きの帯を出す（タブ・中央と同じ）。「戻す」が出る時は戻し、読めない列の下書きは「保存済み」を選ぶ。
        if (mode === "linear") {
          const band =
            screen.queryByText(i18next.t("sceneLoad.restoreDraft")) ??
            screen.queryByText(i18next.t("sceneLoad.openSavedBody"));
          if (band) fireEvent.click(band);
        }
        expect(editorIn(view.container).isEditable).toBe(true);
      });
      await ready(view.container);
    }
    expect(dirty()).toBe(true);
    await expect(flush()).rejects.toThrow();
    expect(dirty()).toBe(true);
    expect(current()).toEqual([saved]);
    expect(screen.getByTestId("beat-item-menu-saved")).toBeInTheDocument();
    expect(db.bodyWrites()).toEqual([]);
    act(() => store().removeBeat(ID, saved.id));
    append(editorIn(view.container), "x");
    if (mode === "linear") {
      // 通しは、再表示の時に残っていた下書きを帯で受け、「保存済みを開く」で下書きを止めて残す。
      // その後の書き直しは一時停止で拒まれる（保存済みを開いた時と同じ）。本文の字は書かれ、列は下書きが持つ。
      // 中央はこの試験の再表示（別の画面）で下書きを持たないため、書き直しは成功する。
      await expect(flush()).rejects.toThrow("AutoSave is paused");
    } else {
      await flush();
    }
    expect(docText(db.row.content)).toBe("old bodyx");
    expect(db.row.unplacedBeatsDoc).toBe(raw);
    expect(dirty()).toBe(false);
  });
});

it("閉じたリニアの本文にも変更があれば、追加の取消後に保存する", async () => {
  db.row.unplacedBeatsDoc = "[";
  const view = render(pane("linear"));
  await ready(view.container);
  append(editorIn(view.container), "x");
  act(() => store().addBeat(ID, saved));
  await expect(flush()).rejects.toThrow();
  view.unmount();
  await expect(flush()).rejects.toThrow();
  expect(db.bodyWrites()).toEqual([]);
  act(() => store().removeBeat(ID, saved.id));
  await flush();
  expect(docText(db.row.content)).toBe("old bodyx");
  expect(db.row.unplacedBeatsDoc).toBe("[");
  expect(collectEditorRecoveryDrafts()).toEqual([]);
});

it("リニアの表示範囲外でも未保存の場面を残し、戻って取り消せる", async () => {
  db.row.unplacedBeatsDoc = "[";
  const view = render(pane("linear"));
  await ready(view.container);
  act(() => store().addBeat(ID, saved));
  await expect(flush()).rejects.toThrow();
  const ids = [ID, ...Array.from({ length: 20 }, (_, i) => `s${i}`)];
  for (const index of [20, 0]) {
    const pinned = buildLinearPinnedIndexes(
      ids,
      ids[index],
      useEditorSessionStore.getState().dirtyDocumentIds,
      new Set(),
    );
    const rows = extractLinearVirtualIndexes(
      { startIndex: index, endIndex: index, overscan: 3, count: ids.length },
      pinned,
    );
    expect(rows).toContain(0);
    view.rerender(
      <LinearSceneBlock
        sceneId={ID}
        scene={scene}
        isMounted={rows.includes(0)}
        isActive={index === 0}
        placeholderHeight={100}
        onHeightChange={noop}
        onFocus={noop}
      />,
    );
  }
  await expect(flush()).rejects.toThrow();
  expect(dirty()).toBe(true);
  expect(current()).toEqual([saved]);
  act(() => store().removeBeat(ID, saved.id));
  append(editorIn(view.container), "x");
  await flush();
  expect(docText(db.row.content)).toBe("old bodyx");
  expect(db.row.unplacedBeatsDoc).toBe("[");
  expect(dirty()).toBe(false);
});

it("単独サロゲートを含むビートを保存し、全消去して開き直す", async () => {
  db.row.unplacedBeatsDoc = "[]";
  const view = render(pane("central"));
  await ready(view.container);
  const beat = { ...saved, content: [{ type: "text", text: "\ud842" }] };
  act(() => store().addBeat(ID, beat));
  await flush();
  expect(db.row.unplacedBeatsDoc).toBe(JSON.stringify([beat]));
  act(() => store().removeBeat(ID, beat.id));
  await flush();
  expect(db.row.unplacedBeatsDoc).toBe("[]");
  view.unmount();
  store().clearScene(ID);
  const reopened = render(pane("linear"));
  await ready(reopened.container);
  expect(store().sceneBeats[ID]).toEqual([]);
});

describe.each(modes)("%s", (mode) => {
  describe.each(["初回", "読み直し"])("%s", (when) => {
    it("追加・生成・ドロップ・複製だけを無言で止め、解除後の追加を保存する", async () => {
      const info = vi.spyOn(toast, "info");
      const error = vi.spyOn(toast, "error");
      const send = vi.spyOn(stream, "streamInlineAiText").mockResolvedValue({
        ok: true,
        text: '{"beats":[]}',
      });
      store().setBeats(ID, [saved], "load");
      header(placedEditor());
      const text = screen.getByTestId("beats-header").textContent;
      const finish = await pause(mode, when);
      expect(add()).toBeDisabled();
      expect(generate()).toBeDisabled();
      expect(screen.getByTestId("drop-disabled")).toHaveTextContent("true");
      fireEvent.click(add());
      fireEvent.click(generate());
      expect(screen.getByTestId("beats-header").textContent).toBe(text);
      fireEvent.click(screen.getByTestId("beat-item-menu-saved"));
      expect(duplicate()).toBeDisabled();
      fireEvent.click(duplicate());
      expect(current()).toEqual([saved]);
      expect(send).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(screen.getByTestId("beat-menu-place-at-end-saved")).toBeEnabled();
      await finish();
      expect(add()).toBeEnabled();
      expect(generate()).toBeEnabled();
      expect(screen.getByTestId("drop-disabled")).toHaveTextContent("false");
      expect(duplicate()).toBeEnabled();
      fireEvent.click(duplicate());
      fireEvent.click(add());
      expect(current()).toHaveLength(3);
      expect(current()[1].content).toEqual(saved.content);
      expect(current()[2].content).toEqual([]);
      await expectSaved();
    });

    it("本文から戻せず、node と未配置の列を変えない", async () => {
      const finish = await pause(mode, when);
      const editor = placedEditor();
      const before = editor.getJSON();
      const beats = current();
      act(() => {
        expect(unplaceBeat(editor, "placed", ID)).toBe(false);
      });
      expect(editor.getJSON()).toEqual(before);
      expect(current()).toEqual(beats);
      await finish();
      act(() => {
        expect(unplaceBeat(editor, "placed", ID)).toBe(true);
      });
      expect(current().map((beat) => beat.id)).toEqual(["saved", "placed"]);
      await expectSaved();
    });

    it("完了した生成は読込み中に足し、読込み後も一度だけ残し DB に保存する", async () => {
      const generation = await startGeneration();
      const finish = await pause(mode, when);
      const before = current();
      await generation.finish();
      expect.soft(current()).toMatchObject([...before, generated]);
      const added = current().at(-1);
      expect.soft(generation.onDone).not.toHaveBeenCalled();
      await finish();
      await generation.pending;
      expect(generation.onDone).toHaveBeenCalledOnce();
      expect(current()).toMatchObject([saved, generated]);
      expect(current()[1]).toEqual(added);
      await expectSaved();
    });

    it("項目の編集・削除は止めない", async () => {
      store().setBeats(ID, [saved], "load");
      header();
      const finish = await pause(mode, when);
      const field = editorIn(screen.getByTestId("beats-unplaced-list"));
      expect(field.isEditable).toBe(true);
      act(() => {
        field.commands.insertContent("edit");
      });
      expect(current()[0].content[0].text).toContain("edit");
      fireEvent.click(screen.getByTestId("beat-item-menu-saved"));
      fireEvent.click(screen.getByTestId("beat-menu-delete-saved"));
      expect(current()).toEqual([]);
      await finish();
    });

    it("Grid の追加は読込み中に DB に入り、古い応答を返した後も残る", async () => {
      const finish = await pause(mode, when);
      await act(async () => addUnplacedBeatFromGrid(ID, "grid"));
      const expected = JSON.parse(db.row.unplacedBeatsDoc);
      expect(expected).toMatchObject([saved, { content: [{ text: "grid" }] }]);
      expect(db.writeCommands()).toEqual(["tree_node_patch"]);
      await finish();
      await flush();
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(expected);
      reload();
      await waitFor(() => expect(current()).toEqual(expected));
    });
  });

  it("読めない列は前の置き場で上書きせず、本文を続けて保存できる", async () => {
    const damaged = JSON.stringify([{ ...saved, id: "other" }]).slice(0, -1);
    const view = render(pane(mode));
    await ready(view.container);
    const notice = vi.spyOn(toast, "error");
    db.outsideWrite({ unplacedBeatsDoc: damaged });
    reload();
    await waitFor(() => expect(getUnplacedBeatBasis(ID)).toBeUndefined());
    await ready(view.container);
    expect(current()).toEqual([saved]);
    expect(notice).toHaveBeenCalled();
    for (const text of ["a", "b"]) {
      append(editorIn(view.container), text);
      await flush();
      expect(db.row.unplacedBeatsDoc).toBe(damaged);
      expect(getUnplacedBeatBasis(ID)).toBeUndefined();
    }
    expect(docText(db.row.content)).toBe("old bodyab");
    expect(db.bodyWrites()).toHaveLength(2);
  });

  it("正常な列が外で壊れた後に読み直しても未保存の追加を保存済みにしない", async () => {
    const view = render(pane(mode));
    await ready(view.container);
    const extra = { ...saved, id: "extra" };
    act(() => store().addBeat(ID, extra));
    db.row.unplacedBeatsDoc = "[";
    await reloadFromBanner(view.container);
    expect(current()).toEqual([saved, extra]);
    expect.soft(dirty()).toBe(true);
    append(editorIn(view.container), "x");
    await expect(flush()).rejects.toThrow();
    expect(dirty()).toBe(true);
    expect(current()).toEqual([saved, extra]);
    expect(db.bodyWrites()).toEqual([]);
    expect(db.row.unplacedBeatsDoc).toBe("[");
    act(() => store().removeBeat(ID, extra.id));
    await flush();
    expect(docText(db.row.content)).toBe("outsidex");
    expect(db.row.unplacedBeatsDoc).toBe("[");
  });

  it("読めない列を開いた後のビート編集は保存済みにしない", async () => {
    db.outsideWrite({ unplacedBeatsDoc: "[" });
    const view = render(pane(mode));
    await ready(view.container);
    act(() => store().addBeat(ID, saved));
    await expect(flush()).rejects.toThrow();
    expect(db.bodyWrites()).toHaveLength(0);
    expect(db.row.unplacedBeatsDoc).toBe("[");
    expect(dirty()).toBe(true);
    expect(current()).toEqual([saved]);
  });

  it("読めなかった列の置き場を手放した後は既定値で保存しない", async () => {
    db.outsideWrite({ unplacedBeatsDoc: "[" });
    const view = render(pane(mode));
    await ready(view.container);
    append(editorIn(view.container), "x");
    act(() => store().clearScene(ID));
    await expect(flush()).rejects.toThrow();
    expect(db.bodyWrites()).toHaveLength(0);
    expect(db.row.unplacedBeatsDoc).toBe("[");
    expect(dirty()).toBe(true);
  });

  it("他の窓で直した列に古い本文保存を再試行しない", async () => {
    db.outsideWrite({ unplacedBeatsDoc: "[" });
    const view = render(pane(mode));
    await ready(view.container);
    append(editorIn(view.container), "x");
    const repaired = JSON.stringify([saved]);
    db.outsideWrite({ unplacedBeatsDoc: repaired });
    await expect(flush()).rejects.toThrow("scene content conflict");
    expect(db.bodyWrites()).toHaveLength(1);
    expect(db.bodyWrites()[0]?.unplacedBeatsDoc).toBe("[");
    expect(db.row.unplacedBeatsDoc).toBe(repaired);
    expect(docText(db.row.content)).toBe("old body");
  });

  it("読めない行を知らせ、前後の正常な行を表示する", async () => {
    const notice = vi.spyOn(toast, "error");
    const next = { ...saved, id: "next" };
    db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([saved, null, next]) });
    const view = render(pane(mode));
    await ready(view.container);
    expect(current()).toEqual([saved, next]);
    expect(notice).toHaveBeenCalled();
  });

  it("欄への変換に失敗する行は飛ばし、本文の保存では原文を残す", async () => {
    const broken = { id: "bad", content: [{ type: "paragraph", content: 1 }] };
    const raw = JSON.stringify([broken, saved]);
    db.outsideWrite({ unplacedBeatsDoc: raw });
    const view = render(pane(mode));
    await ready(view.container);
    expect(current()).toEqual([saved]);
    append(editorIn(view.container), "x");
    await flush();
    expect(db.row.unplacedBeatsDoc).toBe(raw);
    expect(docText(db.row.content)).toBe("old bodyx");
  });

  it("部分表示で追加分を残した後、取消後の次の読込みで外の新しい行を出す", async () => {
    const broken = { id: "bad", content: [{ type: "paragraph", content: 1 }] };
    const extra = { ...saved, id: "extra" };
    const next = { ...saved, id: "next" };
    db.row.unplacedBeatsDoc = JSON.stringify([broken, saved]);
    const view = render(pane(mode));
    await ready(view.container);
    act(() => store().addBeat(ID, extra));
    const raw = JSON.stringify([broken, saved, next]);
    db.row.unplacedBeatsDoc = raw;
    await reloadFromBanner(view.container);
    expect(current()).toEqual([saved, extra]);
    act(() => store().removeBeat(ID, extra.id));
    await flush();
    expect(db.row.unplacedBeatsDoc).toBe(raw);
    db.outsideWrite({ content: doc("next") });
    reload();
    await ready(view.container, "next");
    expect(current()).toEqual([saved, next]);
    expect(dirty()).toBe(false);
    append(editorIn(view.container), "x");
    await flush();
    expect(db.row.unplacedBeatsDoc).toBe(raw);
  });

  it("正常な列の最後のビートを消したら空配列を保存する", async () => {
    const view = render(pane(mode));
    await ready(view.container);
    act(() => store().removeBeat(ID, saved.id));
    await flush();
    expect(db.bodyWrites()).toHaveLength(1);
    expect(db.row.unplacedBeatsDoc).toBe("[]");
  });

  it("読めない列を読み直しても、置き場の前の中身を変えない", async () => {
    header();
    const view = render(pane(mode));
    await ready(view.container);
    await waitFor(() => expect(add()).toBeEnabled());
    expect(current()).toEqual([saved]);
    db.outsideWrite({ unplacedBeatsDoc: "[" });
    const read = holdSelect();
    reload();
    await read.held();
    expect(add()).toBeDisabled();
    await read.release();
    await waitFor(() => expect(add()).toBeEnabled());
    expect(current()).toEqual([saved]);
  });

  it("読めない列を初めて開いても、置き場に空の列を入れない", async () => {
    db.outsideWrite({ unplacedBeatsDoc: "[" });
    header();
    const read = holdSelect();
    render(pane(mode));
    await read.held();
    expect(add()).toBeDisabled();
    await read.release();
    await waitFor(() => expect(add()).toBeEnabled());
    expect(Object.hasOwn(store().sceneBeats, ID)).toBe(false);
  });

  it.each(["A", "C"])(
    "%s: 読み直し中の生成に続く Grid 追加で両方が DB に一度ずつ残る",
    async (order) => {
      const generation = await startGeneration();
      const finish = await pause(mode, "読み直し");
      await generation.finish();
      const added = current()[1];
      expect(generation.onDone).not.toHaveBeenCalled();

      // Grid が置き場から保存する列を作ったところで止める。書込み自体は実物を通す。
      const { wait, release } = gate();
      const save = treeApi.saveSceneBeatsOnly;
      const write = vi
        .spyOn(treeApi, "saveSceneBeatsOnly")
        .mockImplementationOnce(async (...args) => {
          await wait;
          return save(...args);
        });
      const grid = addUnplacedBeatFromGrid(ID, "grid");
      await waitFor(() => expect(write).toHaveBeenCalledOnce());
      if (order === "C") await finish();
      release();
      await act(() => grid);
      if (order === "A") await finish();
      await generation.pending;
      expect(generation.onDone).toHaveBeenCalledOnce();

      // 古い読込み結果で Grid の版は引き継げない。通し表示は Grid 保存中は予約しない。
      if (order === "A" || mode === "central")
        await expect(flush()).rejects.toThrow("scene content conflict");
      else await flush();
      const persisted = JSON.parse(db.row.unplacedBeatsDoc);
      expect(persisted).toMatchObject([
        saved,
        generated,
        { content: [{ text: "grid" }] },
      ]);
      expect(persisted[1]).toEqual(added);
      // 読み直しで置き場は DB と揃う（Grid の分も入る）。遅れた読込みが列を戻すことはない。
      expect(current()).toEqual(persisted);
      expect(current()[1]).toEqual(added);
    },
  );

  it("列の反映後は生成をすぐ足し、帰属の読込み後に一度だけ保存する", async () => {
    const generation = await startGeneration();
    header();
    const read = holdSelect("authorship_spans");
    const view = render(pane(mode));
    await read.held();
    await generation.finish();
    expect(current()).toMatchObject([saved, generated]);
    const added = current()[1];
    expect(generation.onDone).not.toHaveBeenCalled();
    expect(add()).toBeDisabled();
    await read.release();
    await ready(view.container);
    await generation.pending;
    expect(generation.onDone).toHaveBeenCalledOnce();
    expect(add()).toBeEnabled();
    expect(current()).toEqual([saved, added]);
    await expectSaved();
  });

  it("保存購読を張る直前の同期的な戻しも拒む", async () => {
    const editor = placedEditor();
    const finish = await pause(mode, "初回");
    const { subscribe } = store();
    const attempts: boolean[] = [];
    onTestFinished(() => useUnplacedBeatsStore.setState({ subscribe }));
    useUnplacedBeatsStore.setState({
      subscribe(id, notify) {
        if (id === ID) attempts.push(unplaceBeat(editor, "placed", id));
        return subscribe(id, notify);
      },
    });
    await finish();
    expect(attempts).toEqual([false]);
  });

  it("読込み失敗後に解除する", async () => {
    const error = vi.spyOn(toast, "error");
    db.row.content = "{";
    header();
    const read = holdSelect();
    render(pane(mode));
    await read.held();
    expect(add()).toBeDisabled();
    await read.release();
    await waitFor(() => expect(error).toHaveBeenCalledOnce());
    expect(add()).toBeEnabled();
  });

  it.each(["閉じる", "場面変更", "作品変更"])(
    "%s で応答を待たず解除し、遅れた応答を当てない",
    async (action) => {
      header();
      const read = holdSelect();
      const view = render(pane(mode));
      await read.held();
      expect(add()).toBeDisabled();
      if (action === "閉じる") view.unmount();
      else if (action === "場面変更") {
        // 切替先の場面は、editor を作り直す分も含めて何度読まれても同じ内容を返す。
        vi.spyOn(treeApi, "loadSceneFull").mockResolvedValue({
          ...db.row,
          content: doc("other body"),
        });
        view.rerender(pane(mode, other));
        await ready(view.container, "other body");
      } else {
        db.row.unplacedBeatsDoc = "[]";
        act(() => {
          useProjectStore.setState({ currentProjectId: "new" });
          useTreeStore.setState({ projectId: "new" });
        });
      }
      await waitFor(() => expect(add()).toBeEnabled());
      await read.release();
      expect(current()).toEqual([]);
    },
  );

  it("別の場面への追加は止めない", async () => {
    const finish = await pause(mode, "初回");
    render(
      <BeatsHeader sceneId={other.id} editor={null} setMentionPopup={noop} />,
    );
    fireEvent.click(add());
    expect(store().getBeats(other.id)).toHaveLength(1);
    await finish();
  });

  it("読込みを待つ間に作品が替わったら、生成を終えて新しい作品には足さない", async () => {
    const generation = await startGeneration();
    const read = holdSelect();
    const view = render(pane(mode));
    await read.held();
    await generation.finish();
    expect(generation.onDone).not.toHaveBeenCalled();
    act(() => {
      view.unmount();
      useTreeStore.setState({ projectId: "new" });
      store().resetForProject();
    });
    await generation.pending;
    expect(generation.onDone).toHaveBeenCalledOnce();
    await read.release();
    expect(current()).toEqual([]);
    expect(db.writeCommands()).toEqual([]);
  });

  it("別の表示が読んでいる間は先の表示を閉じても解けない", async () => {
    header();
    const first = holdSelect();
    const view = render(pane(mode));
    await first.held();
    const second = holdSelect();
    const peer = render(pane(mode === "central" ? "linear" : "central"));
    await second.held();
    view.unmount();
    await first.release();
    expect(add()).toBeDisabled();
    await second.release();
    await ready(peer.container);
    expect(add()).toBeEnabled();
  });
});

async function openDraftChoice() {
  const instance = createEditorInstanceId();
  retainEditorRecoveryDraft(
    key,
    instance,
    { plainText: "draft", prosemirror: JSON.parse(doc("draft")) },
    {
      scope: draftScope(projectId),
      version: 0,
      beats: { readDoc: beatDocOfList([saved]), list: [saved] },
    },
  );
  header();
  const view = render(pane("central"));
  const restore = await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
  return { instance, view, restore };
}

it.each([
  ["sceneLoad.restoreDraft", "draft"],
  ["sceneLoad.openSavedBody", "old body"],
] as const)(
  "central 下書きの選択中に生成を足し、%s 後も一度だけ DB に保存する",
  async (choice, body) => {
    const generation = await startGeneration();
    const { view } = await openDraftChoice();
    expect(add()).toBeDisabled();
    await generation.finish();
    expect(current()).toMatchObject([saved, generated]);
    const added = current()[1];
    expect(add()).toBeDisabled();
    expect(generation.onDone).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(i18next.t(choice)));
    await ready(view.container, body);
    await generation.pending;
    expect(generation.onDone).toHaveBeenCalledOnce();
    expect(add()).toBeEnabled();
    expect(current()).toEqual([saved, added]);
    await expectSaved();
    expect(docText(db.row.content)).toBe(body);
  },
);

it("終了時に出典の読みを取り消したら失敗を記録せず、本文を保存可能にしない", async () => {
  const error = vi.spyOn(debugLog, "error");
  const read = holdSelect("authorship_spans");
  const view = render(pane("central"));
  await read.held();
  expect(isUnplacedBeatLoading(ID)).toBe(true);
  onTestFinished(_resetQuiescenceLeasesForTests);
  const reads = vi.spyOn(treeApi, "loadSceneFull");
  act(() => {
    const lease = acquireQuiescenceLease("window-close");
    lease.sealReadsForAuthorityCommit();
    lease.release({ disposition: "renderer-teardown" });
  });
  await waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));
  await read.release();

  expect.soft(error).not.toHaveBeenCalled();
  const editor = editorIn(view.container);
  expect.soft(editor.isEditable).toBe(false);
  append(editor, "x");
  await flush();
  expect(db.bodyWrites()).toEqual([]);
  expect(reads).not.toHaveBeenCalled();
});

async function cancelAuthorshipRead(reason: QuiescenceLeaseReason) {
  onTestFinished(_resetQuiescenceLeasesForTests);
  const applied = vi.spyOn(sidecars, "applySceneSidecars");
  const read = holdSelect("authorship_spans");
  const view = render(pane("central"));
  await read.held();
  const reads = vi.spyOn(treeApi, "loadSceneFull");
  const lease = await act(async () => acquireQuiescenceLease(reason));
  act(() => lease.sealReadsForAuthorityCommit());
  await waitFor(() => expect(applied).toHaveReturnedWith("cancelled"));
  await read.release();
  return { view, reads, lease };
}

it.each([
  "window-close",
  "data-delete",
  "audit-export",
  "project-load",
] as const)(
  "%s で出典の読みを取り消しても、窓が残れば解除後に一度だけ読み直す",
  async (reason) => {
    const error = vi.spyOn(debugLog, "error");
    const { view, reads, lease } = await cancelAuthorshipRead(reason);
    expect(reads).not.toHaveBeenCalled();
    expect(editorIn(view.container).isEditable).toBe(false);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
    expect(db.writeCommands()).toEqual([]);

    db.outsideWrite({ content: doc("new body") });
    const retry = holdSelect("authorship_spans");
    act(() => lease.release());
    await retry.held();
    const editor = editorIn(view.container);
    expect(editor.isEditable).toBe(false);
    append(editor, "x");
    await flush();
    expect(db.bodyWrites()).toEqual([]);
    await retry.release();
    await ready(view.container, "new body");
    expect(reads).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    expect(db.writeCommands()).toEqual([]);
  },
);

it("解除と同時に窓の終了が始まったら、待機中の読み直しを再開しない", async () => {
  const { reads, lease } = await cancelAuthorshipRead("data-delete");
  await act(async () => {
    lease.release();
    const close = acquireQuiescenceLease("window-close");
    close.sealReadsForAuthorityCommit();
    close.release({ disposition: "renderer-teardown" });
  });
  expect(reads).not.toHaveBeenCalled();
});

it("解除前に場面を閉じたら、読み直しも読込みの保留も残さない", async () => {
  const { view, reads, lease } = await cancelAuthorshipRead("data-delete");
  view.unmount();
  await act(async () => lease.release());
  expect(reads).not.toHaveBeenCalled();
  expect(isUnplacedBeatLoading(ID)).toBe(false);
});

it("central 下書きの選択から再読込みまで生成を待たせ、保存する", async () => {
  const generation = await startGeneration();
  const { instance, view, restore } = await openDraftChoice();
  expect(add()).toBeDisabled();
  await generation.finish();
  const retry = holdSelect();
  clearRetainedEditorRecoveryDraft(key, instance);
  fireEvent.click(restore);
  await retry.held();
  expect(add()).toBeDisabled();
  expect(generation.onDone).not.toHaveBeenCalled();
  await retry.release();
  await ready(view.container);
  await generation.pending;
  expect(add()).toBeEnabled();
  expect(current()).toMatchObject([
    saved,
    { content: [{ text: "generated" }] },
  ]);
  await expectSaved();
});

it("通しの読込み中に作品切替が先に始まったら、生成応答で表示を解除し足さない", async () => {
  const { response, finish } = generationResponse();
  const send = vi.spyOn(stream, "streamInlineAiText").mockReturnValue(response);
  const error = vi.spyOn(console, "error");
  header();
  fireEvent.click(generate());
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  const message = i18next.t("editor.beat.generatingFromSynopsis");
  expect(screen.getByText(message)).toBeVisible();
  const read = holdSelect();
  const view = render(pane("linear"));
  await read.held();
  act(() => useWorkspaceStore.setState({ workspaceSwitchInProgress: true }));
  await finish();
  expect.soft(screen.queryByText(message)).toBeNull();
  expect(generate()).toBeDisabled();
  expect(current()).toEqual([]);
  await read.release();
  act(() => useWorkspaceStore.setState({ workspaceSwitchInProgress: false }));
  await ready(view.container);
  expect(generate()).toBeEnabled();
  expect(current()).toEqual([saved]);
  expect(db.writeCommands()).toEqual([]);
  expect(error).toHaveBeenCalledWith(expect.any(Error));
});

it("同じ欄で場面を往復しても生成中の表示とボタンは場面ごとに切り替わる", async () => {
  const a = generationResponse();
  const b = generationResponse();
  // 生成の前の「AI から除外か」の確認は、模擬の DB に無い別の場面では読めないので、読める場面として返す。
  vi.spyOn(treeApi, "getNode").mockResolvedValue(undefined);
  const send = vi
    .spyOn(stream, "streamInlineAiText")
    .mockReturnValueOnce(a.response)
    .mockReturnValueOnce(b.response);
  const panel = (sceneId: string) => (
    <BeatsHeader sceneId={sceneId} editor={null} setMentionPopup={noop} />
  );
  const view = render(panel(ID));
  const message = i18next.t("editor.beat.generatingFromSynopsis");
  fireEvent.click(generate());
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(generate()).toBeDisabled();
  expect(screen.getByText(message)).toBeVisible();
  view.rerender(panel(other.id));
  expect(generate()).toBeEnabled();
  expect(screen.queryByText(message)).toBeNull();
  fireEvent.click(generate());
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(generate()).toBeDisabled();
  view.rerender(panel(ID));
  expect(generate()).toBeDisabled();
  expect(screen.getByText(message)).toBeVisible();
  await a.finish();
  expect(generate()).toBeEnabled();
  expect(screen.queryByText(message)).toBeNull();
  view.rerender(panel(other.id));
  expect(generate()).toBeDisabled();
  expect(screen.getByText(message)).toBeVisible();
  await b.finish();
  expect(generate()).toBeEnabled();
  expect(screen.queryByText(message)).toBeNull();
});

it("分割の inline AI は従来の停止の文を出し項目も止める", () => {
  // タブの重複は store によって解消される。分割の表示条件だけを与える。
  vi.spyOn(registry, "isSceneDisplayedInBothGroups").mockReturnValue(true);
  const owner = placedEditor();
  for (const editor of [owner, placedEditor()]) {
    onTestFinished(
      registry.registerEditorDocument(
        editor,
        () => encodeDocumentKey(key),
        () => true,
      ),
    );
  }
  store().setBeats(ID, [saved], "load");
  header();
  act(() => {
    useInlineAiStore.setState({
      status: "diffShown",
      activeEditor: owner,
      activeDocumentKey: encodeDocumentKey(key),
    });
  });
  expect(
    screen.getByText(i18next.t("inlineAi.unplacedBeatsLocked")),
  ).toBeVisible();
  expect(add()).toBeDisabled();
  expect(screen.getByTestId("beat-item-menu-saved")).toBeDisabled();
  act(() => useInlineAiStore.getState().reset());
  expect(add()).toBeEnabled();
  expect(screen.getByTestId("beat-item-menu-saved")).toBeEnabled();
});

// 読込み・帰属・生成・Grid の重なる順。読込みの SELECT を止めて順を決めてから流す。
interface JsonNode {
  type?: string;
  attrs?: { id?: unknown };
  content?: JsonNode[];
}

function placedIds(node: JsonNode): string[] {
  const own =
    node.type === "sceneBeat" && typeof node.attrs?.id === "string"
      ? [node.attrs.id]
      : [];
  return [...own, ...(node.content ?? []).flatMap(placedIds)];
}

// 本文に入った分と置き場の分の合計。同じ番号は、どちらか一方に一度だけあるべき。
function savedCount(id: string) {
  const body = placedIds(JSON.parse(db.row.content) as JsonNode);
  const list = JSON.parse(db.row.unplacedBeatsDoc) as UnplacedBeat[];
  return (
    body.filter((item) => item === id).length +
    list.filter((beat) => beat.id === id).length
  );
}

const textOf = (beat: UnplacedBeat) =>
  beat.content.map((node) => node.text).join("");
const generatedOf = (beats: UnplacedBeat[]) =>
  beats.filter((beat) => textOf(beat) === "generated");
const external: UnplacedBeat = {
  id: "external",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "external" }],
};

describe.each(["central", "linear"] as const)(
  "%s: 読込み・帰属・生成・Grid の重なる順",
  (mode) => {
    it.each([true, false])(
      "帰属の読込み待ちで末尾に配置しても消えず、読込み後に本文と置き場に一度だけ残る（生成あり=%s）",
      async (withGeneration) => {
        const generation = withGeneration ? await startGeneration() : null;
        const read = holdSelect("authorship_spans");
        const view = render(pane(mode));
        await read.held();
        await generation?.finish();
        const editor = editorIn(view.container);
        header(editor);
        fireEvent.click(screen.getByTestId("beat-item-menu-saved"));
        fireEvent.click(screen.getByTestId("beat-menu-place-at-end-saved"));
        // 読込み中の本文は挿入を受けないので、本文も置き場も変わらない。
        expect(placedIds(editor.getJSON())).toEqual([]);
        expect(current().map((beat) => beat.id)).toContain(saved.id);
        await read.release();
        await ready(view.container);
        if (generation) {
          await generation.pending;
          expect(generation.onDone).toHaveBeenCalledOnce();
        }
        // 読込み後の同じ操作は、本文に入り置き場から消える。
        fireEvent.click(screen.getByTestId("beat-item-menu-saved"));
        fireEvent.click(screen.getByTestId("beat-menu-place-at-end-saved"));
        expect(placedIds(editorIn(view.container).getJSON())).toEqual([
          saved.id,
        ]);
        expect(current().map((beat) => beat.id)).not.toContain(saved.id);
        await flush();
        expect(savedCount(saved.id)).toBe(1);
        append(editorIn(view.container), "x");
        await flush();
        expect(savedCount(saved.id)).toBe(1);
        expect(generatedOf(current())).toHaveLength(withGeneration ? 1 : 0);
        expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(current());
      },
    );

    it("読込みの列の置き換えの後も、帰属の待ちの中で追加された Grid の分と生成分が残る", async () => {
      const generation = await startGeneration();
      const list = holdSelect();
      const attribution = holdSelect("authorship_spans");
      const view = render(pane(mode));
      await list.held();
      await generation.finish();
      await list.release();
      await attribution.held();
      await act(async () => addUnplacedBeatFromGrid(ID, "grid"));
      await attribution.release();
      await ready(view.container);
      await generation.pending;
      expect(generation.onDone).toHaveBeenCalledOnce();
      await expect(flush()).rejects.toThrow("scene content conflict");
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toMatchObject([
        saved,
        generated,
        { content: [{ text: "grid" }] },
      ]);
      expect(current()).toEqual(JSON.parse(db.row.unplacedBeatsDoc));
    });

    it("読み直しの返す列の外部の一件は、Grid の保存が失敗しても残り、生成分も残る", async () => {
      const view = render(pane(mode));
      await ready(view.container);
      db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([saved, external]) });
      const generation = await startGeneration();
      const list = holdSelect();
      const attribution = holdSelect("authorship_spans");
      reload();
      await list.held();
      await generation.finish();
      const generatedId = generatedOf(current())[0]?.id ?? "";
      const { wait, release: failSave } = gate();
      const write = vi
        .spyOn(treeApi, "saveSceneBeatsOnly")
        .mockImplementationOnce(async () => {
          await wait;
          throw new Error("save failed");
        });
      const grid = addUnplacedBeatFromGrid(ID, "grid");
      await waitFor(() => expect(write).toHaveBeenCalledOnce());
      await list.release();
      await attribution.held();
      failSave();
      await expect(grid).rejects.toThrow("save failed");
      await attribution.release();
      await ready(view.container);
      await generation.pending;
      await flush();
      const persisted = JSON.parse(db.row.unplacedBeatsDoc) as UnplacedBeat[];
      expect(persisted.map((beat) => beat.id).sort()).toEqual(
        [saved.id, external.id, generatedId].sort(),
      );
    });

    it("応答の一件が null でも、有効な分は置き場と DB に入る", async () => {
      const view = render(pane(mode));
      await ready(view.container);
      vi.spyOn(stream, "streamInlineAiText").mockResolvedValue({
        ok: true,
        text: JSON.stringify({ beats: [{ instructions: "valid" }, null] }),
      });
      const onDone = vi.fn();
      await generateBeatsFromSynopsis(ID, { onDone });
      expect(onDone).toHaveBeenCalledOnce();
      expect(current()).toMatchObject([
        saved,
        { content: [{ text: "valid" }] },
      ]);
      await flush();
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(current());
    });

    it("壊れた行（null）の列を開いても飛ばし、保存の後の DB の列に null を残さない", async () => {
      db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([saved, null]) });
      const view = render(pane(mode));
      await ready(view.container);
      expect(current()).toEqual([saved]);
      append(editorIn(view.container), "x");
      await flush();
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([saved]);
    });

    it("読み直しの返す列に null があっても飛ばし、順のまま外部の一件を残す", async () => {
      const view = render(pane(mode));
      await ready(view.container);
      db.outsideWrite({
        unplacedBeatsDoc: JSON.stringify([saved, null, external]),
      });
      const read = holdSelect();
      reload();
      await read.held();
      await read.release();
      await ready(view.container);
      await waitFor(() => expect(current()).toEqual([saved, external]));
    });

    it("読込み中に生成が完了し、読込みの列に null があっても、置き場は [保存分, 生成分] になる", async () => {
      db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([saved, null]) });
      vi.spyOn(treeApi, "getNode").mockResolvedValue(undefined);
      const generation = await startGeneration();
      const finish = await pause(mode, "初回");
      await generation.finish();
      await finish();
      await generation.pending;
      expect(generation.onDone).toHaveBeenCalledOnce();
      expect(current()).toMatchObject([saved, generated]);
      const generatedId = generatedOf(current())[0]?.id ?? "";
      await expectSaved();
      expect(savedCount(saved.id)).toBe(1);
      expect(savedCount(generatedId)).toBe(1);
      expect(JSON.parse(db.row.unplacedBeatsDoc)).not.toContain(null);
    });

    const operations: {
      name: string;
      before: boolean;
      run: (id: string) => void;
      want: unknown[];
    }[] = [
      {
        name: "列の置き換えの前に生成分を消す",
        before: true,
        run: (id) => store().removeBeat(ID, id),
        want: [saved],
      },
      {
        name: "列の置き換えの前に生成分を書き換える",
        before: true,
        run: (id) =>
          store().updateBeat(ID, id, {
            content: [{ type: "text", text: "edited" }],
          }),
        want: [saved, { content: [{ text: "edited" }] }],
      },
      {
        name: "列の置き換えの後に生成分を消す",
        before: false,
        run: (id) => store().removeBeat(ID, id),
        want: [saved],
      },
      {
        name: "列の置き換えの後に生成分を書き換える",
        before: false,
        run: (id) =>
          store().updateBeat(ID, id, {
            content: [{ type: "text", text: "edited" }],
          }),
        want: [saved, { content: [{ text: "edited" }] }],
      },
      {
        name: "列の置き換えの後に並べ替える",
        before: false,
        run: () => store().reorder(ID, 0, 1),
        want: [generated, saved],
      },
      {
        name: "列の置き換えの後に保存済みを消す",
        before: false,
        run: () => store().removeBeat(ID, saved.id),
        want: [generated],
      },
    ];
    it.each(operations)(
      "読込み中の操作は残る: $name",
      async ({ before, run, want }) => {
        const generation = await startGeneration();
        const list = holdSelect();
        const attribution = holdSelect("authorship_spans");
        const view = render(pane(mode));
        await list.held();
        await generation.finish();
        const generatedId = generatedOf(current())[0]?.id ?? "";
        if (before) {
          run(generatedId);
          await list.release();
          await attribution.held();
        } else {
          await list.release();
          await attribution.held();
          run(generatedId);
        }
        await attribution.release();
        await ready(view.container);
        await generation.pending;
        await flush();
        expect(current()).toMatchObject(want);
        expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(current());
      },
    );

    it.each(["列の置き換えの前", "帰属の待ちの中", "読込みの後"])(
      "生成が%s に完了しても、生成分は置き場と DB に一度だけ残る",
      async (timing) => {
        const generation = await startGeneration();
        const list = holdSelect();
        const attribution = holdSelect("authorship_spans");
        const view = render(pane(mode));
        await list.held();
        if (timing === "列の置き換えの前") await generation.finish();
        await list.release();
        await attribution.held();
        if (timing === "帰属の待ちの中") await generation.finish();
        await attribution.release();
        await ready(view.container);
        if (timing === "読込みの後") await generation.finish();
        await generation.pending;
        expect(generation.onDone).toHaveBeenCalledOnce();
        expect(generatedOf(current())).toHaveLength(1);
        await flush();
        expect(generatedOf(JSON.parse(db.row.unplacedBeatsDoc))).toHaveLength(
          1,
        );
        expect(current()).toEqual(JSON.parse(db.row.unplacedBeatsDoc));
      },
    );

    it.each(["初回", "読み直し"])(
      "%s の読込みが失敗し、その間に生成が完了しても、生成分だけの列を DB に書かない",
      async (when) => {
        const error = vi.spyOn(toast, "error");
        const view = render(null);
        if (when === "読み直し") {
          view.rerender(pane(mode));
          await ready(view.container);
        }
        const generation = await startGeneration();
        const read = holdSelect();
        // 保留は SELECT の結果の後に入るので、失敗の入れ方は読込みの前に決める。
        db.row.content = "{";
        if (when === "読み直し") reload();
        else view.rerender(pane(mode));
        await read.held();
        await generation.finish();
        await read.release();
        await waitFor(() => expect(error).toHaveBeenCalledOnce());
        await generation.pending;
        expect(generation.onDone).toHaveBeenCalledOnce();
        await flush();
        expect(db.row.unplacedBeatsDoc).toBe(JSON.stringify([saved]));
      },
    );
  },
);

describe("central: 下書きを戻すか選ぶ画面の間の末尾への配置", () => {
  it.each([
    { choice: "sceneLoad.restoreDraft", body: "draft", withGeneration: true },
    {
      choice: "sceneLoad.openSavedBody",
      body: "old body",
      withGeneration: true,
    },
    { choice: "sceneLoad.restoreDraft", body: "draft", withGeneration: false },
    {
      choice: "sceneLoad.openSavedBody",
      body: "old body",
      withGeneration: false,
    },
  ])(
    "$choice を選ぶまで置き場から消えず、選んだ後に一度だけ残る（生成あり=$withGeneration）",
    async ({ choice, body, withGeneration }) => {
      const generation = withGeneration ? await startGeneration() : null;
      retainEditorRecoveryDraft(
        key,
        createEditorInstanceId(),
        { plainText: "draft", prosemirror: JSON.parse(doc("draft")) },
        {
          scope: draftScope(projectId),
          version: 0,
          beats: { readDoc: beatDocOfList([saved]), list: [saved] },
        },
      );
      const view = render(pane("central"));
      await screen.findByText(i18next.t(choice));
      const editor = editorIn(view.container);
      header(editor);
      fireEvent.click(screen.getByTestId("beat-item-menu-saved"));
      fireEvent.click(screen.getByTestId("beat-menu-place-at-end-saved"));
      expect(placedIds(editor.getJSON())).toEqual([]);
      expect(current().map((beat) => beat.id)).toContain(saved.id);
      await generation?.finish();
      fireEvent.click(screen.getByText(i18next.t(choice)));
      await ready(view.container, body);
      if (generation) {
        await generation.pending;
        expect(generation.onDone).toHaveBeenCalledOnce();
      }
      fireEvent.click(screen.getByTestId("beat-item-menu-saved"));
      fireEvent.click(screen.getByTestId("beat-menu-place-at-end-saved"));
      expect(placedIds(editorIn(view.container).getJSON())).toEqual([saved.id]);
      expect(current().map((beat) => beat.id)).not.toContain(saved.id);
      await flush();
      expect(savedCount(saved.id)).toBe(1);
      append(editorIn(view.container), "x");
      await flush();
      expect(savedCount(saved.id)).toBe(1);
      expect(generatedOf(current())).toHaveLength(withGeneration ? 1 : 0);
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(current());
    },
  );
});

// W10a-1：読込み（R2・R3）、保存（R5）、読込みの失敗（R7）で、Grid の書込みの基点が記録される。
describe.each(["central", "linear"] as const)(
  "Grid の書込みの基点（%s）",
  (mode) => {
    it("読込みの後、読んだ版と列を基点にする", async () => {
      const view = render(pane(mode));
      await ready(view.container);
      await waitFor(() => expect(current()).toEqual([saved]));
      expect(getUnplacedBeatBasis(ID)).toEqual({
        version: db.row.version,
        doc: beatDocOf([saved]),
      });
    });

    it("本文の保存が成功したら、書いた列と保存の結果の版を基点にする", async () => {
      const view = render(pane(mode));
      await ready(view.container);
      await waitFor(() => expect(current()).toEqual([saved]));
      append(editorIn(view.container), " 追記");
      await flush();
      expect(db.bodyWrites()).toHaveLength(1);
      expect(db.row.version).toBeGreaterThan(0);
      expect(getUnplacedBeatBasis(ID)).toEqual({
        version: db.row.version,
        doc: beatDocOf(current()),
      });
    });

    it("読込みに失敗したら、基点を消す", async () => {
      const view = render(pane(mode));
      await ready(view.container);
      await waitFor(() => expect(getUnplacedBeatBasis(ID)).toBeDefined());
      // 未配置の列だけを壊す（本文の読込みは別に進むので、本文の列は変えない）。
      db.row.unplacedBeatsDoc = "{";
      reload();
      await waitFor(() => expect(getUnplacedBeatBasis(ID)).toBeUndefined());
      // 読めない列は読込みを見送るので（#1843）、置き場は前の中身のまま。基点だけを消す。
      expect(current()).toEqual([saved]);
    });
  },
);

// W10r-1：読込みの結果を採る前に、読み始めてから置き場が変わったかを比べる。変わっていれば、その読込みは
// 本文も版も列も基点も採らず、Grid の書込みが終わってから一度だけ読み直す（読込みの途中の表示は動かさない）。
describe.each(["central", "linear"] as const)(
  "%s: 読込みの間に変わった置き場は、遅れて届いた読込みで採らない",
  (mode) => {
    const texts = () => current().map((beat) => beat.content[0]?.text);
    // 本文を含む読込み（tree_nodes の SELECT）の数。読み直しの回数を数える。
    const contentReads = () =>
      db.afterSelect.mock.calls.filter(
        ([row]) => typeof row === "object" && row !== null && "content" in row,
      ).length;

    it.each(["表示中", "離脱後"])(
      "本文より遅い列の読み直しで初めて読めないと分かる（%s）",
      async (when) => {
        const view = render(pane(mode));
        await ready(view.container);
        const read = holdSelect();
        db.outsideWrite({ content: doc("outside") });
        reload();
        await read.held();
        const extra = { ...saved, id: "extra" };
        act(() => store().addBeat(ID, extra));
        db.outsideWrite({ unplacedBeatsDoc: "[" });
        const reread = holdSelect();
        await read.release();
        await reread.held();
        await ready(view.container, "outside");
        expect(isUnplacedBeatLoading(ID)).toBe(true);
        expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
        if (when === "離脱後") view.unmount();
        await reread.release();
        await waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));
        expect(current()).toEqual([saved, extra]);
        expect.soft(dirty()).toBe(when === "表示中");
        expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(
          when === "表示中",
        );
        if (when === "表示中") await expect(flush()).rejects.toThrow();
        expect(db.bodyWrites()).toEqual([]);
      },
    );

    it("読込みの間に Grid が足した行は、遅れた古い読込みで消えず、読み直した DB と揃う", async () => {
      const read = holdSelect();
      const view = render(pane(mode));
      await read.held();
      await act(async () => addUnplacedBeatFromGrid(ID, "grid"));
      await read.release();
      await ready(view.container);
      // 列と基点の読み直しが採り終わる（読込みの保留が解ける）まで待つ。
      await waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));
      expect(texts()).toEqual(["saved", "grid"]);
      expect(getUnplacedBeatBasis(ID)).toEqual({
        version: db.row.version,
        doc: beatDocOf(current()),
      });
    });

    it("Grid の保存が終わるまでは読み直さず、終わったら一度だけ読み直して、列と基点を揃える", async () => {
      const read = holdSelect();
      render(pane(mode));
      await read.held();
      // Grid の保存を実物の経路で止める（読込みの試験と同じ形）。
      const { wait, release } = gate();
      // 保存そのもの（保存の前の本文の確認を含む）が読む分は、保存が返った時点で数え終える。
      let readsAfterSave = -1;
      const save = treeApi.saveSceneBeatsOnly;
      const write = vi
        .spyOn(treeApi, "saveSceneBeatsOnly")
        .mockImplementationOnce(async (...args) => {
          await wait;
          const saved = await save(...args);
          readsAfterSave = contentReads();
          return saved;
        });
      const grid = addUnplacedBeatFromGrid(ID, "grid");
      try {
        await waitFor(() => expect(write).toHaveBeenCalledOnce());
        const readsBefore = contentReads();
        await read.release();
        // 保存の途中では、古い読込みの列を採らず、読み直しもしない。読込みの保留は読み直すまで持つ。
        expect(texts()).toEqual(["saved", "grid"]);
        expect(isUnplacedBeatLoading(ID)).toBe(true);
        expect(contentReads()).toBe(readsBefore);
        release();
        await act(async () => {
          await grid;
        });
        await waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));
        // 読み直しは保存の後に、一度だけ読む（保存の中の読込みは数えない）。
        expect(contentReads() - readsAfterSave).toBe(1);
        expect(texts()).toEqual(["saved", "grid"]);
        expect(getUnplacedBeatBasis(ID)).toEqual({
          version: db.row.version,
          doc: beatDocOf(current()),
        });
      } finally {
        // 失敗しても、保留の読込みと保存を閉じてから終える（次の試験へ持ち越さない）。
        release();
        await read.release();
        await grid.catch(() => undefined);
      }
    });

    it("読込みの間に変化が無ければ、従来どおり一度の読込みで列と基点を採る（置き場が無い場面も）", async () => {
      const read = holdSelect();
      const view = render(pane(mode));
      await read.held();
      await read.release();
      await ready(view.container);
      expect(texts()).toEqual(["saved"]);
      expect(contentReads()).toBe(1);
      expect(getUnplacedBeatBasis(ID)).toEqual({
        version: db.row.version,
        doc: beatDocOf([saved]),
      });
    });
  },
);

describe.each(modes)("%s: 保存できなかった画面を開き直す", (mode) => {
  const row = (text: string, id = saved.id): UnplacedBeat => ({
    ...saved,
    id,
    content: [{ type: "text", text }],
  });
  const second = row("second", "second");
  const inBody: UnplacedBeat = {
    ...row("in body", "in-body"),
    beatType: "dialogue",
    pov: "character",
  };
  const withBeat = ({ content, ...attrs }: UnplacedBeat) =>
    JSON.stringify({
      type: "doc",
      content: [
        ...JSON.parse(doc("old body")).content,
        { type: "sceneBeat", attrs, content },
      ],
    });
  const beatsInDb = () => JSON.parse(db.row.unplacedBeatsDoc);
  const placedInDb = () =>
    listPlacedBeatsFromJson(JSON.parse(db.row.content)).map(
      ({ beatId, instructions }) => [beatId, instructions],
    );
  const typeBeat = (text: string, id = saved.id) =>
    act(() => store().updateBeat(ID, id, { content: row(text).content }));
  // 通しも、下書きが残っていれば帯を出す（タブ・中央と同じ）。帯が出たら「保存済みを開く」を選ぶ。下書きは残る。
  // 通しの画面（入力の権限が linear）にだけ答える。中央の試験は、自分で「戻す」と「保存済み」を選ぶ。
  const answerLinearBand = (root: HTMLElement) => {
    if (!root.querySelector('[data-editor-input-authority="linear"]')) return;
    const button = screen.queryByText(i18next.t("sceneLoad.openSavedBody"));
    if (button) fireEvent.click(button);
  };
  const editable = (root: HTMLElement) =>
    waitFor(() => {
      answerLinearBand(root);
      expect(editorIn(root).isEditable).toBe(true);
    });
  const loaded = () =>
    waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));

  /** 未保存の変更を持つ画面を外し、その保存を失敗させる。画面を開き直し、途中で打つ。 */
  async function reopenAfterFailedSave(
    change: (editor: Editor) => void,
    when: "保存の待ちの間" | "読みの途中",
    type: () => void,
  ) {
    const first = render(pane(mode));
    await editable(first.container);
    act(() => change(editorIn(first.container)));
    const { wait, release } = gate();
    const inner = window.grimodex!;
    let failed = false;
    vi.stubGlobal("grimodex", {
      ...inner,
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === "save_scene_body_bundle" && !failed) {
          failed = true;
          if (when === "保存の待ちの間") await wait;
          return { ok: false, error: "save failed" };
        }
        return inner.invoke(command, args);
      },
    });
    first.unmount();
    await waitFor(() => expect(failed).toBe(true));
    if (when === "読みの途中")
      await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
    const read = holdSelect();
    const view = render(pane(mode));
    if (when === "読みの途中") await read.held();
    type();
    release();
    await read.held();
    await read.release();
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.openSavedBody")),
    );
    await editable(view.container);
    await loaded();
    return view;
  }

  describe.each(["保存の待ちの間", "読みの途中"] as const)(
    "%sに打つ",
    (when) => {
      it("本文から外したビートは DB の本文にだけあり、打った字は保存する", async () => {
        db.row.content = withBeat(inBody);
        await reopenAfterFailedSave(
          (editor) => void unplaceBeat(editor, inBody.id, ID),
          when,
          () => typeBeat("typed"),
        );
        expect(current()).toEqual([row("typed")]);
        await flush().catch(() => undefined);
        expect(beatsInDb()).toEqual([row("typed")]);
        expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
      });

      it("本文に置いたビートは未配置の列にあり、打った字は保存する", async () => {
        db.row.unplacedBeatsDoc = JSON.stringify([saved, second]);
        await reopenAfterFailedSave(
          (editor) => void placeBeatAtEnd(editor, ID, second),
          when,
          () => typeBeat("typed"),
        );
        expect(current()).toEqual([row("typed"), second]);
        await flush().catch(() => undefined);
        expect(beatsInDb()).toEqual([row("typed"), second]);
        expect(placedInDb()).toEqual([]);
      });

      it("待つ間に削除したビートは、列に足さない", async () => {
        db.row.content = withBeat(inBody);
        db.row.unplacedBeatsDoc = JSON.stringify([saved, second]);
        await reopenAfterFailedSave(
          (editor) => void unplaceBeat(editor, inBody.id, ID),
          when,
          () => act(() => store().removeBeat(ID, second.id)),
        );
        expect(current()).toEqual([saved]);
        await flush().catch(() => undefined);
        expect(beatsInDb()).toEqual([saved]);
        expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
      });

      it("本文から外したビートに打った字は、別のビートとして持ち、どちらの字も保存する", async () => {
        db.row.content = withBeat(inBody);
        const view = await reopenAfterFailedSave(
          (editor) => void unplaceBeat(editor, inBody.id, ID),
          when,
          () => typeBeat("typed", inBody.id),
        );
        const [, typed] = current();
        expect(current()).toEqual([
          saved,
          { ...inBody, id: typed.id, content: row("typed").content },
        ]);
        expect(typed.id).not.toBe(inBody.id);
        await flush().catch(() => undefined);
        expect(beatsInDb()).toEqual([saved, typed]);
        expect(placedInDb()).toEqual([[inBody.id, "in body"]]);

        // どちらも、もう片方に触れずに移せる。
        const editor = editorIn(view.container);
        act(() => void placeBeatAtEnd(editor, ID, typed));
        act(() => void unplaceBeat(editor, inBody.id, ID));
        await flush().catch(() => undefined);
        expect(beatsInDb()).toEqual([saved, inBody]);
        expect(placedInDb()).toEqual([[typed.id, "typed"]]);
      });
    },
  );

  it("変換中のビートは、確定した字が置き場に入ってから別のビートにする", async () => {
    onTestFinished(() => setBeatComposing(ID, false));
    db.row.content = withBeat(inBody);
    await reopenAfterFailedSave(
      (editor) => void unplaceBeat(editor, inBody.id, ID),
      "保存の待ちの間",
      () => {
        typeBeat("typed", inBody.id);
        setBeatComposing(ID, true);
      },
    );
    expect(current()).toEqual([
      saved,
      { ...inBody, content: row("typed").content },
    ]);
    typeBeat("typed 2", inBody.id);
    act(() => setBeatComposing(ID, false));
    const [, typed] = current();
    expect(current()).toEqual([
      saved,
      { ...inBody, id: typed.id, content: row("typed 2").content },
    ]);
    expect(typed.id).not.toBe(inBody.id);
  });

  it("変換の間に自動保存が走っても、番号を替えた列を後で保存する", async () => {
    onTestFinished(() => setBeatComposing(ID, false));
    db.row.content = withBeat(inBody);
    await reopenAfterFailedSave(
      (editor) => void unplaceBeat(editor, inBody.id, ID),
      "読みの途中",
      () => {
        typeBeat("typed", inBody.id);
        setBeatComposing(ID, true);
      },
    );
    await flush().catch(() => undefined);
    expect(dirty()).toBe(false);
    act(() => setBeatComposing(ID, false));
    expect(dirty()).toBe(true);
    await flush().catch(() => undefined);
    const [, typed] = current();
    expect(typed.id).not.toBe(inBody.id);
    expect(beatsInDb()).toEqual([saved, typed]);
    expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
  });

  /** 未保存の変更を持つ画面を、保存に失敗したまま外す。 */
  async function leaveUnsaved(
    change: (editor: Editor) => void,
    from = pane(mode),
  ) {
    const view = render(from);
    await editable(view.container);
    act(() => void change(editorIn(view.container)));
    db.beforeBodySave.mockReturnValueOnce("save failed");
    view.unmount();
    await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
  }

  /** 画面を開き直す。中央が下書きを選ばせる時は、保存済みの本文を開く。 */
  async function reopen(whileReading?: () => void) {
    const read = holdSelect();
    const view = render(pane(mode));
    await read.held();
    whileReading?.();
    await read.release();
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.openSavedBody")),
    );
    await editable(view.container);
    await loaded();
    return view;
  }

  const moves = [
    ["本文から外したビート", [[inBody.id, "in body"]], []],
    ["本文に置いたビート", [], [second]],
  ] as const;
  const move = (what: string) => {
    if (what === "本文に置いたビート") {
      db.row.unplacedBeatsDoc = JSON.stringify([saved, second]);
      return (editor: Editor) => void placeBeatAtEnd(editor, ID, second);
    }
    db.row.content = withBeat(inBody);
    return (editor: Editor) => void unplaceBeat(editor, inBody.id, ID);
  };

  it.each(moves)(
    "%sは、離れた後の Grid の書込みが失敗しても、開き直して保存した後に 1 か所にある",
    async (what, placed, unplaced) => {
      await leaveUnsaved(move(what));
      vi.spyOn(treeApi, "saveSceneBeatsOnly").mockRejectedValueOnce(
        new Error("disk full"),
      );
      await act(() =>
        addUnplacedBeatFromGrid(ID, "grid").catch(() => undefined),
      );
      typeBeat("typed");
      await reopen();
      await flush().catch(() => undefined);
      expect(placedInDb()).toEqual(placed);
      expect(beatsInDb()).toEqual([row("typed"), ...unplaced]);
    },
  );

  it.each(moves)(
    "%sは、保存せずに閉じた後に Grid で足しても 1 か所にある",
    async (what, placed, unplaced) => {
      const change = move(what);
      const view = render(pane(mode));
      await editable(view.container);
      act(() => change(editorIn(view.container)));
      act(() => {
        if (mode === "central") discardDocumentInGroup(ID, 0);
        else discardRegisteredDocumentDrafts(key);
      });
      view.unmount();
      await act(() => addUnplacedBeatFromGrid(ID, "grid"));
      expect(placedInDb()).toEqual(placed);
      expect(beatsInDb()).toEqual([
        saved,
        ...unplaced,
        expect.objectContaining({ content: row("grid").content }),
      ]);
    },
  );

  it.each(
    // 中央では、読みの途中の Grid の書込みは版の不一致で拒まれるため、比べられるのは「書けなかった」の側だけ。
    ["書けなかった"],
  )(
    "読みの途中の Grid の追加が%s後も、手元の列を本文と組にし、帯を出さない",
    async (result) => {
      await leaveUnsaved(move("本文から外したビート"));
      typeBeat("typed");
      const { wait, release } = gate();
      const write = treeApi.saveSceneBeatsOnly;
      vi.spyOn(treeApi, "saveSceneBeatsOnly").mockImplementationOnce(
        async (...args) => {
          await wait;
          if (result === "書けなかった") throw new Error("write failed");
          return write(...args);
        },
      );
      const adding = addUnplacedBeatFromGrid(ID, "grid").then(
        () => "書き終わった",
        () => "書けなかった",
      );
      await waitFor(() => expect(current()).toHaveLength(3));
      const view = render(pane(mode));
      // 中央と通しは、列の読み直しが終わってから、どちらの本文を使うかを下書きの帯で選ばせる（読んでいる間は編集できない）。
      await waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(true));
      release();
      await act(async () => {
        expect(await adding).toBe(result);
      });
      if (mode === "central")
        fireEvent.click(
          await screen.findByText(i18next.t("sceneLoad.openSavedBody")),
        );
      await editable(view.container);
      await loaded();
      await flush().catch(() => undefined);
      expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
      expect(beatsInDb()).toEqual([
        row("typed"),
        ...(result === "書き終わった"
          ? [expect.objectContaining({ content: row("grid").content })]
          : []),
      ]);
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it.each([
    ["打っていないビート", "本文だけに"],
    ["打ったビート", "打った字を別のビートとして"],
    ["下書きでも本文に置いたビート", "本文だけに"],
  ])("外で本文へ移された%sは、「保持」の後も%s持つ", async (what) => {
    db.row.unplacedBeatsDoc = JSON.stringify([saved, second]);
    await leaveUnsaved((editor) =>
      what === "下書きでも本文に置いたビート"
        ? void placeBeatAtEnd(editor, ID, second)
        : append(editor, " mine"),
    );
    typeBeat("typed");
    if (what === "打ったビート") typeBeat("typed 2", second.id);
    db.outsideWrite({
      content: withBeat(second),
      unplacedBeatsDoc: JSON.stringify([saved]),
    });
    await reopen();
    fireEvent.click(await screen.findByTestId("external-edit-keep"));
    if (mode === "central")
      fireEvent.click(
        await screen.findByText(i18next.t("externalWrite.merge.apply")),
      );
    await waitFor(() =>
      expect(useExternalWriteStore.getState().conflicts).toEqual([]),
    );
    await flush().catch(() => undefined);
    expect(placedInDb()).toEqual([[second.id, "second"]]);
    const [, typed] = current();
    expect(beatsInDb()).toEqual(
      what === "打ったビート"
        ? [row("typed"), row("typed 2", typed.id)]
        : [row("typed")],
    );
    expect(typed?.id).not.toBe(second.id);
  });

  it("DB の本文と列の両方に同じ番号のビートがあれば、列の方を別のビートとして持つ", async () => {
    db.row.content = withBeat(inBody);
    const listed = { ...inBody, content: row("in list").content };
    db.row.unplacedBeatsDoc = JSON.stringify([saved, listed]);
    await leaveUnsaved((editor) => append(editor, " mine"));
    typeBeat("typed");
    await reopen();
    const [, separate] = current();
    expect(separate.id).not.toBe(inBody.id);
    await flush().catch(() => undefined);
    expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
    expect(beatsInDb()).toEqual([row("typed"), { ...listed, id: separate.id }]);
  });

  it("DB の本文と列に同じ番号・同じ文のビートがあれば、列の行は持たず、本文にだけ残す", async () => {
    db.row.content = withBeat(inBody);
    db.row.unplacedBeatsDoc = JSON.stringify([saved, { ...inBody }]);
    await leaveUnsaved((editor) => append(editor, " mine"));
    typeBeat("typed");
    await reopen();
    await flush().catch(() => undefined);
    expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
    expect(beatsInDb()).toEqual([row("typed")]);
  });

  it("保存が失敗して残った画面を閉じた直後は、打った字を列から外さない（保存の結果を待つ）", async () => {
    const view = render(pane(mode));
    await editable(view.container);
    typeBeat("typed");
    act(() => void append(editorIn(view.container), " mine"));
    db.beforeBodySave.mockReturnValueOnce("save failed");
    view.unmount();
    expect(current().map((beat: UnplacedBeat) => textOf(beat))).toContain(
      "typed",
    );
  });

  /** 字と本文を打って、保存を失敗させたまま画面を外す（読込みの後に打つ）。 */
  async function leaveUnsavedTyped() {
    const view = render(pane(mode));
    await editable(view.container);
    await loaded();
    typeBeat("typed");
    act(() => void append(editorIn(view.container), " mine"));
    db.beforeBodySave.mockReturnValueOnce("save failed");
    view.unmount();
    await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
  }

  /** 下書きの帯を開き、選んで読み切る。中央は読込みを押さえてから選ぶ画面を押す。 */
  async function openAndChoose(
    label: "sceneLoad.restoreDraft" | "sceneLoad.openSavedBody",
  ) {
    const read = holdSelect();
    const view = render(pane(mode));
    await read.held();
    await read.release();
    fireEvent.click(
      await screen.findByText(i18next.t(label), undefined, { timeout: 8000 }),
    );
    await editable(view.container);
    await loaded();
    return view;
  }

  async function switchSucceeds() {
    // 作品を開いている時と同じく、本文から外した字をゴミ箱が受け取れる状態で切り替える。
    onTestFinished(_resetQuiescenceLeasesForTests);
    useTrashBinStore.setState({ activeProjectId: projectId });
    onTestFinished(() =>
      useTrashBinStore.setState(useTrashBinStore.getInitialState(), true),
    );
    await flushStrictQuiescence();
  }

  async function unsavedDraftBeats() {
    const registry = await import("@/features/editor/editorSaveRegistry");
    const draft = registry.retainedDraftFor(
      key,
      registry.draftScope(projectId),
    );
    return draft?.unplacedBeats ?? [];
  }

  it.skipIf(mode !== "linear")(
    "版が進んだ下書きは、戻しても DB に書かず、競合の帯で選ばせる",
    async () => {
      await leaveUnsavedTyped();
      db.outsideWrite({ content: doc("outside") });
      const view = render(pane(mode));
      fireEvent.click(
        await screen.findByText(
          i18next.t("sceneLoad.restoreDraft"),
          undefined,
          {
            timeout: 8000,
          },
        ),
      );
      await editable(view.container);
      await loaded();
      await flush().catch(() => undefined);
      expect(docText(db.row.content)).toBe("outside");
      expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(
        0,
      );
    },
  );

  it.skipIf(mode !== "linear")(
    "戻すの後、帰属の読みの途中で画面を外しても、下書きは残る",
    async () => {
      await leaveUnsavedTyped();
      const attribution = await import("@/features/attribution/api");
      const { wait, release } = gate();
      vi.spyOn(attribution, "loadAuthorshipSpans").mockImplementationOnce(
        async () => {
          await wait;
          return [] as never;
        },
      );
      const view = render(pane(mode));
      fireEvent.click(
        await screen.findByText(
          i18next.t("sceneLoad.restoreDraft"),
          undefined,
          {
            timeout: 8000,
          },
        ),
      );
      await waitFor(() =>
        expect(attribution.loadAuthorshipSpans).toHaveBeenCalled(),
      );
      view.unmount();
      release();
      await waitFor(async () => {
        const registry = await import("@/features/editor/editorSaveRegistry");
        const draft = registry.retainedDraftFor(
          key,
          registry.draftScope(projectId),
        );
        expect(draft?.plainText).toContain("mine");
      });
    },
  );

  it("保存できなかった本文を戻すと、作品の切替が通り、字と本文が保存される", async () => {
    await leaveUnsavedTyped();
    const view = await openAndChoose("sceneLoad.restoreDraft");
    view.unmount();
    await switchSucceeds();
    expect(beatsInDb().map((beat: UnplacedBeat) => textOf(beat))).toContain(
      "typed",
    );
    expect(JSON.stringify(db.row.content)).toContain("mine");
  });

  it("戻すを選ばない間は、打った字が下書きに残り、DB には入らない", async () => {
    await leaveUnsavedTyped();
    const view = render(pane(mode));
    await screen.findByText(i18next.t("sceneLoad.retainedDraft"), undefined, {
      timeout: 8000,
    });
    view.unmount();
    expect((await unsavedDraftBeats()).map((beat) => textOf(beat))).toContain(
      "typed",
    );
    expect(beatsInDb().map((beat: UnplacedBeat) => textOf(beat))).not.toContain(
      "typed",
    );
  });

  it("保存済みを開いた後も、次に開いた時に戻すを選び直せ、切替が通る", async () => {
    await leaveUnsavedTyped();
    const first = await openAndChoose("sceneLoad.openSavedBody");
    first.unmount();
    const second = await openAndChoose("sceneLoad.restoreDraft");
    second.unmount();
    await switchSucceeds();
    expect(beatsInDb().map((beat: UnplacedBeat) => textOf(beat))).toContain(
      "typed",
    );
  });

  it("捨てた後も開いたままの画面は、本文から外したビートを列に持ち、次の編集と組で保存する", async () => {
    db.row.content = withBeat(inBody);
    const view = render(pane(mode));
    await editable(view.container);
    const editor = editorIn(view.container);
    act(() => void unplaceBeat(editor, inBody.id, ID));
    act(() => discardCloseDrafts());
    expect(current()).toEqual([saved, inBody]);
    append(editor, " more");
    await flush();
    expect(placedInDb()).toEqual([]);
    expect(beatsInDb()).toEqual([saved, inBody]);
  });

  it("離れる前に削除したビートは、列に足さない", async () => {
    db.row.unplacedBeatsDoc = JSON.stringify([saved, second]);
    await leaveUnsaved(() => store().removeBeat(ID, second.id));
    typeBeat("typed");
    await reopen();
    expect(current()).toEqual([row("typed")]);
  });

  it("下書きの後に保存が進んでいれば、読みの途中に削除したビートを、下書きの本文にあっても足さない", async () => {
    await leaveUnsaved(move("本文に置いたビート"));
    const view = await reopen();
    typeBeat("typed");
    await flush().catch(() => undefined);
    expect(beatsInDb()).toEqual([row("typed"), second]);
    view.unmount();
    await reopen(() => act(() => store().removeBeat(ID, second.id)));
    expect(current()).toEqual([row("typed")]);
  });

  it("同じ場面の別の画面が未保存なら、その画面が本文から外したビートを列に持ち続ける", async () => {
    db.row.content = withBeat(inBody);
    await leaveUnsaved(() => typeBeat("typed"), pane("central", scene, 1));
    const live = render(pane("linear"));
    await editable(live.container);
    await loaded();
    act(() => void unplaceBeat(editorIn(live.container), inBody.id, ID));
    const again = render(pane("central", scene, 1));
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.openSavedBody")),
    );
    await editable(again.container);
    await loaded();
    expect(current()).toEqual([saved, inBody]);
    await flush().catch(() => undefined);
    expect(placedInDb()).toEqual([]);
    expect(beatsInDb()).toEqual([saved, inBody]);
  });

  it("AI の差分の保留中に外れた画面が本文から外したビートは、開き直した後の保存で本文か列の 1 か所にある", async () => {
    db.row.content = withBeat(inBody);
    const view = render(pane(mode));
    await editable(view.container);
    const editor = editorIn(view.container);
    act(() => void unplaceBeat(editor, inBody.id, ID));
    act(() =>
      useInlineAiStore.setState({ status: "diffShown", activeEditor: editor }),
    );
    view.unmount();
    act(() => useInlineAiStore.getState().reset());
    await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
    const again = render(pane(mode));
    await editable(again.container);
    await loaded();
    await flush().catch(() => undefined);
    expect(
      [
        ...placedInDb().map(([id]) => id),
        ...beatsInDb().map(({ id }: UnplacedBeat) => id),
      ].filter((id) => id === inBody.id),
    ).toHaveLength(1);
  });

  const edits = [...moves.map(([what]) => what), "打ったビート"];
  const edit = (what: string) =>
    what === "打ったビート" ? () => typeBeat("typed") : move(what);
  const rowInDb = () => [placedInDb(), beatsInDb()];

  const closeWithoutSaving = () =>
    act(() => {
      if (mode === "central") discardDocumentInGroup(ID, 0);
      else discardRegisteredDocumentDrafts(key);
    });
  // 本文の保存を始めて、書込みの所で止める。戻り値を呼ぶと、書けたか失敗したかが決まる。
  const holdBodySave = async (
    result: "成功" | "失敗",
    start: () => Promise<unknown> = flushAllAutoSaves,
  ) => {
    const { wait, release } = gate();
    const inner = window.grimodex!;
    let writing = false;
    vi.stubGlobal("grimodex", {
      ...inner,
      invoke: async (command: string, args?: Record<string, unknown>) => {
        if (command === "save_scene_body_bundle" && !writing) {
          writing = true;
          await wait;
          if (result === "失敗") return { ok: false, error: "save failed" };
        }
        return inner.invoke(command, args);
      },
    });
    const saving = start().catch(() => undefined);
    await waitFor(() => expect(writing).toBe(true));
    return async () => {
      release();
      await act(() => saving);
    };
  };

  it.each(
    edits.flatMap((what) => [[what, "成功"] as const, [what, "失敗"] as const]),
  )(
    "%sの保存の途中に保存せずに閉じると、保存の%sの後に DB にある本文と列を、開き直しても保つ",
    async (what, result) => {
      const change = edit(what);
      const before = rowInDb();
      const view = render(pane(mode));
      await editable(view.container);
      act(() => void change(editorIn(view.container)));
      const list = current();
      const finish = await holdBodySave(result);
      closeWithoutSaving();
      view.unmount();
      await finish();
      await waitFor(() => expect(beatsInDb()).toEqual(current()));
      const stored = rowInDb();
      expect(stored[1]).toEqual(result === "成功" ? list : before[1]);
      const again = render(pane(mode));
      await editable(again.container);
      await loaded();
      await flush();
      expect(rowInDb()).toEqual(stored);
      expect(current()).toEqual(stored[1]);
      expect(dirty()).toBe(false);
    },
  );

  it.each(
    edits.flatMap((what) => [
      [what, "その画面", "成功"] as const,
      [what, "全部の画面", "成功"] as const,
      [what, "その画面", "失敗"] as const,
      [what, "全部の画面", "失敗"] as const,
    ]),
  )(
    "%sの保存の途中に別のビートも本文に置き、%sを保存せずに閉じると、保存の%sの後に DB にある本文と列を、開き直しても保つ",
    async (what, which, result) => {
      const change = edit(what);
      const before = rowInDb();
      const view = render(pane(mode));
      await editable(view.container);
      const editor = editorIn(view.container);
      act(() => void change(editor));
      const list = current();
      const finish = await holdBodySave(result);
      act(() => void placeBeatAtEnd(editor, ID, list[0]));
      if (which === "その画面") closeWithoutSaving();
      else act(() => discardCloseDrafts());
      view.unmount();
      await finish();
      const again = render(pane(mode));
      await editable(again.container);
      await loaded();
      const stored = rowInDb();
      expect(stored[1]).toEqual(result === "成功" ? list : before[1]);
      await flush();
      expect(rowInDb()).toEqual(stored);
      expect(current()).toEqual(stored[1]);
      expect(dirty()).toBe(false);
    },
  );

  it.each(
    edits.flatMap((what) => [[what, "成功"] as const, [what, "失敗"] as const]),
  )(
    "%sの保存の途中に置いたビートを保存せずに閉じ、保存の結果の前に生成の行が入っても（保存の%s）、開き直すと置いたビートを列に戻す",
    async (what, result) => {
      const change = edit(what);
      const view = render(pane(mode));
      await editable(view.container);
      const editor = editorIn(view.container);
      act(() => void change(editor));
      const [target] = current();
      const finish = await holdBodySave(result);
      act(() => void placeBeatAtEnd(editor, ID, target));
      closeWithoutSaving();
      view.unmount();
      const generation = await startGeneration();
      await generation.finish();
      await finish();
      const again = render(pane(mode));
      await editable(again.container);
      await loaded();
      await flush();
      expect(placedInDb().map(([id]) => id)).not.toContain(target.id);
      expect(current().map(({ id }) => id)).toContain(target.id);
      expect(beatsInDb()).toEqual(current());
      expect(generatedOf(current())).toHaveLength(1);
    },
  );

  it.each(
    edits.flatMap((what) => [[what, "成功"] as const, [what, "失敗"] as const]),
  )(
    "%sの保存の途中に閉じ、閉じた後に残る行の字を変えても、保存の結果の後に変えた字を黙って置き換えない（保存の%s）",
    async (what, result) => {
      const change = edit(what);
      const view = render(pane(mode));
      await editable(view.container);
      const editor = editorIn(view.container);
      // 移す操作で列が減っても、閉じた後に残る行が二つ以上あるように足す。
      act(() =>
        useUnplacedBeatsStore
          .getState()
          .setBeats(ID, [...current(), second, row("third", "third")]),
      );
      act(() => void change(editor));
      const [target] = current();
      const finish = await holdBodySave(result);
      act(() => void placeBeatAtEnd(editor, ID, target));
      closeWithoutSaving();
      view.unmount();
      const remaining = current();
      const kept = remaining[remaining.length - 1];
      expect(kept.id).not.toBe(target.id);
      act(() =>
        useUnplacedBeatsStore.getState().setBeats(
          ID,
          remaining.map((beat) =>
            beat.id === kept.id
              ? { ...beat, content: [{ type: "text", text: "changed" }] }
              : beat,
          ),
        ),
      );
      await finish();
      expect(
        textOf(current().find(({ id }) => id === kept.id) as UnplacedBeat),
      ).toBe("changed");
    },
  );

  it.each(["成功", "失敗"] as const)(
    "保存の途中に閉じ、列を動かしてから同じ場面を開き直しても、本文へ置いた字を列へ戻す（保存の%s）",
    async (result) => {
      const change = edit("打ったビート");
      const view = render(pane(mode));
      await editable(view.container);
      const editor = editorIn(view.container);
      // 閉じた時に手元に残る行を足す。閉じた後にその行を変え、列を動かす。
      act(() =>
        useUnplacedBeatsStore
          .getState()
          .setBeats(ID, [...current(), second, row("third", "third")]),
      );
      act(() => void change(editor));
      const [target] = current();
      const finish = await holdBodySave(result);
      act(() => void placeBeatAtEnd(editor, ID, target));
      closeWithoutSaving();
      view.unmount();
      const remaining = current();
      const kept = remaining[remaining.length - 1];
      act(() =>
        useUnplacedBeatsStore.getState().setBeats(
          ID,
          remaining.map((beat) =>
            beat.id === kept.id
              ? { ...beat, content: [{ type: "text", text: "changed" }] }
              : beat,
          ),
        ),
      );
      const again = render(pane(mode));
      await finish();
      await editable(again.container);
      await loaded();
      await flush().catch(() => undefined);
      expect(placedInDb().map(([id]) => id)).not.toContain(target.id);
      expect(current().map(({ id }) => id)).toContain(target.id);
      expect(
        textOf(current().find(({ id }) => id === kept.id) as UnplacedBeat),
      ).toBe("changed");
      expect(beatsInDb()).toEqual(current());
    },
  );

  it.each(["成功", "失敗"] as const)(
    "閉じた後に要求された保存が並んでいても、置いたビートを本文と列の両方に入れない（保存の%s）",
    async (result) => {
      const change = edit("打ったビート");
      const view = render(pane(mode));
      await editable(view.container);
      const editor = editorIn(view.container);
      act(() => void change(editor));
      const [target] = current();
      const finish = await holdBodySave(result, () => saveScene(ID));
      act(() => void placeBeatAtEnd(editor, ID, target));
      const second = saveScene(ID).catch(() => undefined);
      closeWithoutSaving();
      view.unmount();
      await finish();
      await second;
      await flush().catch(() => undefined);
      const places = [
        ...placedInDb().map(([id]) => id),
        ...beatsInDb().map(({ id }: UnplacedBeat) => id),
      ].filter((id) => id === target.id);
      expect(places).toHaveLength(1);
      expect(beatsInDb()).toEqual(current());
    },
  );

  it.each(edits)(
    "手動の保存の途中に%sの保存が後ろに並んだまま保存せずに閉じると、両方の結果が決まった後に DB にある本文と列を、開き直しても保つ",
    async (what) => {
      const change = edit(what);
      const view = render(pane(mode));
      await editable(view.container);
      const editor = editorIn(view.container);
      append(editor, " more");
      const finish = await holdBodySave("成功", () => saveDocument(key));
      act(() => void change(editor));
      const queued = flushAllAutoSaves().catch(() => undefined);
      // 後ろの保存が列に並ぶまで進める。
      await act(async () => {});
      closeWithoutSaving();
      view.unmount();
      await finish();
      await act(() => queued);
      const again = render(pane(mode));
      await editable(again.container);
      await loaded();
      const stored = rowInDb();
      const ids = stored
        .flat()
        .map((beat) => ("id" in beat ? beat.id : beat[0]));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toEqual(
        expect.arrayContaining([
          "saved",
          ...(what === "本文から外したビート" ? [inBody.id] : []),
          ...(what === "本文に置いたビート" ? [second.id] : []),
        ]),
      );
      await flush();
      expect(rowInDb()).toEqual(stored);
      expect(current()).toEqual(stored[1]);
      expect(dirty()).toBe(false);
    },
  );

  it.each(edits)(
    "%sを保存できずに離れ、全部を保存せずに閉じると選んだ場面は、開き直すと DB の本文と列を出す",
    async (what) => {
      const change = edit(what);
      const before = rowInDb();
      await leaveUnsaved(change);
      act(() => discardCloseDrafts());
      const view = render(pane(mode));
      await editable(view.container);
      await loaded();
      await flush();
      expect(rowInDb()).toEqual(before);
      expect(current()).toEqual(before[1]);
    },
  );

  it.each(edits)(
    "%sがあり、全部を保存せずに閉じると選んだ後も開いている画面は、外の書込みで読み直すと DB の本文と列を出す",
    async (what) => {
      const change = edit(what);
      const before = rowInDb();
      const view = render(pane(mode));
      await editable(view.container);
      act(() => void change(editorIn(view.container)));
      act(() => discardCloseDrafts());
      db.outsideWrite({ content: db.row.content.replace("old", "new") });
      reload();
      await waitFor(() =>
        expect(editorIn(view.container).state.doc.textContent).toContain("new"),
      );
      await editable(view.container);
      await loaded();
      await flush();
      expect(rowInDb()).toEqual(before);
      expect(current()).toEqual(before[1]);
    },
  );

  it.each(edits)(
    "%sの保存の途中に別のビートも本文に置き、全部を保存せずに閉じると選んだ後も開いている画面は、外の書込みで読み直すと DB の本文と列を出す",
    async (what) => {
      const change = edit(what);
      const view = render(pane(mode));
      await editable(view.container);
      const editor = editorIn(view.container);
      act(() => void change(editor));
      const finish = await holdBodySave("成功");
      act(() => void placeBeatAtEnd(editor, ID, current()[0]));
      act(() => discardCloseDrafts());
      await finish();
      const stored = rowInDb();
      db.outsideWrite({ content: db.row.content.replace("old", "new") });
      reload();
      await waitFor(() =>
        expect(editorIn(view.container).state.doc.textContent).toContain("new"),
      );
      await editable(view.container);
      await loaded();
      await flush();
      expect(rowInDb()).toEqual(stored);
      expect(current()).toEqual(stored[1]);
    },
  );

  it("外で本文から列へ移されたビートは、「保持」の後も列にある", async () => {
    db.row.content = withBeat(inBody);
    await leaveUnsaved(() => typeBeat("before"));
    typeBeat("typed");
    db.outsideWrite({
      content: doc("old body"),
      unplacedBeatsDoc: JSON.stringify([saved, inBody]),
    });
    await reopen();
    fireEvent.click(await screen.findByTestId("external-edit-keep"));
    if (mode === "central")
      fireEvent.click(
        await screen.findByText(i18next.t("externalWrite.merge.apply")),
      );
    await waitFor(() =>
      expect(useExternalWriteStore.getState().conflicts).toEqual([]),
    );
    await flush().catch(() => undefined);
    expect(placedInDb()).toEqual([]);
    expect(beatsInDb()).toEqual([row("typed"), inBody]);
  });

  it("変換中の欄のビートは、別の欄が外れても、確定するまで番号が同じ", async () => {
    const also = { ...inBody, id: "in-body-2" };
    const body = JSON.parse(withBeat(inBody));
    body.content.push(JSON.parse(withBeat(also)).content.at(-1));
    db.row.content = JSON.stringify(body);
    await leaveUnsaved((editor) => {
      unplaceBeat(editor, inBody.id, ID);
      unplaceBeat(editor, also.id, ID);
    });
    const fields = header();
    const compose = (phase: "start" | "end") =>
      act(() => {
        const field = [
          ...fields.container.querySelectorAll(".ProseMirror"),
        ].find(({ textContent }) => textContent === "typed");
        field!.dispatchEvent(new Event(`composition${phase}`));
      });
    await reopen(() => {
      typeBeat("typed", inBody.id);
      compose("start");
    });
    const typed = { ...inBody, content: row("typed").content };
    expect(current()).toEqual([saved, typed]);
    compose("end");
    await waitFor(() => expect(current()[1].id).not.toBe(inBody.id));
    expect(current()).toEqual([saved, { ...typed, id: current()[1].id }]);
  });

  it.each(moves.map(([what]) => what))(
    "引用の中の%sも、開き直して保存した後に 1 か所にある",
    async (what) => {
      const quote = (...beats: UnplacedBeat[]) =>
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "blockquote",
              content: [
                ...JSON.parse(doc("old body")).content,
                ...beats.map(({ content, ...attrs }) => ({
                  type: "sceneBeat",
                  attrs,
                  content,
                })),
              ],
            },
          ],
        });
      const placing = what === "本文に置いたビート";
      db.row.content = placing ? quote() : quote(inBody);
      if (placing) db.row.unplacedBeatsDoc = JSON.stringify([saved, second]);
      await leaveUnsaved((editor) => {
        if (!placing) return void unplaceBeat(editor, inBody.id, ID);
        editor.commands.setContent(JSON.parse(quote(second)));
        store().removeBeat(ID, second.id);
      });
      typeBeat("typed");
      await reopen();
      await flush().catch(() => undefined);
      expect(db.row.content.includes(`"id":"${inBody.id}"`)).toBe(!placing);
      expect(db.row.content.includes(`"id":"${second.id}"`)).toBe(false);
      expect(beatsInDb()).toEqual(
        placing ? [row("typed"), second] : [row("typed")],
      );
    },
  );

  it.each(["本文から外したビート", "打った字"])(
    "%sがある下書きは、Linear で開き直した後の保存のやり直しで書かず、下書きが持つ",
    async (what) => {
      db.row.content = withBeat(inBody);
      const view = render(pane(mode));
      await editable(view.container);
      if (what === "打った字") typeBeat("typed");
      else act(() => void unplaceBeat(editorIn(view.container), "in-body", ID));
      const list = current();
      db.beforeBodySave.mockReturnValueOnce("save failed");
      view.unmount();
      await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
      const linear = render(pane("linear"));
      await editable(linear.container);
      await loaded();
      await flush().catch(() => undefined);
      expect(beatsInDb()).toEqual([saved]);
      expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
      expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
      expect(collectEditorRecoveryDrafts()).toContainEqual(
        expect.objectContaining({ unplacedBeats: list }),
      );
    },
  );

  /** ビートを本文から外した保存が失敗した場面を、Linear で開き直す。 */
  async function reopenInLinear() {
    db.row.content = withBeat(inBody);
    const view = render(pane(mode));
    await editable(view.container);
    act(() => void unplaceBeat(editorIn(view.container), inBody.id, ID));
    db.beforeBodySave.mockReturnValueOnce("save failed");
    view.unmount();
    await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
    const linear = render(pane("linear"));
    await editable(linear.container);
    await loaded();
    await expect(flush()).rejects.toThrow();
    return linear;
  }

  it("止めた保存の下書きは、中央で「戻す」を選ぶと、本文と列の組で保存する", async () => {
    const linear = await reopenInLinear();
    linear.unmount();
    const view = render(pane("central"));
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.restoreDraft")),
    );
    await ready(view.container);
    await flush();
    expect(placedInDb()).toEqual([]);
    expect(beatsInDb()).toEqual([saved, inBody]);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
    expect(collectEditorRecoveryDrafts()).toEqual([]);
  });

  it.each(["Linear を閉じて", "Linear を開いたまま"])(
    "終了の「再試行」で書けない時も、終了をやめ、%s中央で「戻す」を選んで保存すると、終了できる",
    async (how) => {
      onTestFinished(_resetQuiescenceLeasesForTests);
      // 作品を開いた時と同じく、本文から外した字をゴミ箱が受け取れる状態にする。
      useTrashBinStore.setState({ activeProjectId: projectId });
      onTestFinished(() =>
        useTrashBinStore.setState(useTrashBinStore.getInitialState(), true),
      );
      const linear = await reopenInLinear();
      const close = vi.fn(async (_control?: CloseControl) => {});
      const onFailure = vi.fn();
      const controller = createCloseQuiescenceController({
        hasImmediateVeto: () => false,
        flush: flushStrictQuiescence,
        close,
        capture: captureCloseDrafts,
        discard: discardCloseDrafts,
        onFailure,
      });
      onTestFinished(() => act(() => controller.cancel()));
      const requestClose = (requestId: number) => {
        for (const phase of ["request", "continue"] as const) {
          controller.handleCloseRequest({
            request: { requestId, phase },
            preventDefault: noop,
          });
        }
      };
      const failed = (times: number) =>
        vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(times));
      await act(async () => {
        requestClose(1);
        await failed(1);
        controller.retry();
        await failed(2);
        controller.cancel();
      });
      expect(close.mock.calls).toEqual([[{ requestId: 1, phase: "cancel" }]]);
      expect(db.row.content).toBe(withBeat(inBody));
      expect(collectEditorRecoveryDrafts()).toHaveLength(1);

      if (how === "Linear を閉じて") linear.unmount();
      const view = render(pane("central"));
      fireEvent.click(
        await screen.findByText(i18next.t("sceneLoad.restoreDraft")),
      );
      await ready(view.container);
      await flush();
      expect(placedInDb()).toEqual([]);
      expect(beatsInDb()).toEqual([saved, inBody]);
      expect(current()).toEqual([saved, inBody]);
      expect(collectEditorRecoveryDrafts()).toEqual([]);

      close.mockClear();
      await act(async () => {
        requestClose(2);
        await vi.waitFor(() => expect(close).toHaveBeenCalled());
      });
      expect(close).toHaveBeenCalledWith({
        requestId: 2,
        phase: "continue",
        discard: false,
      });
      expect(onFailure).toHaveBeenCalledTimes(2);
    },
  );

  it("止めた保存は、保存せずに閉じるを選ぶと書かず、次に開くと DB の内容を出す", async () => {
    const linear = await reopenInLinear();
    const writes = db.bodyWrites().length;
    act(() => discardCloseDrafts());
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
    expect(collectEditorRecoveryDrafts()).toEqual([]);
    linear.unmount();
    const view = render(pane(mode));
    await editable(view.container);
    await loaded();
    await flush();
    expect(db.bodyWrites()).toHaveLength(writes);
    expect(current()).toEqual([saved]);
    expect(placedInDb()).toEqual([[inBody.id, "in body"]]);
  });

  it("本文だけを変えた下書きは、開き直した後も保存をやり直して書く", async () => {
    const view = render(pane("linear"));
    await editable(view.container);
    append(editorIn(view.container), " typed");
    db.beforeBodySave.mockReturnValueOnce("save failed");
    view.unmount();
    await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
    const linear = render(pane("linear"));
    // 下書きの帯で「戻す」を選ぶと、本文の下書きを今の版で保存し直す。
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.restoreDraft"), undefined, {
        timeout: 8000,
      }),
    );
    await editable(linear.container);
    await loaded();
    await flush();
    expect(docText(db.row.content)).toBe("old body typed");
    expect(beatsInDb()).toEqual([saved]);
  });
});

describe.each(modes)(
  "%s: 読んでいる間に未配置の欄で打った字と、外の変更",
  (mode) => {
    const row = (text: string): UnplacedBeat => ({
      ...saved,
      content: [{ type: "text", text }],
    });
    const outside = [row("outside")];
    const typeBeat = (text: string) =>
      act(() =>
        store().updateBeat(ID, saved.id, { content: row(text).content }),
      );
    const bands = () =>
      screen.queryAllByTestId("external-edit-conflict").length;
    const writeOutside = () =>
      db.outsideWrite({ unplacedBeatsDoc: JSON.stringify(outside) });
    const loaded = () =>
      waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));
    // 競合が届くたびに替わる。帯が前からある時も、読み直しが帯を出した事を見分ける。
    const arrival = () =>
      externalEditConflictArrival(externalDocumentStateKey(key));

    async function open(target: Mode = mode) {
      const view = render(pane(target));
      // 通しは下書きの帯を出す。この試験は下書きを残して DB の列を出す「保存済みを開く」を選ぶ。
      await waitFor(() => {
        if (
          view.container.querySelector('[data-editor-input-authority="linear"]')
        ) {
          const band = screen.queryByText(i18next.t("sceneLoad.openSavedBody"));
          if (band) fireEvent.click(band);
        }
        expect(editorIn(view.container).isEditable).toBe(true);
      });
      await ready(view.container);
      return view;
    }

    function pushBand() {
      act(() =>
        useExternalWriteStore.getState().pushConflict({
          documentKey: key,
          sceneId: ID,
          domain: "tree",
          opType: "node.update",
          entityId: ID,
        }),
      );
    }

    /** 次の本文の読込みを 1 回だけ失敗させる。 */
    function failRead() {
      const inner = window.grimodex!;
      let failed = false;
      vi.stubGlobal("grimodex", {
        ...inner,
        invoke: async (command: string, args?: Record<string, unknown>) => {
          const sql = String(args?.sql);
          if (
            !failed &&
            command === "db_execute" &&
            sql.includes('from "tree_nodes"') &&
            sql.includes('"content"')
          ) {
            failed = true;
            throw new Error("read failed");
          }
          return inner.invoke(command, args);
        },
      });
      return () => waitFor(() => expect(failed).toBe(true));
    }

    /** 帯が 1 本あり、予約を流しても、打った字も DB の列も置き換わっていない。 */
    async function expectBothKept(typed: string, inDb = outside) {
      expect(bands()).toBe(1);
      expect(current()).toEqual([row(typed)]);
      await flush().catch(() => undefined);
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(inDb);
      expect(current()).toEqual([row(typed)]);
    }

    // 列の読み直しと、本文の側の読込みは並んで進む。どちらが先に終わっても同じになる事を見る。
    it.each(["列の読み直し", "本文の側の読込み"])(
      "%sが先に終わっても、帯を 1 本残し、外の変更も打った字も置き換えない",
      async (first) => {
        const view = await open();
        writeOutside();
        const read = holdSelect();
        const spans =
          first === "列の読み直し" ? holdSelect("authorship_spans") : null;
        reload();
        await read.held();
        typeBeat("typed");
        const again = spans ? null : holdSelect();
        await read.release();
        if (spans) {
          await spans.held();
          await waitFor(() => expect(arrival()).toBeDefined());
          await spans.release();
        } else {
          await again!.held();
          await waitFor(() =>
            expect(editorIn(view.container).isEditable).toBe(true),
          );
          await again!.release();
        }
        await loaded();
        await ready(view.container);
        await expectBothKept("typed");

        fireEvent.click(screen.getByTestId("external-edit-keep"));
        if (mode === "central") {
          fireEvent.click(
            await screen.findByText(i18next.t("externalWrite.merge.useMine")),
          );
          fireEvent.click(
            screen.getByText(i18next.t("externalWrite.merge.apply")),
          );
        }
        await waitFor(() => expect(bands()).toBe(0));
        await flush();
        expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([row("typed")]);
      },
    );

    it("帯の「再読み込み」を押した後に打った字は残し、あとから出た帯を読込みの終わりに外さない", async () => {
      const view = await open();
      writeOutside();
      typeBeat("before");
      pushBand();
      const pressed = arrival();
      const read = holdSelect();
      // 中央は、押した後の打鍵を見つけると読込みをやめて今の画面を保つ。Linear は読込みを続けるので、
      // 列の読み直しが先に終わる順に固定する。
      const spans = mode === "linear" ? holdSelect("authorship_spans") : null;
      fireEvent.click(screen.getByTestId("external-edit-reload"));
      await read.held();
      typeBeat("after");
      await read.release();
      await spans?.held();
      await waitFor(() => expect(arrival()).not.toBe(pressed));
      await spans?.release();
      await loaded();
      await ready(view.container);
      await expectBothKept("after");
    });

    it("列の読み直しが失敗したら、打った字を書く前に帯で選ばせる", async () => {
      const view = await open();
      writeOutside();
      const read = holdSelect();
      reload();
      await read.held();
      typeBeat("typed");
      const failed = failRead();
      await read.release();
      await failed();
      await loaded();
      await ready(view.container);
      await expectBothKept("typed");
    });

    it("帯の「再読み込み」が失敗したら、打った字を置き換えてよい印を残さない", async () => {
      await open();
      typeBeat("typed");
      pushBand();
      const failed = failRead();
      fireEvent.click(screen.getByTestId("external-edit-reload"));
      await failed();
      await loaded();
      expect(current()).toEqual([row("typed")]);
      expect(isBeatDiscardAllowed(ID)).toBe(false);
    });

    it("「保持」を選んだら、前に選んだ「再読み込み」の印を残さない", async () => {
      await open();
      typeBeat("typed");
      pushBand();
      allowBeatDiscard(ID);
      fireEvent.click(screen.getByTestId("external-edit-keep"));
      await waitFor(() => expect(bands()).toBe(0));
      expect(isBeatDiscardAllowed(ID)).toBe(false);
    });

    it("同じ場面のもう 1 つの画面の読込みが先に失敗しても、「再読み込み」を選んだ列に欄が追いつける", async () => {
      await open();
      await open(mode === "central" ? "linear" : "central");
      writeOutside();
      typeBeat("typed");
      pushBand();
      const typed = unplacedBeatEditRevision(current()[0].content);
      const read = holdSelect();
      const failed = failRead();
      fireEvent.click(screen.getAllByTestId("external-edit-reload")[0]);
      await failed();
      await read.held();
      // 失敗した側の読込みが終わるまで待つ。
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      await read.release();
      await loaded();
      expect(current()).toEqual(outside);
      // 欄は、自分が見た後の順番の内容にだけ追いつく。
      expect(unplacedBeatEditRevision(current()[0].content)).toBeGreaterThan(
        typed,
      );
    });

    /** 打った字が未保存の印を持ち、次の保存で DB に入る。 */
    async function expectTypedSaved(typed: string, panes: 1 | 2 = 1) {
      expect(bands()).toBe(0);
      expect(current()).toEqual([row(typed)]);
      expect(dirty()).toBe(true);
      // 2 つの画面が同じ列を持つ時は、先に書いた方の字が DB に入る。
      if (panes === 2) await flush().catch(() => undefined);
      else await flush();
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([row(typed)]);
      expect(current()).toEqual([row(typed)]);
    }
    const notify = () =>
      act(() => {
        notifySameRendererDocumentWrite(
          key,
          { domain: "tree", opType: "test" },
          { inlineAiPending: false },
        );
      });

    describe("読込みは、始まる前に打った字も照合する", () => {
      it("打った後に次の外の変更で読込みをやり直しても、帯で選ばせる", async () => {
        const view = await open();
        writeOutside();
        const read = holdSelect();
        reload();
        await read.held();
        typeBeat("typed");
        const second = [row("outside 2")];
        db.outsideWrite({ unplacedBeatsDoc: JSON.stringify(second) });
        notify();
        await read.release();
        await loaded();
        await ready(view.container);
        await expectBothKept("typed", second);

        fireEvent.click(screen.getByTestId("external-edit-reload"));
        await waitFor(() => expect(current()).toEqual(second));
        await waitFor(() => expect(bands()).toBe(0));
      });

      it("外の変更が本文だけなら、やり直しの後も打った字を持ち、次の保存で書く", async () => {
        const view = await open();
        db.outsideWrite({ content: doc("outside") });
        const read = holdSelect();
        reload();
        await read.held();
        typeBeat("typed");
        db.outsideWrite({ content: doc("outside 2") });
        notify();
        await read.release();
        await loaded();
        await ready(view.container, "outside 2");
        await expectTypedSaved("typed");
        expect(docText(db.row.content)).toBe("outside 2");
      });

      it("帯が出ている間に同じ場面をもう 1 つの画面で開いても、帯と打った字を保つ", async () => {
        await open("central");
        typeBeat("typed");
        writeOutside();
        notify();
        await waitFor(() => expect(bands()).toBe(1));
        await open();
        await loaded();
        expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
        expect(current()).toEqual([row("typed")]);
        await flush().catch(() => undefined);
        expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(outside);
        expect(current()).toEqual([row("typed")]);
      });

      it("打った直後に同じ場面をもう 1 つの画面で開いても、打った字を保存する", async () => {
        await open("central");
        typeBeat("typed");
        await open();
        await loaded();
        await expectTypedSaved("typed", 2);
      });

      it("列を読み終えた後、読込みが終わる前に打った字にも未保存の印を付ける", async () => {
        const view = await open();
        const spans = holdSelect("authorship_spans");
        reload();
        await spans.held();
        await waitFor(() => expect(current()).toEqual([saved]));
        typeBeat("typed");
        await spans.release();
        await loaded();
        await ready(view.container);
        expect(dirty()).toBe(true);
        writeOutside();
        notify();
        await expectBothKept("typed");
      });

      it("Grid の書込みの途中に読込みが終わっても、画面を未保存にしない", async () => {
        const view = await open();
        const spans = holdSelect("authorship_spans");
        reload();
        await spans.held();
        await waitFor(() => expect(current()).toEqual([saved]));
        const { wait, release } = gate();
        const save = treeApi.saveSceneBeatsOnly;
        const write = vi
          .spyOn(treeApi, "saveSceneBeatsOnly")
          .mockImplementationOnce(async (...args) => {
            await wait;
            return save(...args);
          });
        let grid!: Promise<unknown>;
        act(() => {
          grid = addUnplacedBeatFromGrid(ID, "grid");
        });
        await waitFor(() => expect(write).toHaveBeenCalledOnce());
        await spans.release();
        await ready(view.container);
        await loaded();
        expect(current()).toHaveLength(2);
        expect(dirty()).toBe(false);
        release();
        await act(async () => {
          await grid;
        });
        expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(current());
        expect(dirty()).toBe(false);
      });

      it.runIf(mode === "linear")(
        "保存できずに離れた場面を開き直すと DB の列を出し、打った字は書き出せる下書きが持つ",
        async () => {
          const view = await open();
          typeBeat("typed");
          db.beforeBodySave.mockReturnValueOnce("save failed");
          view.unmount();
          await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
          await open();
          await loaded();
          expect(current()).toEqual([saved]);
          expect(collectEditorRecoveryDrafts()).toContainEqual(
            expect.objectContaining({ unplacedBeats: [row("typed")] }),
          );
        },
      );

      it("保存せずに閉じた字は、開き直した時に DB の列で置き換える", async () => {
        const view = await open();
        typeBeat("typed");
        act(() => {
          if (mode === "central") discardDocumentInGroup(ID, 0);
          else discardRegisteredDocumentDrafts(key);
        });
        view.unmount();
        expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([saved]);
        await open();
        await loaded();
        expect(current()).toEqual([saved]);
        expect(dirty()).toBe(false);
      });

      const closeWithoutSaving = (view: { unmount: () => void }) => {
        act(() => {
          if (mode === "central") discardDocumentInGroup(ID, 0);
          else discardRegisteredDocumentDrafts(key);
        });
        view.unmount();
      };

      it("保存せずに閉じた後の読込みが失敗しても、次に開いた時は DB の列を出す", async () => {
        const view = await open();
        typeBeat("typed");
        closeWithoutSaving(view);
        const failed = failRead();
        const broken = render(pane(mode));
        await failed();
        await loaded();
        broken.unmount();
        await open();
        await loaded();
        expect(current()).toEqual([saved]);
        expect(dirty()).toBe(false);
      });

      it.each(["別のビートへ打つ", "生成の行が増える"])(
        "保存せずに閉じた後に%sと、その分だけを持ち、捨てた編集は持たない",
        async (what) => {
          const second = { ...row("second"), id: "second" };
          const third = { ...row("third"), id: "third" };
          db.row.unplacedBeatsDoc = JSON.stringify([saved, second, third]);
          const view = await open();
          typeBeat("discarded");
          act(() => store().removeBeat(ID, third.id));
          act(() => store().addBeat(ID, { ...row("discarded"), id: "added" }));
          closeWithoutSaving(view);
          const later = row("later");
          const generatedRow = { ...later, id: "generated" };
          act(() =>
            what === "別のビートへ打つ"
              ? store().updateBeat(ID, second.id, { content: later.content })
              : store().addBeat(ID, generatedRow),
          );
          const expected =
            what === "別のビートへ打つ"
              ? [saved, { ...second, content: later.content }, third]
              : [saved, second, third, generatedRow];
          await open();
          await loaded();
          expect(current()).toEqual(expected);
          await flush();
          expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(expected);
        },
      );

      it("保存せずに閉じた後に Grid で足しても、捨てた字を書かない", async () => {
        const view = await open();
        typeBeat("discarded");
        closeWithoutSaving(view);
        await act(() => addUnplacedBeatFromGrid(ID, "grid"));
        expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([
          saved,
          expect.objectContaining({
            content: [{ type: "text", text: "grid" }],
          }),
        ]);
      });

      it("保存せずに閉じた後に同じビートへ打った字は、開き直しても持ち、保存する", async () => {
        const view = await open();
        typeBeat("typed");
        closeWithoutSaving(view);
        typeBeat("typed again");
        await open();
        await loaded();
        await expectTypedSaved("typed again");
      });

      it.runIf(mode === "central")(
        "保存せずに閉じ、同じ画面に種類の違う文書を出した後も、開き直すと DB の列を出す",
        async () => {
          const file = { ...other, sourceUri: "external-root://root/o.md" };
          useTreeStore.setState({ projectId, nodes: [scene, file] });
          const load = treeApi.loadSceneFull;
          vi.spyOn(treeApi, "loadSceneFull").mockImplementation(
            async (id, ...rest) =>
              id === file.id
                ? ({
                    ...db.row,
                    id,
                    content: doc("other body"),
                    unplacedBeatsDoc: "[]",
                  } as unknown as Awaited<ReturnType<typeof load>>)
                : load(id, ...rest),
          );
          const view = await open();
          typeBeat("typed");
          act(() => {
            discardDocumentInGroup(ID, 0);
            view.rerender(pane("central", file));
          });
          await waitFor(() => expect(hasRetiringSave(key)).toBe(false));
          await ready(view.container, "other body");
          view.rerender(pane("central"));
          await ready(view.container);
          await loaded();
          expect(current()).toEqual([saved]);
          expect(dirty()).toBe(false);
        },
      );

      it.each(["成功", "失敗"])(
        "読込みの終わりに Grid が書いていても、打った字に未保存の印を付ける（Grid の%s）",
        async (result) => {
          const view = await open();
          const spans = holdSelect("authorship_spans");
          reload();
          await spans.held();
          await waitFor(() => expect(current()).toEqual([saved]));
          const { wait, release } = gate();
          const save = treeApi.saveSceneBeatsOnly;
          const write = vi
            .spyOn(treeApi, "saveSceneBeatsOnly")
            .mockImplementationOnce(async (...args) => {
              await wait;
              if (result === "失敗") throw new Error("disk full");
              return save(...args);
            });
          let grid!: Promise<unknown>;
          act(() => {
            grid = addUnplacedBeatFromGrid(ID, "grid").catch(() => undefined);
          });
          await waitFor(() => expect(write).toHaveBeenCalledOnce());
          typeBeat("typed");
          await spans.release();
          await ready(view.container);
          await loaded();
          release();
          await act(async () => {
            await grid;
          });
          await waitFor(() => expect(dirty()).toBe(true));
          await flush();
          expect(current()[0]).toEqual(row("typed"));
          expect(current()).toHaveLength(result === "成功" ? 2 : 1);
          expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(current());
        },
      );

      it("外部ファイルの取り込みを選ぶと、本文と一緒に DB の列を出す", async () => {
        const sourceUri = "external-root://root/s.md";
        const node = { ...scene, sourceUri };
        useTreeStore.setState({ nodes: [node] });
        db = installSceneStorage(node, JSON.stringify([saved]));
        const fileKey = { kind: "tree", id: ID, storage: "file" } as const;
        vi.spyOn(mountApi, "readExternalFile").mockResolvedValue("incoming");
        vi.spyOn(mountApi, "writeExternalFile").mockResolvedValue(
          "2026-05-24T12:00:00.000Z",
        );
        vi.spyOn(treeApi, "updateNode").mockResolvedValue(undefined);
        vi.spyOn(treeApi, "saveSceneContent").mockImplementation(
          async (_id, payload) => {
            const content =
              typeof payload === "string" ? payload : payload.content;
            db.outsideWrite({ content });
            return {
              placedBeatPreview: null,
              contentVersion: db.row.version,
              contentUpdatedAt: db.row.updatedAt,
            };
          },
        );
        onTestFinished(() => {
          _resetWriteBackTimers();
          forgetDiskContents();
          useExternalRootStore.setState({ conflicts: [] });
        });
        const view = render(pane(mode, node));
        await ready(view.container);
        typeBeat("typed");
        useExternalRootStore.getState().enqueueConflict({
          sceneId: ID,
          rootId: "root",
          relPath: "s.md",
          incomingContent: "incoming",
          incomingMtime: "2026-05-24T12:00:00.000Z",
        });
        await act(() => resolveReloadConflict("reload"));
        await ready(view.container, "incoming");
        await loaded();
        expect(current()).toEqual([saved]);
        expect(useEditorSessionStore.getState().isDocumentDirty(fileKey)).toBe(
          false,
        );
      });

      it("片方の画面を保存せずに閉じても、もう片方の画面で未保存の字は開き直しで置き換えない", async () => {
        await open(mode);
        const closing = render(pane("central", scene, 1));
        await ready(closing.container);
        typeBeat("typed");
        act(() => discardDocumentInGroup(ID, 1));
        closing.unmount();
        const again = render(pane("central", scene, 1));
        await ready(again.container);
        await loaded();
        await expectTypedSaved("typed", 2);
      });
    });
  },
);

it("central: 前の読込みが失敗した後の読み直しでも、列の読み直しが出した帯を残す", async () => {
  const view = render(pane("central"));
  await ready(view.container);
  const inner = window.grimodex!;
  vi.stubGlobal("grimodex", {
    ...inner,
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (
        command === "db_execute" &&
        String(args?.sql).includes('from "tree_nodes"')
      )
        throw new Error("read failed");
      return inner.invoke(command, args);
    },
  });
  reload();
  await waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));
  vi.stubGlobal("grimodex", inner);
  const outside = { ...saved, content: [{ type: "text", text: "outside" }] };
  db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([outside]) });
  const read = holdSelect();
  const spans = holdSelect("authorship_spans");
  reload();
  await read.held();
  const typed = { ...saved, content: [{ type: "text", text: "typed" }] };
  act(() => store().updateBeat(ID, saved.id, { content: typed.content }));
  await read.release();
  // 列の読み直しが先に終わる順に固定する。
  await spans.held();
  await waitFor(() =>
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1),
  );
  await spans.release();
  await ready(view.container);
  await waitFor(() => expect(isUnplacedBeatLoading(ID)).toBe(false));
  expect(screen.getAllByTestId("external-edit-conflict")).toHaveLength(1);
  await flush().catch(() => undefined);
  expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([outside]);
  expect(current()).toEqual([typed]);
});

it("central: ノートの下書きはビートの組がなくても本文だけを戻せる", async () => {
  const note = { ...scene, nodeType: "note" as const };
  useTreeStore.setState({ nodes: [note, other] });
  retainEditorRecoveryDraft(
    key,
    createEditorInstanceId(),
    { plainText: "draft", prosemirror: JSON.parse(doc("draft")) },
    { scope: draftScope(projectId), version: db.row.version },
  );
  const view = render(pane("central", note));
  fireEvent.click(await screen.findByText(i18next.t("sceneLoad.restoreDraft")));
  await ready(view.container, "draft");
  expect(current()).toEqual([saved]);
  await flush();
  expect(docText(db.row.content)).toBe("draft");
  expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([saved]);
});

describe("central: 保持の下書きの「戻す」は、読んだ一覧と揃う時だけ出し、本文と組で戻す", () => {
  const extra: UnplacedBeat = {
    id: "extra",
    beatType: "free",
    pov: null,
    collapsed: false,
    content: [{ type: "text", text: "extra" }],
  };
  // 退避の時点で、この窓が読んだ DB の列は [saved]。下書きの本文に置いた分を外した置き場は []。
  const readDoc = beatDocOfList([saved]);
  const pairedList: UnplacedBeat[] = [];

  function retainDraft(
    beats: { readDoc: string; list: UnplacedBeat[] } | null,
  ) {
    retainEditorRecoveryDraft(
      key,
      createEditorInstanceId(),
      { plainText: "draft", prosemirror: JSON.parse(doc("draft")) },
      { scope: draftScope(projectId), version: 0, beats },
    );
  }

  function exportable() {
    return collectEditorRecoveryDrafts().map((draft) => draft.plainText);
  }

  // 次の本文の読込み（読み直し）だけを失敗させる。それ以外の応答は通す。
  function failNextContentSelect() {
    const inner = window.grimodex!;
    let failed = false;
    vi.stubGlobal("grimodex", {
      ...inner,
      invoke: async (command: string, args?: Record<string, unknown>) => {
        const sql = String(args?.sql);
        if (
          !failed &&
          command === "db_execute" &&
          sql.includes(`from "tree_nodes"`) &&
          sql.includes(`"content"`)
        ) {
          failed = true;
          throw new Error("reread failed");
        }
        return inner.invoke(command, args);
      },
    });
    return () => failed;
  }

  it("(i) 版も一覧も読んだ時と同じなら「戻す」を出し、本文と置き場の列を組で戻して保存する", async () => {
    retainDraft({ readDoc, list: pairedList });
    const view = render(pane("central"));
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.restoreDraft")),
    );
    await ready(view.container, "draft");
    expect(current()).toEqual(pairedList);
    append(editorIn(view.container), "x");
    await flush();
    expect(docText(db.row.content)).toBe("draftx");
    expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(pairedList);
    expect(db.row.version).toBe(1);
  });

  it("(iii) 一覧は同じでも版が進んでいれば「戻す」は出るが、保存は版の競合で止まり、DB の本文を黙って消さない", async () => {
    db.row.content = doc("outside body");
    db.row.version = 1;
    retainDraft({ readDoc, list: pairedList });
    const view = render(pane("central"));
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.restoreDraft")),
    );
    await ready(view.container, "draft");
    append(editorIn(view.container), "x");
    // 版の競合で保存は止まり、flush はその通知を返す（DB は変えない）。
    await flush().catch(() => undefined);
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    expect(docText(db.row.content)).toBe("outside body");
    expect(db.row.version).toBe(1);
    expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([saved]);
  });

  it.each([
    {
      case: "(ii) 版は同じでも一覧が違う",
      version: 0,
      body: "old body",
      list: [saved, extra],
    },
    {
      case: "(iv) 版も一覧も違う",
      version: 1,
      body: "outside body",
      list: [saved, extra],
    },
  ])(
    "$case なら「戻す」を出さず、保存済みを開き、下書きは書き出せる形で残す",
    async ({ version, body, list }) => {
      db.row.version = version;
      db.row.content = doc(body);
      db.row.unplacedBeatsDoc = JSON.stringify(list);
      retainDraft({ readDoc, list: pairedList });
      const view = render(pane("central"));
      await screen.findByText(i18next.t("sceneLoad.openSavedBody"));
      expect(
        screen.queryByText(i18next.t("sceneLoad.restoreDraft")),
      ).toBeNull();
      fireEvent.click(screen.getByText(i18next.t("sceneLoad.openSavedBody")));
      await ready(view.container, body);
      await flush();
      expect(db.bodyWrites()).toHaveLength(0);
      expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(list);
      expect(exportable()).toContain("draft");
    },
  );

  it("基点の無い下書き（照合できない）は、版と一覧が同じでも「戻す」を出さない", async () => {
    retainDraft(null);
    const view = render(pane("central"));
    await screen.findByText(i18next.t("sceneLoad.openSavedBody"));
    expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.openSavedBody")));
    await ready(view.container, "old body");
    expect(exportable()).toContain("draft");
  });

  it("組の基点は、読んだ列があるときだけ作る", async () => {
    expect(retainedBeatsOf(ID, pairedList)).toBeNull();
    const view = render(pane("central"));
    await ready(view.container);
    expect(retainedBeatsOf(ID, current())).toEqual({
      readDoc,
      list: [saved],
    });
    view.unmount();
  });

  it("選ぶ画面の前に読込みで残した生成の行は、戻しても残り、本文に配置した行は二重にならない", async () => {
    const generated: UnplacedBeat = {
      ...extra,
      id: "generated",
      content: [{ type: "text", text: "generated" }],
    };
    useUnplacedBeatsStore.getState().addBeat(ID, generated);
    const release = keepBeatsThroughLoad([generated]);
    // 下書きの本文は saved を配置済みにしたので、組の列は空。
    retainDraft({ readDoc, list: pairedList });
    const view = render(pane("central"));
    await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
    release();
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
    await ready(view.container, "draft");
    expect(current()).toEqual([generated]);
    append(editorIn(view.container), "x");
    await flush();
    expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([generated]);
    view.unmount();
  });

  it("「戻す」で置き場を戻しても、同じ場面の購読者（linear 側の未保存の印）へは通知しない", async () => {
    retainDraft({ readDoc, list: pairedList });
    const view = render(pane("central"));
    await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
    let notified = 0;
    const unsubscribe = useUnplacedBeatsStore.getState().subscribe(ID, () => {
      notified += 1;
    });
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
    await ready(view.container, "draft");
    unsubscribe();
    expect(notified).toBe(0);
    view.unmount();
  });

  it("「戻す」を押した後に基点が変わっていたら、保存済みを黙って開かず、選ぶ画面を出し直す", async () => {
    retainDraft({ readDoc, list: pairedList });
    const view = render(pane("central"));
    await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
    // 選ぶ画面の間に、基点が別の列へ進んだ（この窓の別の読み書きの想定）。
    recordUnplacedBeatBasis(ID, 0, beatDocOfList([extra]));
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
    // やり直しの読込みが基点を読み直し、選ぶ画面を出し直す。本文は下書きに替わらない。
    await waitFor(() => expect(getUnplacedBeatBasis(ID)?.doc).toBe(readDoc));
    await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
    expect(view.container.querySelector(".tiptap")).not.toHaveTextContent(
      "draft",
    );
    view.unmount();
  });

  it("読込みの間に置き場が変わったら、読み直しが終わるまで選ぶ画面を出さず、終わってから「戻す」を判定する", async () => {
    // 前の読込みの基点は、下書きが読んだ列と同じ（DB の列は変えない）。組の列には extra を入れる。
    recordUnplacedBeatBasis(ID, db.row.version, beatDocOf([saved]));
    retainDraft({ readDoc, list: [extra] });
    const applied = vi.spyOn(sidecars, "applySceneSidecars");
    const first = holdSelect();
    const view = render(pane("central"));
    await first.held();
    // 読んでいる間に置き場が変わる（extra が入る）。読込みは採らず、読み直しへ進む。
    act(() => {
      store().addBeat(ID, extra);
    });
    // 読み直しの本文の読込みを止める。
    const again = holdSelect();
    await first.release();
    await again.held();
    // 本文の付随情報を反映し、選択画面のモジュールを読み終えるまで待つ。
    await waitFor(() => expect(applied).toHaveBeenCalled());
    await act(() => vi.dynamicImportSettled());
    // 読み直しが終わるまで、選ぶ画面を出さない（前の基点のまま判定しない）。
    expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
    expect(screen.queryByText(i18next.t("sceneLoad.openSavedBody"))).toBeNull();
    await again.release();
    await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
    await ready(view.container, "draft");
    // 読み直した列（[saved]）に組の列（[extra]）を当てる。読み直しの前の置き場（extra を含む）で判定すると、extra は消える。
    expect(current()).toEqual([extra]);
    view.unmount();
  });

  const textOf = (beat: UnplacedBeat, text: string): UnplacedBeat => ({
    ...beat,
    content: [{ type: "text", text }],
  });

  /** 前の読込みの列 [saved, extra] を置き場に持ったまま開き直し、読んでいる間に extra の欄で打つ。 */
  async function reopenTyping(outside?: UnplacedBeat[]) {
    const read = [saved, extra];
    db.row.unplacedBeatsDoc = JSON.stringify(read);
    recordUnplacedBeatBasis(ID, db.row.version, beatDocOf(read));
    store().setBeats(ID, read, "load");
    retainDraft({
      readDoc: beatDocOfList(read),
      list: [textOf(saved, "draft beat"), extra],
    });
    if (outside) db.outsideWrite({ unplacedBeatsDoc: JSON.stringify(outside) });
    const first = holdSelect();
    const view = render(pane("central"));
    await first.held();
    act(() => {
      store().updateBeat(ID, extra.id, {
        content: textOf(extra, "typed").content,
      });
    });
    await first.release();
    return view;
  }

  it("読んでいる間に未配置の欄で打った字は、下書きに戻しても残る", async () => {
    const view = await reopenTyping();
    fireEvent.click(
      await screen.findByText(i18next.t("sceneLoad.restoreDraft")),
    );
    await ready(view.container, "draft");
    const expected = [textOf(saved, "draft beat"), textOf(extra, "typed")];
    expect(current()).toEqual(expected);
    append(editorIn(view.container), "x");
    await flush();
    expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(expected);
  });

  it("読んでいる間に打ち、外の変更もあれば「戻す」を出さず、保存済みを開いても帯を 1 本残す", async () => {
    const outside = [saved, textOf(extra, "outside")];
    const view = await reopenTyping(outside);
    const open = await screen.findByText(i18next.t("sceneLoad.openSavedBody"));
    expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
    fireEvent.click(open);
    await ready(view.container, "old body");
    expect(screen.getAllByTestId("external-edit-conflict")).toHaveLength(1);
    await flush().catch(() => undefined);
    expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual(outside);
    expect(current()).toEqual([saved, textOf(extra, "typed")]);
    expect(exportable()).toContain("draft");
  });

  it("読み直しが失敗したら、前の基点が読んだ列と同じでも「戻す」を出さず、保存済みを開く", async () => {
    recordUnplacedBeatBasis(ID, db.row.version, beatDocOf([saved]));
    retainDraft({ readDoc, list: pairedList });
    const first = holdSelect();
    const view = render(pane("central"));
    await first.held();
    act(() => {
      store().addBeat(ID, extra);
    });
    const failed = failNextContentSelect();
    await first.release();
    await waitFor(() => expect(failed()).toBe(true));
    await screen.findByText(i18next.t("sceneLoad.openSavedBody"));
    expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
    fireEvent.click(screen.getByText(i18next.t("sceneLoad.openSavedBody")));
    await ready(view.container, "old body");
    expect(exportable()).toContain("draft");
    view.unmount();
  });

  it("読み直した列が配列でなければ、前の基点が読んだ列と同じでも「戻す」を出さず、保存済みを開く", async () => {
    recordUnplacedBeatBasis(ID, db.row.version, beatDocOf([saved]));
    retainDraft({ readDoc, list: pairedList });
    const first = holdSelect();
    const view = render(pane("central"));
    await first.held();
    act(() => {
      store().addBeat(ID, extra);
    });
    // 読み直しが読む列を、配列でない形にする（最初の読込みは前の列のまま）。
    db.row.unplacedBeatsDoc = "{}";
    await first.release();
    await screen.findByText(i18next.t("sceneLoad.openSavedBody"));
    expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
    view.unmount();
  });
});
