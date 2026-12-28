import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { gridBeatScope } from "@/features/editor/beat/gridBeatMutationQueue";
import { hasUnresolvedMatrixBeatDrafts } from "@/lib/editorQuiescence";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { finishBeatDraft, getBeatDraft } from "./beatDraft";
import { MatrixTable } from "./MatrixTable";

vi.mock("@tanstack/react-virtual", (importOriginal) => importOriginal());

const other = makeNodeData({ id: "s0", title: "場面0" });
const scene = makeNodeData({ id: "s1", title: "場面1" });
const entry = { id: "e1", name: "太郎", type: "character" };
const columns = [{ key: entry.id, entry, isSectionHeader: false as const }];
const noop = () => {};
const asyncNoop = async () => {};

function table(scenes = [other, scene], visibleColumns = columns) {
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
        onAddBeat={asyncNoop}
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

afterEach(async () => {
  cleanup();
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
