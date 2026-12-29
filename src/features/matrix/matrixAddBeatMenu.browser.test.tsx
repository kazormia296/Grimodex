import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { MatrixTable } from "./MatrixTable";

// test-setup-browser.ts の全行描画モックではなく、実際の行・列を測る。
vi.mock("@tanstack/react-virtual", (importOriginal) => importOriginal());

const chapter = makeNodeData({ id: "ch1", title: "第1章", nodeType: "folder" });
const scene = makeNodeData({ id: "s1", title: "場面1", parentId: chapter.id });
const entry = { id: "e1", name: "太郎", type: "character" };
const noop = () => {};
const asyncNoop = async () => {};

async function observeMenu(trigger: () => Promise<HTMLElement>, name: string) {
  const onAddBeat = vi.fn(asyncNoop);
  const onAddScene = vi.fn(asyncNoop);
  render(
    <div className="fixed left-0 top-0 flex h-[400px] w-[600px] flex-col">
      <MatrixTable
        rows={[
          { node: chapter, depth: 0, isFolder: true },
          { node: scene, depth: 1, isFolder: false },
        ]}
        columns={[{ key: entry.id, entry, isSectionHeader: false }]}
        cellMap={new Map()}
        beatPovCache={new Set()}
        displayMode="dot"
        showMode="codex-characters"
        onOpenScene={noop}
        onPin={asyncNoop}
        onRemovePin={asyncNoop}
        onAddBeat={onAddBeat}
        onAddScene={onAddScene}
        onRenameNode={noop}
        onRevealInScenes={noop}
        onRevealInGrid={noop}
      />
    </div>,
  );

  const target = await trigger();
  await act(() => userEvent.click(target, { button: "right" }));
  const item = screen.getByRole("button", { name });
  expect(item).toBeVisible();
  expect(screen.queryAllByRole("textbox")).toHaveLength(0);
  const events: string[] = [];
  item.addEventListener("mousedown", () => events.push("mousedown"));
  item.addEventListener("click", () => events.push("click"));

  // Portal が同じ描画フレーム内に消えても、追加された部分木から欄を数える。
  const added = new Set<Element>();
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches("input, textarea")) added.add(node);
        node.querySelectorAll("input, textarea").forEach((el) => added.add(el));
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    await act(() => userEvent.click(item, { position: { x: 10, y: 10 } }));
    expect(events).toEqual(["mousedown", "click"]);
    expect(item).not.toBeInTheDocument();
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    observer.disconnect();
  }

  const fields = screen.queryAllByRole("textbox");
  expect(onAddBeat).not.toHaveBeenCalled();
  expect(onAddScene).not.toHaveBeenCalled();
  if (fields.length === 1) {
    expect(fields[0]).toBeVisible();
    expect(fields[0]).toHaveFocus();
    await act(() => userEvent.keyboard("note{Enter}"));
    expect(fields[0]).not.toBeInTheDocument();
  }
  return {
    inserted: added.size,
    fields: fields.length,
    beats: onAddBeat.mock.calls,
    scenes: onAddScene.mock.calls,
  };
}

const beatMenus = [
  [
    "場面の行見出し",
    () => screen.findByText(scene.title),
    "Add beat to this scene",
    "note",
  ],
  [
    "項目セル",
    () => screen.findByTestId("mx-cell-1-0"),
    "Add beat (with @太郎)",
    "@太郎 note",
  ],
] as const;

it.each(beatMenus)(
  "本体の窓: %s → ビート追加で入力欄が開き、Enter で確定できる",
  async (_, trigger, name, text) => {
    expect(await observeMenu(trigger, name)).toEqual({
      inserted: 1,
      fields: 1,
      beats: [[scene.id, text]],
      scenes: [],
    });
  },
);

it.each(beatMenus)(
  "別窓: %s → ビート追加で入力欄を開かない",
  async (_, trigger, name) => {
    const originalUrl = location.href;
    history.replaceState(history.state, "", "?window=panel&panel=matrix");
    try {
      expect(await observeMenu(trigger, name)).toEqual({
        inserted: 0,
        fields: 0,
        beats: [],
        scenes: [],
      });
    } finally {
      history.replaceState(history.state, "", originalUrl);
    }
  },
);

it("現状の観測（対照）: 章の行見出し → 場面追加は入力して Enter で確定できる", async () => {
  expect(
    await observeMenu(
      () => screen.findByText(chapter.title),
      "Add scene to 第1章",
    ),
  ).toEqual({
    inserted: 1,
    fields: 1,
    beats: [],
    scenes: [[chapter.id, null, "note"]],
  });
});
