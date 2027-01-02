import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import {
  getCurrentProjectId,
  publishCurrentProjectId,
} from "@/application/project/currentProjectAuthority";
import { useCodexStore } from "@/features/codex/codexStore";
import { beginEntryExclusion } from "@/features/codex/entryExclusion";
import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { gridBeatScope } from "@/features/editor/beat/gridBeatMutationQueue";
import { createNode, deleteNode } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { hasUnresolvedMatrixBeatDrafts } from "@/lib/editorQuiescence";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { finishBeatDraft, getBeatDraft, releaseBeatDraft } from "./beatDraft";
import { deriveRows } from "./lib/deriveRows";
import { useMatrixStore } from "./matrixStore";
import { MatrixTable } from "./MatrixTable";

vi.mock("@tanstack/react-virtual", (importOriginal) => importOriginal());

const other = makeNodeData({ id: "s0", title: "場面0" });
const scene = makeNodeData({ id: "s1", title: "場面1", charCount: 1 });
const entry = { id: "e1", name: "太郎", type: "character" };
const columns = [{ key: entry.id, entry, isSectionHeader: false as const }];
const noop = () => {};
const asyncNoop = async () => {};

function table(
  scenes = [other, scene],
  visibleColumns = columns,
  onAddBeat = asyncNoop,
) {
  return (
    <div className="fixed left-0 top-0 flex h-[400px] w-[600px] flex-col">
      <MatrixTable
        rows={scenes.map((node) => ({ node, depth: 0, isFolder: false }))}
        columns={visibleColumns}
        cellMap={new Map()}
        beatPovCache={new Set()}
        displayMode="dot"
        showMode="codex-characters"
        onOpenScene={noop}
        onPin={asyncNoop}
        onRemovePin={asyncNoop}
        onAddBeat={onAddBeat}
        onAddScene={asyncNoop}
        onRenameNode={noop}
        onRevealInScenes={noop}
        onRevealInGrid={noop}
      />
    </div>
  );
}

const field = (column: string | null) =>
  JSON.stringify([gridBeatScope(scene.id), column]);

beforeEach(() => {
  useTreeStore.setState({ nodes: [other, scene], isLoading: false });
});

afterEach(async () => {
  cleanup();
  useTreeStore.setState({
    nodes: [],
    isLoading: false,
    projectId: useTreeStore.getInitialState().projectId,
    hydratedWorkspaceOpenRevision: null,
  });
  useMatrixStore.setState({ hiddenColumnIds: [] });
  useCodexStore.setState({ completionTargets: [] });
  for (const key of [field(null), field(entry.id)]) {
    const draft = getBeatDraft(key);
    if (draft) await finishBeatDraft(key, draft);
  }
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
});

async function openBeat(target: HTMLElement, name: string) {
  await act(() => userEvent.click(target, { button: "right" }));
  const item = screen.getByRole("button", { name });
  await act(() => userEvent.click(item, { position: { x: 10, y: 10 } }));
  return screen.getByRole("textbox");
}

async function typeDraft(input: HTMLElement, text: string) {
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  await act(() => userEvent.keyboard("note"));
  expect(input).toHaveValue(text);
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
}

it("場面削除で行見出しの入力欄が閉じ、稿を解放する", async () => {
  const { rerender } = render(table());
  const input = await openBeat(
    await screen.findByText(scene.title),
    "Add beat to this scene",
  );
  await typeDraft(input, "note");
  rerender(table());
  expect(input).toHaveValue("note");
  expect(getBeatDraft(field(null))?.text).toBe("note");
  expect(screen.getByTestId("mx-cell-1-0")).toBeVisible();

  act(() => useTreeStore.setState({ nodes: [other] }));
  rerender(table([other]));
  expect(screen.queryByText(scene.title)).not.toBeInTheDocument();
  expect(screen.queryByTestId("mx-cell-1-0")).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(getBeatDraft(field(null))).toBeUndefined();
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  const remaining = await openBeat(
    screen.getByTestId("mx-cell-0-0"),
    "Add beat (with @太郎)",
  );
  expect(remaining).toHaveValue("@太郎 ");
});

