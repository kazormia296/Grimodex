// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useProjectStore } from "@/features/project/projectStore";
import { registerDeleteConfirmGate } from "@/features/tree/deleteConfirmGate";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { hasRetiringSave } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { EditorPane } from "./EditorPane";
import { LinearSceneBlock } from "./LinearSceneBlock";
import { placeBeatAtEnd } from "./beat/beatOperations";
import { listPlacedBeatsFromJson } from "./beat/listPlacedBeats";
import { clearUnplacedBeatBasis } from "./beat/unplacedBeatBasis";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import {
  announcePersistedBinding,
  collectEditorRecoveryDrafts,
  draftScope,
  hasRetainedRecoveryDraftForDocument,
  retainedDraftFor,
  saveScene,
} from "./editorSaveRegistry";
import { createEditorInstanceId } from "./document/documentKey";
import { useEditorSessionStore } from "./editorSessionStore";
import {
  append,
  doc,
  docText,
  editorIn,
  flush,
  ID,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";
import { handOffSceneVersion } from "./sceneVersionHandoff";

// 面の読込みの待ち（各 10 秒）が、CI なしの試験の上限 5 秒で切れないようにする。
vi.setConfig({ testTimeout: 60_000 });
// 混んだ機械では、面の読込みと保存の決着が既定の 1 秒に収まらない。
const slow = { timeout: 10_000 };

const scene = makeNodeData({ id: ID, status: "draft" });
const { projectId } = scene;
const path = "/linear.gdx";
const noop = () => {};
const beat = (id: string) => ({
  id,
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: id }],
});
const store = useUnplacedBeatsStore.getState;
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
  useTreeStore.setState({ projectId, nodes: [scene] });
  useExternalWriteStore.getState().clear();
  store().resetForProject();
  db = installSceneStorage(scene, "[]");
});

async function ready(container: HTMLElement, text: string) {
  await waitFor(() => {
    const editor = editorIn(container);
    expect(editor.isEditable).toBe(true);
    expect(editor.state.doc.textContent).toBe(text);
  }, slow);
  return editorIn(container);
}

async function editLinear(text = " + draft") {
  const { container, unmount } = render(
    <LinearSceneBlock
      sceneId={ID}
      scene={scene}
      isMounted
      isActive
      placeholderHeight={100}
      onHeightChange={noop}
      onFocus={noop}
    />,
  );
  // 前の下書きがあれば、選ぶ帯で「保存済みを開く」を選ぶ（下書きは残る）。
  await waitFor(() => {
    const choice = screen.queryByText(i18next.t("sceneLoad.openSavedBody"));
    if (choice) fireEvent.click(choice);
    expect(editorIn(container).isEditable).toBe(true);
  }, slow);
  const editor = await ready(container, "old body");
  append(editor, text);
  const leaveUnsaved = async () => {
    db.beforeBodySave.mockReturnValueOnce("save failed");
    unmount();
    await waitFor(
      () => expect(hasRetiringSave(treeDocumentKey(ID))).toBe(false),
      slow,
    );
    expect(docText(db.row.content)).toBe("old body");
    expect(collectEditorRecoveryDrafts()).toContainEqual(
      expect.objectContaining({ plainText: expect.stringContaining(text) }),
    );
  };
  return { editor, unmount, leaveUnsaved };
}

function openCentral() {
  return render(
    <EditorPane
      nodeId={ID}
      groupIndex={0}
      contentType="scene"
      onFocus={noop}
    />,
  );
}

const restore = () =>
  screen.findByText(i18next.t("sceneLoad.restoreDraft"), {}, slow);
const openSaved = () =>
  screen.findByText(i18next.t("sceneLoad.openSavedBody"), {}, slow);

