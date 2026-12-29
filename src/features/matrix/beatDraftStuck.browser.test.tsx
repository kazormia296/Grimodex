import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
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
  useTreeStore.setState({ nodes: [], isLoading: false });
  useMatrixStore.setState({ hiddenColumnIds: [] });
  useCodexStore.setState({ completionTargets: [] });
  for (const key of [field(null), field(entry.id)]) {
    const draft = getBeatDraft(key);
    if (draft) await finishBeatDraft(key, draft);
  }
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

it("外部の folder 削除で配下の場面の保存失敗稿を解放し、再読込だけでは保つ", async () => {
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
  const treeProjectId = useTreeStore.getState().projectId;
  useTreeStore.setState({
    projectId,
    reloadTreeOrThrow: async () => {
      useTreeStore.setState({ isLoading: true });
      useTreeStore.setState({ nodes: [other], isLoading: false });
    },
  });
  const base = {
    id: 1,
    sequence: 1,
    eventUid: "uid",
    sessionId: "other",
    projectId,
    domain: "tree",
    entityType: "tree_node",
    sceneId: null,
    timestamp: Date.now(),
    prevHash: "0",
    hash: "1",
  };
  try {
    // 再読込だけ（削除の行なし）では、一時的に消えた場面の稿を保つ。
    await processExternalEventsForTest(
      [
        {
          ...base,
          opType: "tree.node.patch",
          entityId: other.id,
          payload: "{}",
        },
      ],
      projectId,
    );
    expect(getBeatDraft(field(entry.id))?.failed).toBe(true);
    // 木の folder の削除（payload は根の id だけ）。配下の場面は再読込で消える。
    await processExternalEventsForTest(
      [
        {
          ...base,
          opType: "tree.node.delete",
          entityId: "folder-1",
          payload: JSON.stringify({ id: "folder-1" }),
        },
      ],
      projectId,
    );
    // 木の判定は非同期（treeStore を遅延 import する）なので、次の turn を待つ。
    await vi.waitFor(() =>
      expect(getBeatDraft(field(entry.id))).toBeUndefined(),
    );
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  } finally {
    stopExternalWriteFeed();
    useTreeStore.setState({ reloadTreeOrThrow, projectId: treeProjectId });
  }
});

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