it("削除 command が完了すると木の更新を待たずに配下の場面の稿を解放する", async () => {
  const projectId = getCurrentProjectId();
  const parentId = crypto.randomUUID();
  await createNode({
    id: parentId,
    projectId,
    nodeType: "folder",
    title: "章",
    sortOrder: "z8",
  });
  await createNode({
    id: scene.id,
    parentId,
    projectId,
    nodeType: "scene",
    title: scene.title,
    sortOrder: "a0",
  });
  render(table());
  const input = await openBeat(
    await screen.findByText(scene.title),
    "Add beat to this scene",
  );
  await typeDraft(input, "note");
  await act(async () => {
    await deleteNode(parentId, projectId);
  });
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  expect(getBeatDraft(field(null))).toBeUndefined();
  expect(input).not.toBeInTheDocument();
});

it("外部の削除行が届くと再読込で消えた場面の保存失敗稿を解放する", async () => {
  const projectId = getCurrentProjectId();
  registerExternalWriteProjectors({
    reloadForeshadows: vi.fn(),
    bumpChronicleRevision: vi.fn(),
    reloadPlotThreads: vi.fn(),
    reloadLabels: vi.fn(),
    reloadProjects: vi.fn(),
  });
  const save = () => Promise.reject(new Error());
  const { unmount } = render(table(undefined, columns, save));
  const input = await openBeat(
    await screen.findByTestId("mx-cell-1-0"),
    "Add beat (with @太郎)",
  );
  await typeDraft(input, "@太郎 note");
  await act(() => userEvent.keyboard("{Enter}"));
  unmount();
  expect(getBeatDraft(field(entry.id))?.failed).toBe(true);
  const reloadTreeOrThrow = useTreeStore.getState().reloadTreeOrThrow;
  useTreeStore.setState({
    reloadTreeOrThrow: async () => {
      useTreeStore.setState({ isLoading: true });
      useTreeStore.setState({ nodes: [other], isLoading: false });
    },
  });
  const deletion = {
    id: 1,
    sequence: 1,
    eventUid: "uid",
    sessionId: "other",
    projectId,
    domain: "tree",
    opType: "tree.node.delete",
    entityType: "tree_node",
    sceneId: null,
    entityId: scene.id,
    payload: JSON.stringify({ id: scene.id }),
    timestamp: Date.now(),
    prevHash: "0",
    hash: "1",
  };
  try {
    await processExternalEventsForTest(
      [
        { ...deletion, opType: "tree.node.patch" },
        { ...deletion, projectId: "other" },
        {
          ...deletion,
          entityId: other.id,
          payload: JSON.stringify({ id: other.id }),
        },
      ],
      projectId,
    );
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
    await processExternalEventsForTest([deletion], projectId);
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
    expect(getBeatDraft(field(entry.id))).toBeUndefined();
  } finally {
    stopExternalWriteFeed();
    useTreeStore.setState({ reloadTreeOrThrow });
  }
});

const folder = makeNodeData({ id: "root", nodeType: "folder" });
const chapter = makeNodeData({
  id: "chapter",
  nodeType: "folder",
  parentId: folder.id,
});
const nested = { ...scene, parentId: chapter.id };
const destination = makeNodeData({ id: "destination", nodeType: "folder" });
const outer = makeNodeData({ id: "outer", nodeType: "folder" });
const newFolder = makeNodeData({
  id: "new-folder",
  nodeType: "folder",
  parentId: destination.id,
});
const workspace = { path: "matrix-test", openRevision: 41 };