it("linear から中央へ下書きを戻し、引き継いだ版から続きまで一度だけ保存する", async () => {
  const { leaveUnsaved } = await editLinear();
  db.outsideWrite({});
  act(() =>
    handOffSceneVersion(ID, { from: 0, to: 1, unplacedBeatsDoc: "[]" }),
  );
  await leaveUnsaved();
  const { container } = openCentral();
  await openSaved();
  expect(editorIn(container).isEditable).toBe(false);
  fireEvent.click(await restore());
  const editor = await ready(container, "old body + draft");
  expect(
    useEditorSessionStore.getState().isDocumentDirty(treeDocumentKey(ID)),
  ).toBe(true);
  append(editor, " + next");
  await flush();
  expect(db.bodyWrites().map((write) => write.baseVersion)).toEqual([1, 1]);
  expect(docText(db.row.content)).toBe("old body + draft + next");
  expect(collectEditorRecoveryDrafts()).toEqual([]);
});

it("保存済みの本文を開くと、linear の下書きは書き出し用に残り、保存済みの本文は変わらない", async () => {
  const { leaveUnsaved } = await editLinear();
  await leaveUnsaved();
  const { container } = openCentral();
  await restore();
  fireEvent.click(await openSaved());
  await ready(container, "old body");
  await expect(flush()).rejects.toThrow("AutoSave is paused");
  expect(db.bodyWrites()).toHaveLength(1);
  expect(docText(db.row.content)).toBe("old body");
  expect(collectEditorRecoveryDrafts().map((d) => d.plainText)).toEqual([
    "old body + draft",
  ]);
});

it("下書きが残る場面を削除して取り消すと、保存済みの本文のまま、下書きを選ぶ画面が出る", async () => {
  const { leaveUnsaved } = await editLinear();
  await leaveUnsaved();
  const first = openCentral();
  fireEvent.click(await openSaved());
  await ready(first.container, "old body");
  first.unmount();

  // 削除と入れ直しに答える。入れ直した行の版は、native と同じく前より大きくする。
  const { invoke } = db.bridge;
  const writes: string[] = [];
  const receipt = {
    changeEventUid: "event",
    maintenanceTransactionId: "transaction",
    undoJournalId: "journal",
  };
  db.bridge.invoke = async (command, args) => {
    if (command === "tree_node_delete") {
      writes.push(command);
      return { ok: true, value: { deletedIds: [ID], ...receipt } as never };
    }
    if (command === "tree_node_create") {
      writes.push(command);
      db.outsideWrite({ content: String(args!.payload!.content) });
      return { ok: true, value: { ...db.row, ...receipt } as never };
    }
    return invoke(command, args);
  };
  registerDeleteConfirmGate(async () => true);
  useGlobalHistoryStore.getState().clear();
  await act(async () => {
    expect(await useTreeStore.getState().deleteNode(ID)).toBe(true);
  });
  await act(() => useGlobalHistoryStore.getState().undo());
  expect(writes).toEqual(["tree_node_delete", "tree_node_create"]);

  const { container } = openCentral();
  await restore();
  expect(docText(db.row.content)).toBe("old body");
  fireEvent.click(await openSaved());
  await ready(container, "old body");
  expect(db.bodyWrites()).toHaveLength(1);
  expect(collectEditorRecoveryDrafts().map((d) => d.plainText)).toEqual([
    "old body + draft",
  ]);
}, 20_000);

it("linear を離れる時に保存できた本文は中央でそのまま開く", async () => {
  const { unmount } = await editLinear();
  unmount();
  const { container } = openCentral();
  await ready(container, "old body + draft");
  expect(db.row.version).toBe(1);
  expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
  expect(
    retainedDraftFor(treeDocumentKey(ID), draftScope(projectId)),
  ).toBeUndefined();
  expect(collectEditorRecoveryDrafts()).toEqual([]);
});

it("同じ場面に二つの下書きがあるときは新しい方を中央で戻し、先の下書きは保持する", async () => {
  const first = await editLinear(" + first");
  await first.leaveUnsaved();
  const second = await editLinear(" + second");
  await second.leaveUnsaved();
  const { container } = openCentral();
  fireEvent.click(await restore());
  await ready(container, "old body + second");
  await act(() => saveScene(ID));
  expect(docText(db.row.content)).toBe("old body + second");
  expect(collectEditorRecoveryDrafts().map((d) => d.plainText)).toEqual([
    "old body + first",
  ]);
});

