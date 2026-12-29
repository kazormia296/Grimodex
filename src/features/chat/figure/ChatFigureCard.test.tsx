// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { notifyCodexRelationsChanged } from "@/features/codex/codexRelationEvents";
import { useCodexStore } from "@/features/codex/codexStore";
import ChatFigureCard from "./ChatFigureCard";
import { star } from "./chatFigure.fixture";

const { targets, relations } = vi.hoisted(() => ({
  targets: vi.fn(),
  relations: vi.fn(),
}));
vi.mock("@/features/codex/api", () => ({
  listCodexEntries: async () => [],
  listCodexMatchTargets: targets,
}));
vi.mock("@/features/codex/typeApi", () => ({ listCodexTypes: async () => [] }));
vi.mock("@/features/codex/codexRelationApi", () => ({
  listCodexRelations: relations,
}));

const base = star(3);
const figure = { ...base, edges: [{ ...base.edges[0], label: "友人" }] };
const entry = { id: "entry-0", name: "現在名", type: "person" };
const friend = { id: "entry-1", name: "相手", type: "person" };
const relation = {
  fromCodexId: entry.id,
  toCodexId: friend.id,
  directionality: "directed",
  label: "友人",
  inverseLabel: null,
};
const load = () => useCodexStore.getState().loadEntries();
const toggle = () => fireEvent.click(screen.getByText("文字で見る"));
const dash = () =>
  screen
    .getByRole("group")
    .querySelector("path[stroke]")!
    .getAttribute("stroke-dasharray");

beforeEach(() => {
  publishCurrentProjectId("a");
  useCodexStore.getState().resetForProject();
  relations.mockReset().mockResolvedValue([]);
  targets.mockReset().mockResolvedValue([entry, friend]);
});
afterEach(() => {
  act(() => publishCurrentProjectId(null));
});

it("読込前・読込中・失敗時は図と一覧で控えの名前だけを表示し、空一覧の確定後に削除を示す", async () => {
  render(<ChatFigureCard figure={figure} />);
  toggle();
  const expectPending = () => {
    expect(screen.getAllByText("項目0")).toHaveLength(2);
    expect(screen.queryByText(/作品から消えています/)).toBeNull();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  };
  expectPending();
  await act(load);
  expect(screen.getAllByRole("button", { name: "現在名" })).toHaveLength(2);
  let fail!: () => void;
  targets.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = () => reject(new Error("unavailable"));
    }),
  );
  let loading!: Promise<void>;
  act(() => {
    loading = load();
  });
  expectPending();
  await act(async () => {
    fail();
    await loading;
  });
  expectPending();
  targets.mockResolvedValueOnce([]);
  await act(load);
  expect(screen.getAllByText("項目0（作品から消えています）")).toHaveLength(2);
  act(() => useCodexStore.getState().resetForProject());
  expectPending();
});

it("項目の削除・復元で線を照合し直し、結果が届くまで前の分類を保つ", async () => {
  await load();
  let finish!: (rows: unknown[]) => void;
  relations.mockResolvedValueOnce([relation]).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  render(<ChatFigureCard figure={figure} />);
  toggle();
  expect(await screen.findByText(/登録済み/)).toBeTruthy();
  // 項目が入れ替わり、図の中の件数が変わらない場合も照合する。
  targets.mockResolvedValueOnce([
    friend,
    { ...entry, id: "entry-2", name: "別人" },
  ]);
  await act(load);
  expect(screen.queryByRole("button", { name: "現在名" })).toBeNull();
  expect(screen.getAllByText("項目0（作品から消えています）")).toHaveLength(2);
  expect(screen.getByText(/登録済み/)).toBeTruthy();
  expect(dash()).toBeNull();
  await act(() => finish([]));
  expect(screen.getByText(/AIの読み/)).toBeTruthy();
  expect(dash()).toBe("6 4");
  relations.mockResolvedValueOnce([relation]);
  await act(load);
  expect(screen.getAllByRole("button", { name: "現在名" })).toHaveLength(2);
  expect(screen.getByText(/登録済み/)).toBeTruthy();
  expect(dash()).toBeNull();
});

it("照合前と作品・図の切替直後は点線で、前の照合の失敗も反映しない", async () => {
  await load();
  let finish!: (rows: unknown[]) => void;
  let fail!: () => void;
  relations.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        finish = resolve;
        fail = () => reject(new Error("unavailable"));
      }),
  );
  const view = render(<ChatFigureCard figure={figure} />);
  toggle();
  const expectUnknown = () => {
    expect(dash()).toBe("2 4");
    expect(screen.queryByText(/登録済み|AIの読み/)).toBeNull();
  };
  expectUnknown();
  await act(() => finish([relation]));
  expect(dash()).toBeNull();
  act(() => publishCurrentProjectId("b"));
  expectUnknown();
  expect(screen.getAllByText("項目0")).toHaveLength(2);
  expect(relations).toHaveBeenLastCalledWith("b");
  const failB = fail;
  act(() => publishCurrentProjectId("a"));
  expectUnknown();
  await act(() => finish([relation]));
  await act(failB);
  expect(screen.getByText(/登録済み/)).toBeTruthy();
  act(() => notifyCodexRelationsChanged("a"));
  const failOld = fail;
  act(() => notifyCodexRelationsChanged("a"));
  await act(() => finish([]));
  await act(failOld);
  expect(screen.getByText(/AIの読み/)).toBeTruthy();
  view.rerender(<ChatFigureCard figure={{ ...figure, title: "別の図" }} />);
  toggle();
  expectUnknown();
  await act(fail);
  expectUnknown();
});