it.each<{
  name: string;
  id: string;
  moves?: [typeof scene, string | null][];
  separateDelivery?: boolean;
  created?: typeof folder;
  deletedIds?: unknown[];
  nodes?: (typeof scene)[];
  keep?: boolean;
  saving?: boolean;
  ahead?: boolean;
  otherRevision?: boolean;
  otherProject?: boolean;
  loading?: boolean;
}>([
  {
    name: "同じ組の移動先を削除",
    id: destination.id,
    moves: [[nested, destination.id]],
  },
  {
    name: "次の配信組で移動先を削除しても前の組の移動から推定しない",
    id: destination.id,
    moves: [[nested, destination.id]],
    separateDelivery: true,
    keep: true,
  },
  {
    name: "章と移動先の親が循環しても元の祖先の削除で稿を解放しない",
    id: folder.id,
    moves: [
      [chapter, destination.id],
      [destination, chapter.id],
    ],
    keep: true,
  },
  {
    name: "同じ組で章を移動して移動先を削除",
    id: destination.id,
    moves: [[chapter, destination.id]],
  },
  {
    name: "同じ組で場面と移動先を順に移動して親を削除",
    id: outer.id,
    moves: [
      [nested, destination.id],
      [destination, outer.id],
    ],
  },
  {
    name: "同じ組で新設したフォルダへ場面を移動して親を削除（id のみ）",
    id: destination.id,
    created: newFolder,
    moves: [[nested, newFolder.id]],
  },
  {
    name: "同じ組で新設したフォルダへ場面を移動して親を削除（deletedIds に場面あり）",
    id: destination.id,
    created: newFolder,
    moves: [[nested, newFolder.id]],
    deletedIds: [destination.id, newFolder.id, scene.id],
  },
  {
    name: "deletedIds が空配列なら元の祖先の削除で稿を解放する",
    id: folder.id,
    deletedIds: [],
  },
  {
    name: "deletedIds に文字列がなければ章の移動先の削除で稿を解放する",
    id: destination.id,
    moves: [[chapter, destination.id]],
    deletedIds: [1, null],
  },
  { name: "場面自体を削除", id: scene.id, nodes: [folder, chapter] },
  { name: "行の配信前に部分木が消えた", id: folder.id, ahead: true },
  { name: "無関係な削除", id: other.id, keep: true },
  {
    name: "元の祖先を削除しても deletedIds に場面なし",
    id: folder.id,
    keep: true,
    deletedIds: [folder.id, chapter.id],
  },
  {
    name: "同じ組の移動元を削除",
    id: folder.id,
    moves: [[nested, destination.id]],
    keep: true,
  },
  {
    name: "同じ組で章を最上位へ移動して移動元を削除",
    id: folder.id,
    moves: [[chapter, null]],
    keep: true,
  },
  {
    name: "同じ作品の別世代の削除行",
    id: folder.id,
    keep: true,
    otherRevision: true,
  },
  {
    name: "入力欄とは別作品の同じ場面を削除",
    id: scene.id,
    otherProject: true,
    keep: true,
  },
  { name: "根が残る", id: folder.id, nodes: [folder], keep: true },
  { name: "場面が移動済み", id: folder.id, nodes: [scene], keep: true },
  { name: "保存中", id: folder.id, saving: true },
  { name: "読込中", id: folder.id, loading: true },
  {
    name: "読込完了時に根が残れば次の再読込にも削除を持ち越さない",
    id: folder.id,
    nodes: [folder],
    loading: true,
    keep: true,
  },
])(
  "外部の削除: $name",
  async ({
    id,
    nodes = [],
    moves = [],
    separateDelivery,
    created,
    deletedIds,
    keep,
    ahead,
    saving,
    otherRevision,
    otherProject,
    loading,
  }) => {
    setCurrentWorkspaceIdentity(workspace);
    const projectId = scene.projectId;
    publishCurrentProjectId(projectId);
    useTreeStore.setState({
      projectId,
      hydratedWorkspaceOpenRevision: workspace.openRevision,
      nodes: [folder, chapter, nested, other, destination, outer],
    });
    let reject!: (error: Error) => void;
    const wait = new Promise<void>((_, fail) => (reject = fail));
    const { unmount } = render(table([nested], columns, () => wait));
    const input = await openBeat(
      await screen.findByText(scene.title),
      "Add beat to this scene",
    );
    await typeDraft(input, "note");
    await act(() => userEvent.keyboard("{Enter}"));
    expect(getBeatDraft(field(null))?.saving).toBeDefined();
    if (!saving) {
      await act(async () => reject(new Error()));
      expect(getBeatDraft(field(null))?.failed).toBe(true);
      unmount();
    }
    if (ahead) {
      useTreeStore.setState({ isLoading: true });
      useTreeStore.setState({ nodes: [other], isLoading: false });
      expect(getBeatDraft(field(null))?.failed).toBe(true);
    }
    registerExternalWriteProjectors({
      reloadForeshadows: asyncNoop,
      bumpChronicleRevision: noop,
      reloadPlotThreads: asyncNoop,
      reloadLabels: asyncNoop,
      reloadProjects: asyncNoop,
    });
    const { reloadTreeOrThrow } = useTreeStore.getState();
    useTreeStore.setState({
      reloadTreeOrThrow: async () => {
        useTreeStore.setState({ isLoading: true });
        useTreeStore.setState({ nodes, isLoading: false });
        if (loading) useTreeStore.setState({ isLoading: true });
      },
    });
    const row = (
      sequence: number,
      opType: string,
      entityId: string,
      payload: object,
    ) => ({
      id: sequence,
      projectId: otherProject ? "another" : projectId,
      sequence,
      eventUid: `tree-${sequence}`,
      sessionId: "external",
      domain: "tree",
      opType,
      entityType: "tree_node",
      entityId,
      sceneId: null,
      payload: JSON.stringify(payload),
      timestamp: sequence,
      prevHash: String(sequence - 1),
      hash: String(sequence),
    });
    const events = created
      ? [row(1, "tree.node.create", created.id, { parentId: created.parentId })]
      : [];
    for (const [node, parentId] of moves) {
      events.push(
        row(events.length + 1, "tree.node.patch", node.id, {
          fields: ["parentId"],
          before: { parentId: node.parentId },
          after: { parentId },
        }),
      );
    }
    events.push(
      row(events.length + 1, "tree.node.delete", id, { id, deletedIds }),
    );
    try {
      if (otherRevision)
        setCurrentWorkspaceIdentity({ ...workspace, openRevision: 42 });
      if (saving) expect(screen.getByRole("textbox")).toBe(input);
      if (separateDelivery) {
        const movesOnly = events.splice(0, events.length - 1);
        await act(() => processExternalEventsForTest(movesOnly, projectId));
        expect(getBeatDraft(field(null))?.failed).toBe(true);
      }
      await act(() => processExternalEventsForTest(events, projectId));
      if (loading) expect(getBeatDraft(field(null))?.failed).toBe(true);
      if (saving) {
        expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
        expect(getBeatDraft(field(null))).toBeUndefined();
      }
    } finally {
      if (otherRevision) setCurrentWorkspaceIdentity(workspace);
      stopExternalWriteFeed();
      useTreeStore.setState({ reloadTreeOrThrow, isLoading: false });
      if (saving) await act(async () => reject(new Error()));
    }
    if (loading && keep) {
      useTreeStore.setState({ isLoading: true });
      useTreeStore.setState({ nodes: [], isLoading: false });
    }
    if (keep) {
      expect(getBeatDraft(field(null))?.text).toBe("note");
      expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
    } else {
      expect(getBeatDraft(field(null))).toBeUndefined();
      expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
    }
  },
);

