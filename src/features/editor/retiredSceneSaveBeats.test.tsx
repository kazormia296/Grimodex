// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useProjectStore } from "@/features/project/projectStore";
import * as treeApi from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { flushAllAutoSaves, hasRetiringSave } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import {
  addUnplacedBeatFromGrid,
  saveUnplacedBeatDraftFromGrid,
} from "./beat/addUnplacedBeatFromGrid";
import { placeBeatAtEnd } from "./beat/beatOperations";
import { editUnplacedBeatFromGrid } from "./beat/editUnplacedBeatFromGrid";
import { isGridBeatMutationRunning } from "./beat/gridBeatMutationQueue";
import { listPlacedBeatsFromJson } from "./beat/listPlacedBeats";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "./beat/unplacedBeatsStore";
import * as editorDocument from "./document/saveEditorDocument";
import * as sidecars from "./document/sceneSidecars";
import { encodeDocumentKey } from "./document/documentKey";
import { runCoordinatedDocumentSave } from "./document/documentSaveCoordinator";
import { EditorPane } from "./EditorPane";
import {
  draftScope,
  hasRetainedRecoveryDraftForDocument,
  registeredEditorInstances,
  retainedDraftFor,
} from "./editorSaveRegistry";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { LinearSceneBlock } from "./LinearSceneBlock";
import {
  docText,
  flush,
  holdWriteResponse,
  ID,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";
import { readOpenSceneBodies } from "./sceneVersionHandoff";

const scene = makeNodeData({ id: ID, status: "draft" });
const key = { kind: "tree", storage: "database", id: ID } as const;
const workspace = { path: "/beats.gdx", openRevision: 1 };
const store = () => useUnplacedBeatsStore.getState();
const external = () => useExternalWriteStore.getState();
const draft = () => retainedDraftFor(key, draftScope(scene.projectId));
const text = (value: string) => [{ type: "text", text: value }];
const beat = (id: string): UnplacedBeat => ({
  id,
  beatType: "free",
  collapsed: false,
  pov: null,
  content: text(id),
});
const placed = (id: string) => ({
  type: "sceneBeat",
  attrs: { id },
  content: text(id),
});
const para = (value: string) => ({ type: "paragraph", content: text(value) });
const noop = () => {};
type Mode = "central" | "linear";
type Edit = "delete" | "place" | "text" | "add";
let db: ReturnType<typeof installSceneStorage>;

beforeEach(() => {
  publishCurrentProjectId(scene.projectId);
  setCurrentWorkspaceIdentity(workspace);
  useWorkspaceStore.setState({
    activeWorkspacePath: workspace.path,
    workspaceOpenRevision: 1,
  });
  useProjectStore.setState({ currentProjectId: scene.projectId });
  useTreeStore.setState({
    nodes: [scene],
    projectId: scene.projectId,
    nodePreviews: { [ID]: { placed: "[]", unplaced: null } },
  });
  external().clear();
  store().resetForProject();
  // tree_node_patch も通し、中央の preview 埋め戻しと Grid の保存で版を進める。
  db = installSceneStorage(scene, JSON.stringify([beat("u")]));
});

afterEach(() => {
  vi.restoreAllMocks();
});

function mount(mode: Mode, reactStrictMode = false) {
  return render(
    mode === "central" ? (
      <EditorPane
        nodeId={ID}
        contentType="scene"
        groupIndex={0}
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
    { reactStrictMode },
  );
}

async function ready() {
  await waitFor(() => {
    const [body] = readOpenSceneBodies(ID);
    expect(body?.editor.isEditable).toBe(true);
    expect(body?.version).toBe(db.row.version);
    expect(body?.editor.state.doc.textContent).toBe(docText(db.row.content));
  });
  return readOpenSceneBodies(ID)[0]!.editor;
}

function checkPair(placedIds: string[], unplacedIds: string[]) {
  const placed = listPlacedBeatsFromJson(JSON.parse(db.row.content)).map(
    (b) => b.beatId,
  );
  const unplaced = (JSON.parse(db.row.unplacedBeatsDoc) as UnplacedBeat[]).map(
    (b) => b.id,
  );
  expect([...placed, ...unplaced].sort()).toEqual(
    [...placedIds, ...unplacedIds].sort(),
  );
  expect(placed).toEqual(placedIds);
  expect(unplaced).toEqual(unplacedIds);
}

function checkStore() {
  expect(store().getBeats(ID)).toEqual(JSON.parse(db.row.unplacedBeatsDoc));
}

async function editA(mode: Mode, edit: Edit) {
  if (edit === "delete") {
    db.row.content = JSON.stringify({
      type: "doc",
      content: [para("abc"), placed("a"), para("def"), placed("b")],
    });
  }
  const view = mount(mode);
  const editor = await ready();
  await act(async () => {
    if (edit === "delete") {
      const { doc } = editor.state;
      editor.commands.deleteRange({
        from: 2,
        to: doc.child(0).nodeSize + doc.child(1).nodeSize + 2,
      });
    } else if (edit === "place") {
      expect(placeBeatAtEnd(editor, ID, beat("u"))).toBe(true);
    } else if (edit === "add") store().addBeat(ID, beat("new"));
    else editor.commands.insertContentAt(1, "A");
  });
  const expected: Record<Edit, [string[], string[]]> = {
    delete: [["b"], ["u", "a"]],
    place: [["u"], []],
    text: [[], ["u"]],
    add: [[], ["u", "new"]],
  };
  const [body, beats] = expected[edit];
  expect(
    store()
      .getBeats(ID)
      .map((b) => b.id),
  ).toEqual(beats);
  const edited = editor.state.doc.textContent;
  return { view, body, beats, edited };
}

async function retire(view: ReturnType<typeof mount>) {
  db.beforeBodySave.mockReturnValue("write failed");
  await expect(flush()).rejects.toThrow("write failed");
  view.unmount();
  await waitFor(() => {
    expect(db.beforeBodySave).toHaveBeenCalledTimes(2);
    expect(hasRetiringSave(key)).toBe(false);
  });
  expect(registeredEditorInstances(ID).size).toBe(0);
  expect(db.row.version).toBe(0);
  db.beforeBodySave.mockReturnValue(undefined);
}

async function failedA(mode: Mode, edit: Edit) {
  const a = await editA(mode, edit);
  await retire(a.view);
  return a;
}

async function saveFromB(a: Awaited<ReturnType<typeof editA>>) {
  expect(docText(db.row.content)).toBe(a.edited);
  checkPair(a.body, a.beats);
  const editor = await ready();
  const version = db.row.version;
  act(() => {
    editor.commands.insertContentAt(1, "B");
  });
  await flush();
  expect(db.bodyWrites().at(-1)?.baseVersion).toBe(version);
  expect(db.row.version).toBe(version + 1);
  expect(docText(db.row.content)).toBe("B" + a.edited);
  checkPair(a.body, a.beats);
  checkStore();
  await ready();
}

it.each([
  ["R1", "central", "delete"],
  ["R2", "central", "place"],
  ["R3", "linear", "delete"],
  ["R4", "linear", "place"],
  ["3", "central", "add"],
  ["R0", "central", "text"],
] as const)(
  "%s %s の %s を退役後に保存し、相手の次の保存でも組を保つ",
  async (_, mode, edit) => {
    const a = await failedA(mode, edit);
    mount(mode === "central" ? "linear" : "central");
    await ready();
    checkStore();
    await flush();
    await saveFromB(a);
    expect(external().conflicts).toEqual([]);
    expect(external().reloadNonce).toEqual(
      edit === "text" ? {} : { [encodeDocumentKey(key)]: 1 },
    );
  },
);

it.each([
  ["N1", "delete"],
  ["N2", "place"],
  ["N0", "text"],
] as const)("%s 中央の下書きを選ばず全体保存する", async (_, edit) => {
  const a = await failedA("central", edit);
  expect(draft()).toBeDefined();
  mount("central");
  const choice = await screen.findByText(i18next.t("sceneLoad.restoreDraft"));
  checkStore();
  await flush();
  checkPair(a.body, a.beats);
  expect(docText(db.row.content)).toBe(a.edited);
  expect(draft()).toBeUndefined();
  if (edit !== "text") {
    await ready();
    expect(choice).not.toBeInTheDocument();
    checkStore();
  } else expect(external().reloadNonce).toEqual({});
});

it.each([
  ["V1", "linear", "delete"],
  ["V2", "central", "place"],
] as const)(
  "%s 他の編集で版が進んだら拒み、同期しない",
  async (_, mode, edit) => {
    await failedA(mode, edit);
    // 本文と列が同じままの版更新は日付変更として再試行できるので、本文も変える。
    db.outsideWrite({
      content: db.row.content.replace(/abc|old body/, "outside"),
    });
    const before = { ...db.row };
    mount(mode === "central" ? "linear" : "central");
    await ready();
    await expect(flush()).rejects.toThrow("scene content conflict");
    expect(db.row).toEqual(before);
    checkStore();
    expect(external().reloadNonce).toEqual({});
    expect(external().conflicts).toEqual([]);
  },
);

it("C1s 保存済みの本文を開くと退役分は停止したまま", async () => {
  await failedA("central", "delete");
  mount("central");
  fireEvent.click(
    await screen.findByText(i18next.t("sceneLoad.openSavedBody")),
  );
  await ready();
  await expect(flush()).rejects.toThrow("AutoSave is paused");
  checkPair(["a", "b"], ["u"]);
  checkStore();
});

it.each(["central", "linear"] as const)(
  "11 StrictMode の %s は再有効化後の列を保存する",
  async (mode) => {
    mount(mode, true);
    await ready();
    act(() => store().addBeat(ID, beat("live")));
    await flush();
    checkPair([], ["u", "live"]);
    expect(external().reloadNonce).toEqual({});
  },
);

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

it("4 中央の読込みが列を戻し、付随情報を待つ間に成功しても古い読込みは反映しない", async () => {
  const a = await failedA("linear", "delete");
  const gate = barrier();
  const load = sidecars.loadSceneSidecars;
  const held = vi
    .spyOn(sidecars, "loadSceneSidecars")
    .mockImplementationOnce(async (...args) => {
      await gate.wait;
      return load(...args);
    });
  mount("central");
  try {
    await waitFor(() => expect(held).toHaveBeenCalledOnce());
    checkStore();
    await flush();
  } finally {
    await act(async () => gate.release());
  }
  await saveFromB(a);
  expect(held).toHaveBeenCalledTimes(2);
});

it("6 B が未保存なら競合を積み、B の列と本文を残す", async () => {
  const a = await failedA("central", "delete");
  mount("linear");
  const b = await ready();
  const save = await holdWriteResponse(
    db,
    "save_scene_body_bundle",
    flushAllAutoSaves,
  );
  try {
    act(() => {
      b.commands.insertContentAt(1, "B");
      store().addBeat(ID, beat("mine"));
    });
  } finally {
    save.release();
    await act(async () => {
      await expect(save.pending).rejects.toThrow();
    });
  }
  checkPair(a.body, a.beats);
  expect(external().conflicts).toMatchObject([
    { domain: "tree", opType: "scene.retired-save", documentKey: key },
  ]);
  expect(b.state.doc.textContent).toMatch(/^B/);
  expect(store().getBeats(ID)).toEqual([beat("u"), beat("mine")]);
});

it("7 受け手があれば窓の AI 保留を無視しない", async () => {
  const a = await failedA("linear", "place");
  const view = mount("central");
  const b = await ready();
  act(() =>
    useInlineAiStore.setState({
      status: "diffShown",
      activeDocumentKey: encodeDocumentKey(key),
      activeEditor: b,
    }),
  );
  await flush();
  checkPair(a.body, a.beats);
  expect(b.state.doc.textContent).toBe("old body");
  expect(external().conflicts).toMatchObject([
    { opType: "scene.retired-save" },
  ]);
  expect(store().getBeats(ID)).toEqual([beat("u")]);
  view.unmount();
});

it("9 退役時の flush が保存列で待っても離脱時の列を書く", async () => {
  const a = await editA("central", "place");
  const gate = barrier();
  const pending = runCoordinatedDocumentSave(key, () => gate.wait, {
    didPersist: () => false,
  });
  a.view.unmount();
  try {
    expect(hasRetiringSave(key)).toBe(true);
    store().setBeats(ID, [beat("u")], "load");
  } finally {
    gate.release();
    await pending;
    await flush();
  }
  checkPair(a.body, a.beats);
  checkStore();
});

async function leaveAfterRead() {
  const a = await failedA("central", "delete");
  const b = mount("linear");
  await ready();
  checkStore();
  b.unmount();
  expect(registeredEditorInstances(ID).size).toBe(0);
  return a;
}

it.each(["離脱時のまま", "読込み済み"])(
  "再試行の応答待ちに生成した列を上書きしない: 印が%s",
  async (state) => {
    const loaded = state === "読込み済み";
    const a = loaded ? await leaveAfterRead() : await failedA("linear", "text");
    const save = await holdWriteResponse(
      db,
      "save_scene_body_bundle",
      flushAllAutoSaves,
    );
    try {
      store().addBeat(ID, beat("generated"));
    } finally {
      save.release();
      await save.pending;
    }
    checkPair(a.body, a.beats);
    expect(store().getBeats(ID)).toEqual([beat("u"), beat("generated")]);
    expect(external().reloadNonce).toEqual(
      loaded ? { [encodeDocumentKey(key)]: 1 } : {},
    );
  },
);

it("10・15 再失敗後、別場面の AI 保留だけなら同期し、Grid で足しても残る", async () => {
  const a = await leaveAfterRead();
  db.beforeBodySave.mockReturnValueOnce("again");
  await expect(flush()).rejects.toThrow("again");
  checkStore();
  expect(draft()).toBeDefined();
  useInlineAiStore.setState({
    status: "diffShown",
    activeDocumentKey: encodeDocumentKey({ ...key, id: "other" }),
  });
  await flush();
  expect(external().conflicts).toEqual([]);
  checkPair(a.body, a.beats);
  expect
    .soft(store().getBeats(ID))
    .toEqual(JSON.parse(db.row.unplacedBeatsDoc));
  await addUnplacedBeatFromGrid(ID, "Grid");
  const grid = store().getBeats(ID).at(-1)!;
  expect(grid.content).toEqual(text("Grid"));
  checkPair(a.body, [...a.beats, grid.id]);
  checkStore();
});

// Grid が置き場を先に変えた後、同じ場面の DB 書込み列に入る直前で止める。
function holdGridWrite(fail = false) {
  const gate = barrier();
  const save = treeApi.saveSceneBeatsOnly;
  const held = vi
    .spyOn(treeApi, "saveSceneBeatsOnly")
    .mockImplementationOnce(async (...args) => {
      await gate.wait;
      if (fail) throw new Error("Grid failed");
      return save(...args);
    });
  return { held, release: gate.release };
}

async function pendingGrid(fail = false, edit?: string) {
  const { held, release } = holdGridWrite(fail);
  const pending =
    edit === undefined
      ? addUnplacedBeatFromGrid(ID, "Grid")
      : editUnplacedBeatFromGrid(ID, "u", edit);
  await waitFor(() => expect(held).toHaveBeenCalledOnce());
  return async () => {
    release();
    await expect(pending).rejects.toThrow(
      fail ? "Grid failed" : "version conflict",
    );
    await waitFor(() => expect(isGridBeatMutationRunning(ID)).toBe(false));
  };
}

it.each([
  ["linear", "削除", ""],
  ["linear", "編集", "changed"],
  ["central", "削除", ""],
  ["central", "編集", "changed"],
] as const)(
  "指摘2 %s が外れた後に失敗した Grid の%sを再適用しない",
  async (mode, _, value) => {
    const u = beat("u");
    u.content[0].marks = [{ type: "authorship", attrs: { source: "ai" } }];
    db.row.unplacedBeatsDoc = JSON.stringify([u]);
    const a = await editA(mode, "text");
    const rollback = await pendingGrid(true, value);
    try {
      expect(store().getBeats(ID)).toEqual(
        value ? [{ ...u, content: text(value) }] : [],
      );
      await retire(a.view);
    } finally {
      await rollback();
    }
    expect(store().getBeats(ID)).toEqual([u]);
    await flush();
    expect(db.row.version).toBe(1);
    expect(docText(db.row.content)).toBe(a.edited);
    expect(JSON.parse(db.row.unplacedBeatsDoc)).toEqual([u]);
    checkStore();
  },
);

it("Grid の仮削除中に外れたら、巻き戻し後に読込みがあっても仮の列を書かない", async () => {
  const a = await editA("linear", "text");
  const rollback = await pendingGrid(true, "");
  try {
    await retire(a.view);
  } finally {
    await rollback();
  }
  store().setBeats(ID, JSON.parse(db.row.unplacedBeatsDoc), "load");
  await flush();
  checkPair([], ["u"]);
  checkStore();
});

it.each(["linear", "central"] as const)(
  "指摘3 %s の退役失敗後に読込みなしで生成したビートは再試行と次の Grid 保存後も残る",
  async (mode) => {
    const a = await failedA(mode, "text");
    store().addBeat(ID, beat("generated"));
    await flush();
    expect(db.row.version).toBe(1);
    checkPair([], ["u", "generated"]);
    checkStore();
    await saveUnplacedBeatDraftFromGrid(ID, "g", "Grid");
    expect(db.row.version).toBe(2);
    expect(docText(db.row.content)).toBe(a.edited);
    checkPair([], ["u", "generated", "g"]);
    checkStore();
  },
);

it("指摘4 全体 flush で linear A の応答待ちに中央 B も外れても B の追加が残る", async () => {
  const a = await failedA("linear", "text");
  const b = mount("central");
  await ready();
  act(() => store().addBeat(ID, beat("v")));
  const save = await holdWriteResponse(
    db,
    "save_scene_body_bundle",
    flushAllAutoSaves,
  );
  try {
    b.unmount();
    expect(registeredEditorInstances(ID).size).toBe(0);
  } finally {
    save.release();
    await act(async () => {
      await expect(save.pending).rejects.toThrow(
        "superseded by a newer saved version",
      );
    });
  }
  expect(db.row.version).toBe(1);
  expect(docText(db.row.content)).toBe(a.edited);
  checkPair([], ["u", "v"]);
  checkStore();
});

it("残る順: 別画面の読込み後に生成して再試行すると master と同じく移動分は消える", async () => {
  const a = await leaveAfterRead();
  store().addBeat(ID, beat("generated"));
  await flush();
  expect(db.row.version).toBe(1);
  expect(docText(db.row.content)).toBe(a.edited);
  checkPair(a.body, ["u", "generated"]);
  checkStore();
  expect(external().reloadNonce).toEqual({});
});

it("19 Grid の追加中に外れても、巻き戻し後の再試行は失敗した追加を残さない", async () => {
  const a = await editA("linear", "delete");
  const rollback = await pendingGrid(true);
  try {
    expect(store().getBeats(ID).at(-1)?.content).toEqual(text("Grid"));
    await retire(a.view);
  } finally {
    await rollback();
  }
  expect(
    store()
      .getBeats(ID)
      .map((b) => b.id),
  ).toEqual(a.beats);
  await flush();
  expect(db.row.version).toBe(1);
  checkPair(a.body, a.beats);
  checkStore();
});

it.each(["central", "linear"] as const)(
  "対照 %s の文字編集を閉じる時に保存し、版違いの Grid は置き場だけ巻き戻す",
  async (mode) => {
    const toastError = vi.spyOn(toast, "error");
    const a = await editA(mode, "text");
    const rollback = await pendingGrid();
    const grid = store().getBeats(ID).at(-1)!;
    try {
      expect(grid.content).toEqual(text("Grid"));
      a.view.unmount();
      await waitFor(() => {
        expect(db.row.version).toBe(1);
        expect(hasRetiringSave(key)).toBe(false);
      });
    } finally {
      await rollback();
    }
    expect(db.row.version).toBe(1);
    expect(docText(db.row.content)).toBe(a.edited);
    checkPair([], ["u", grid.id]);
    expect(store().getBeats(ID)).toEqual([beat("u")]);
    expect(toastError).not.toHaveBeenCalled();
    expect(hasRetainedRecoveryDraftForDocument(key)).toBe(false);
  },
);

it("22 受け手のない文字だけの退役保存中に始めた Grid の追加が、次の追加後も残る", async () => {
  const a = await failedA("central", "text");
  // DB の書込み後、Grid が新版で置き場を変えるまで A の成功処理を止める。
  const finish = barrier();
  const persist = editorDocument.saveEditorDocument;
  vi.spyOn(editorDocument, "saveEditorDocument").mockImplementationOnce(
    async (...args) => {
      const result = await persist(...args);
      await finish.wait;
      return result;
    },
  );
  const save = await holdWriteResponse(
    db,
    "save_scene_body_bundle",
    flushAllAutoSaves,
  );
  const read = vi.spyOn(treeApi, "loadSceneFull");
  const grid = holdGridWrite();
  const first = saveUnplacedBeatDraftFromGrid(ID, "g", "Grid 1");
  try {
    await waitFor(() => expect(read).toHaveBeenCalledWith(ID));
    expect(isGridBeatMutationRunning(ID)).toBe(true);
    expect(db.row.version).toBe(1);
    checkPair([], ["u"]);
    save.release();
    await waitFor(() => expect(grid.held).toHaveBeenCalledOnce());
    expect(grid.held.mock.calls[0]![1].baseVersion).toBe(1);
    finish.release();
    await save.pending;
  } finally {
    save.release();
    finish.release();
    grid.release();
    await Promise.all([save.pending, first]);
  }
  await waitFor(() => expect(isGridBeatMutationRunning(ID)).toBe(false));
  expect(db.row.version).toBe(2);
  checkPair([], ["u", "g"]);
  await saveUnplacedBeatDraftFromGrid(ID, "h", "Grid 2");
  expect(db.row.version).toBe(3);
  expect(docText(db.row.content)).toBe(a.edited);
  checkPair([], ["u", "g", "h"]);
  checkStore();
  expect(external().reloadNonce).toEqual({});
  expect(external().conflicts).toEqual([]);
});

it.each(["same", "workspace", "project"])(
  "21 残る順: Grid の往復中の再試行は master と同じく移動分が消え、失敗した追加が残る: %s",
  async (scope) => {
    const a = await leaveAfterRead();
    const rollback = await pendingGrid();
    const grid = store().getBeats(ID).at(-1)!;
    try {
      expect(grid.content).toEqual(text("Grid"));
      await flush();
      checkPair(a.body, ["u", grid.id]);
      expect.soft(external().reloadNonce).toEqual({});
      if (scope === "workspace")
        setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      if (scope === "project") publishCurrentProjectId("another");
    } finally {
      await rollback();
    }
    expect(db.row.version).toBe(1);
    expect(docText(db.row.content)).toBe(a.edited);
    checkPair(a.body, ["u", grid.id]);
    expect(store().getBeats(ID)).toEqual([beat("u")]);
    expect(external().reloadNonce).toEqual({});
  },
);