it("linear の下書きは読込み時の作業場と作品に属する", async () => {
  const { leaveUnsaved } = await editLinear();
  const scope = draftScope(projectId);
  const otherProject = draftScope("other");
  setCurrentWorkspaceIdentity({ path, openRevision: 2 });
  await leaveUnsaved();
  const key = treeDocumentKey(ID);
  expect(retainedDraftFor(key, scope)?.plainText).toBe("old body + draft");
  expect(retainedDraftFor(key, scope)?.base.version).toBe(0);
  expect(hasRetainedRecoveryDraftForDocument(key)).toBe(true);
  expect(retainedDraftFor(key, otherProject)).toBeUndefined();
  expect(retainedDraftFor(key, draftScope(projectId))).toBeUndefined();
});

// 帯を出したままの読込み画面（開いた後に、帯の選択を待つ形）。
function renderLinearBlock() {
  return render(
    <LinearSceneBlock
      sceneId={ID}
      scene={scene}
      isMounted
      isActive
      placeholderHeight={100}
      onHeightChange={noop}
      onFocus={noop}
    />,
  );
}

it("帯を出している間に他の面が版を進めたら（通知あり）、戻すと版の競合の帯になり、本文は書かれない", async () => {
  const { leaveUnsaved } = await editLinear();
  await leaveUnsaved();
  renderLinearBlock();
  await waitFor(() =>
    expect(screen.getByText(i18next.t("sceneLoad.restoreDraft"))).toBeTruthy(),
  );
  // 帯を出したまま、別の面が同じ場面を保存して版が 1 に進んだ形（版の通知あり）。
  db.outsideWrite({ content: doc("outside") });
  announcePersistedBinding(
    treeDocumentKey(ID),
    createEditorInstanceId("other"),
    {
      kind: "tree",
      id: ID,
      nodeType: "scene",
      storage: "database",
      loadedVersion: 1,
    },
  );
  fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
  await waitFor(() =>
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1),
  );
  expect(docText(db.row.content)).toBe("outside");
});

it("帯を出している間に通知の無い書込みで版が進んでも、戻すと版の競合の帯になる", async () => {
  const { leaveUnsaved } = await editLinear();
  await leaveUnsaved();
  renderLinearBlock();
  await waitFor(() =>
    expect(screen.getByText(i18next.t("sceneLoad.restoreDraft"))).toBeTruthy(),
  );
  // 通知を出さない書込み（AI の自動反映や Grid と同じく、版だけが進む）。
  db.outsideWrite({ content: doc("outside") });
  fireEvent.click(screen.getByText(i18next.t("sceneLoad.restoreDraft")));
  await waitFor(() =>
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1),
  );
  expect(docText(db.row.content)).toBe("outside");
});

it("帯を出している間に版が進んでも、保存済みを開くは読み直した本文を開く", async () => {
  const { leaveUnsaved } = await editLinear();
  await leaveUnsaved();
  const { container } = renderLinearBlock();
  await waitFor(() =>
    expect(screen.getByText(i18next.t("sceneLoad.restoreDraft"))).toBeTruthy(),
  );
  db.outsideWrite({ content: doc("outside") });
  fireEvent.click(screen.getByText(i18next.t("sceneLoad.openSavedBody")));
  // 版が進んでいたので読み直し、帯を出し直す。読み直した本文を選ぶ。
  await waitFor(() => {
    const choice = screen.queryByText(i18next.t("sceneLoad.openSavedBody"));
    if (choice) fireEvent.click(choice);
    expect(editorIn(container).isEditable).toBe(true);
    expect(editorIn(container).state.doc.textContent).toBe("outside");
  });
});

it("一覧が同じで版が進んだ時は、中央に戻した下書きの保存が版の競合として止まり、再送されない", async () => {
  const { leaveUnsaved } = await editLinear();
  await leaveUnsaved();
  db.outsideWrite({ content: doc("outside") });
  const { container } = openCentral();
  fireEvent.click(await restore());
  await ready(container, "old body + draft");
  await expect(flush()).rejects.toThrow();
  await expect(flush()).rejects.toThrow();
  expect(db.bodyWrites().map((write) => write.baseVersion)).toEqual([0]);
  expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
  expect(docText(db.row.content)).toBe("outside");
  expect(db.row.version).toBe(1);
});