it("列非表示でセルの入力欄が閉じ、稿を解放する", async () => {
  const { rerender } = render(table());
  const input = await openBeat(
    await screen.findByTestId("mx-cell-1-0"),
    "Add beat (with @太郎)",
  );
  await typeDraft(input, "@太郎 note");

  act(() => useMatrixStore.getState().toggleHiddenColumn(entry.id));
  rerender(table([other, scene], []));
  expect(screen.queryByText(entry.name)).not.toBeInTheDocument();
  expect(screen.queryByTestId("mx-cell-1-0")).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(getBeatDraft(field(entry.id))).toBeUndefined();
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  const header = await openBeat(
    screen.getByText(scene.title),
    "Add beat to this scene",
  );
  expect(header).toHaveValue("");
});

it("列の再読込では稿を保ち、項目を削除したら解放する", async () => {
  const completionTargets = [
    { ...entry, aliases: "[]", excludedAliases: "[]" },
  ];
  useCodexStore.setState({ completionTargets });
  const { rerender } = render(table());
  const input = await openBeat(
    await screen.findByTestId("mx-cell-1-0"),
    "Add beat (with @太郎)",
  );
  await typeDraft(input, "@太郎 note");
  act(() => useCodexStore.setState({ completionTargets: [] }));
  rerender(table(undefined, []));
  expect(input).toBeInTheDocument();
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
  act(() => useCodexStore.setState({ completionTargets }));
  rerender(table());
  const finish = beginEntryExclusion(entry.id);
  try {
    act(() => useCodexStore.setState({ completionTargets: [] }));
    rerender(table(undefined, []));
    expect(input).not.toBeInTheDocument();
    expect(getBeatDraft(field(entry.id))).toBeUndefined();
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  } finally {
    finish();
  }
});

