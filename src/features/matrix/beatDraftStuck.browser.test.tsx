import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { useCodexStore } from "@/features/codex/codexStore";
import { beginEntryExclusion } from "@/features/codex/entryExclusion";
import { gridBeatScope } from "@/features/editor/beat/gridBeatMutationQueue";
import { useTreeStore } from "@/features/tree/treeStore";
import { hasUnresolvedMatrixBeatDrafts } from "@/lib/editorQuiescence";
import { makeNodeData } from "@/test-utils/nodeFixture";
import {
  finishBeatDraft,
  getBeatDraft,
  releaseBeatDraft,
} from "./beatDraft";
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