it.each(["基点なし", "版と一覧が変更済み"])(
  "%s の場合は中央で保存済みだけを選べる",
  async (condition) => {
    const { leaveUnsaved } = await editLinear();
    if (condition === "基点なし") clearUnplacedBeatBasis(ID);
    await leaveUnsaved();
    if (condition === "版と一覧が変更済み") {
      db.outsideWrite({ unplacedBeatsDoc: JSON.stringify([beat("other")]) });
    }
    const { container } = openCentral();
    const saved = await openSaved();
    expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
    fireEvent.click(saved);
    await ready(container, "old body");
    expect(store().getBeats(ID)).toEqual(JSON.parse(db.row.unplacedBeatsDoc));
    expect(collectEditorRecoveryDrafts()[0]?.plainText).toBe(
      "old body + draft",
    );
  },
);

it("linear の下書きを中央で戻す前後で、本文と未配置のビートの一覧を保つ", async () => {
  const placed = beat("placed");
  const added = beat("added");
  db.row.unplacedBeatsDoc = JSON.stringify([placed]);
  const { editor, leaveUnsaved } = await editLinear();
  act(() => {
    expect(placeBeatAtEnd(editor, ID, placed)).toBe(true);
    store().addBeat(ID, added);
  });
  const placedIds = (body: unknown) =>
    listPlacedBeatsFromJson(body).map((row) => row.beatId);
  expect(placedIds(editor.getJSON())).toEqual([placed.id]);
  expect(store().getBeats(ID)).toEqual([added]);
  await leaveUnsaved();
  const { container } = openCentral();
  const button = await restore();
  expect(store().getBeats(ID)).toEqual([placed]);
  fireEvent.click(button);
  const restored = await ready(container, "old body + draftplaced");
  expect(placedIds(restored.getJSON())).toEqual([placed.id]);
  expect(store().getBeats(ID)).toEqual([added]);
  await flush();
  expect(placedIds(JSON.parse(db.row.content))).toEqual([placed.id]);
  expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([added]);
});

it("AI の差分が保留中に linear を離れた下書きには基点を付けず、中央に戻す選択を出さない", async () => {
  const { editor, leaveUnsaved } = await editLinear();
  act(() => useInlineAiStore.setState({ activeEditor: editor }));
  try {
    await leaveUnsaved();
    expect(
      retainedDraftFor(treeDocumentKey(ID), draftScope(projectId)),
    ).toBeUndefined();
    const { container } = openCentral();
    await ready(container, "old body");
    expect(screen.queryByText(i18next.t("sceneLoad.restoreDraft"))).toBeNull();
    expect(docText(db.row.content)).toBe("old body");
  } finally {
    act(() => useInlineAiStore.setState({ activeEditor: null }));
  }
});

it("再読込みの途中（読込みが終わる前）に linear を離れた下書きには基点を付けず、中央に戻す選択を出さない", async () => {
  const { leaveUnsaved } = await editLinear();
  const bridge = (
    globalThis as unknown as {
      grimodex: {
        invoke: (command: string, args?: { sql?: string }) => Promise<unknown>;
      };
    }
  ).grimodex;
  const invoke = bridge.invoke;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holdNext = true;
  bridge.invoke = async (command, args) => {
    const sql = args?.sql ?? "";
    if (
      holdNext &&
      command === "db_execute" &&
      sql.startsWith("select ") &&
      sql.includes('from "tree_nodes"')
    ) {
      holdNext = false;
      await held;
    }
    return invoke(command, args);
  };
  try {
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce({
        kind: "tree",
        id: ID,
        storage: "database",
      });
    });
    await waitFor(() => expect(holdNext).toBe(false));
    await leaveUnsaved();
    expect(
      retainedDraftFor(treeDocumentKey(ID), draftScope(projectId)),
    ).toBeUndefined();
  } finally {
    release();
    bridge.invoke = invoke;
  }
});