it.each(["hideEmpty", "onlyUnedited"])(
  "%s で場面が消えても入力欄と稿を保つ",
  async (filter) => {
    const { rerender } = render(table());
    const input = await openBeat(
      await screen.findByText(scene.title),
      "Add beat to this scene",
    );
    await typeDraft(input, "note");
    const rows = deriveRows([other, scene], new Set(), null, {
      [filter]: true,
      cellMap: new Map([[`${other.id}::${entry.id}`, {}]]),
    });
    rerender(table(rows.map((row) => row.node)));
    expect(screen.queryByText(scene.title)).not.toBeInTheDocument();
    expect(input).toBeInTheDocument();
    expect(getBeatDraft(field(null))?.text).toBe("note");
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
    await act(() => userEvent.keyboard("{Escape}"));
    expect(input).not.toBeInTheDocument();
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  },
);

it("再読込で行と列が消えても元の場面へ確定できる", async () => {
  const save = vi.fn(asyncNoop);
  const { rerender } = render(table(undefined, columns, save));
  const input = await openBeat(
    await screen.findByTestId("mx-cell-1-0"),
    "Add beat (with @太郎)",
  );
  await typeDraft(input, "@太郎 note");
  act(() => useTreeStore.setState({ isLoading: true }));
  act(() => useTreeStore.setState({ nodes: [other], isLoading: false }));
  rerender(table([other], [], save));
  expect(input).toBeInTheDocument();
  expect(getBeatDraft(field(entry.id))?.text).toBe("@太郎 note");
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
  act(() => useTreeStore.setState({ nodes: [other, scene] }));
  rerender(table([scene, other], columns, save));
  await act(() => userEvent.keyboard("{Enter}"));
  expect(save).toHaveBeenCalledExactlyOnceWith(scene.id, "@太郎 note");
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
});

it.each(["保存中", "保存失敗後"])(
  "%s に場面が削除されて開き直せない稿は旗を残さない",
  async (when) => {
    let reject!: (error: Error) => void;
    const wait = new Promise<void>((_, fail) => (reject = fail));
    const save = vi.fn(() => wait);
    const { rerender } = render(table(undefined, columns, save));
    const input = await openBeat(
      await screen.findByText(scene.title),
      "Add beat to this scene",
    );
    await typeDraft(input, "note");
    await act(() => userEvent.keyboard("{Enter}later"));
    expect(save).toHaveBeenCalledExactlyOnceWith(scene.id, "note");
    if (when === "保存失敗後") {
      await act(() => userEvent.keyboard("{Escape}"));
      await act(async () => reject(new Error()));
      expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
    }
    act(() => useTreeStore.setState({ nodes: [other] }));
    rerender(table([other]));
    if (when === "保存中") await act(async () => reject(new Error()));
    expect(input).not.toBeInTheDocument();
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
    expect(getBeatDraft(field(null))).toBeUndefined();
  },
);

it("保存に失敗した稿は、列の非表示と Matrix の取外しでも残す", async () => {
  const save = vi.fn(() => Promise.reject(new Error()));
  const { rerender, unmount } = render(table(undefined, columns, save));
  const input = await openBeat(
    await screen.findByTestId("mx-cell-1-0"),
    "Add beat (with @太郎)",
  );
  await typeDraft(input, "@太郎 note");
  await act(() => userEvent.keyboard("{Enter}"));
  await act(async () => {});
  expect(save).toHaveBeenCalledOnce();
  expect(getBeatDraft(field(entry.id))?.failed).toBe(true);
  act(() => useMatrixStore.getState().toggleHiddenColumn(entry.id));
  rerender(table([other, scene], []));
  expect(getBeatDraft(field(entry.id))?.text).toBe("@太郎 note");
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
  unmount();
  expect(getBeatDraft(field(entry.id))?.text).toBe("@太郎 note");
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
  releaseBeatDraft(field(entry.id), getBeatDraft(field(entry.id))!);
});

it("画面切替で Matrix を外すと入力中の稿を解放する", async () => {
  const { unmount } = render(table());
  const input = await openBeat(
    await screen.findByText(scene.title),
    "Add beat to this scene",
  );
  await typeDraft(input, "note");
  unmount();
  expect(input).not.toBeInTheDocument();
  expect(getBeatDraft(field(null))).toBeUndefined();
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
});
