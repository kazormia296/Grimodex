import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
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

async function leaveDraft(input: HTMLElement, text: string) {
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  await act(() => userEvent.keyboard("note"));
  expect(input).toHaveValue(text);
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
}

// 決定が出たら期待を反転する。
it("直す前の観測：場面削除の時、稿は解放されず、開き直せない", async () => {
  const { rerender } = render(table());
  const input = await openBeat(
    await screen.findByText(scene.title),
    "Add beat to this scene",
  );
  await leaveDraft(input, "note");
  expect(screen.getByTestId("mx-cell-1-0")).toBeVisible();

  rerender(table([other]));
  expect(screen.queryByText(scene.title)).not.toBeInTheDocument();
  expect(screen.queryByTestId("mx-cell-1-0")).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  const remaining = await openBeat(
    screen.getByTestId("mx-cell-0-0"),
    "Add beat (with @太郎)",
  );
  expect(remaining).toHaveValue("@太郎 ");
  expect(getBeatDraft(field(null))?.text).toBe("note");
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
});

it("直す前の観測：列が非表示の時、稿は解放されず、開き直せない", async () => {
  const { rerender } = render(table());
  const input = await openBeat(
    await screen.findByTestId("mx-cell-1-0"),
    "Add beat (with @太郎)",
  );
  await leaveDraft(input, "@太郎 note");

  rerender(table([other, scene], []));
  expect(screen.queryByText(entry.name)).not.toBeInTheDocument();
  expect(screen.queryByTestId("mx-cell-1-0")).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  const header = await openBeat(
    screen.getByText(scene.title),
    "Add beat to this scene",
  );
  expect(header).toHaveValue("");
  expect(getBeatDraft(field(entry.id))?.text).toBe("@太郎 note");
  expect(hasUnresolvedMatrixBeatDrafts()).toBe(true);
});
