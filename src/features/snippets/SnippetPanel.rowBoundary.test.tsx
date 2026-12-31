// @vitest-environment happy-dom
import type { ReactNode } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SnippetPanel } from "./SnippetPanel";

const state = vi.hoisted(() => ({
  entries: [
    {
      id: "a",
      title: "正常な断片",
      content: "A",
      tagsCache: null as string | null,
    },
    {
      id: "b",
      title: "別の断片",
      content: "B",
      tagsCache: null as string | null,
    },
  ],
  sourceFilter: "all",
  sortOrder: "recent",
  searchQuery: "",
  ensureEntriesLoaded: vi.fn(),
  setSelectedSnippet: vi.fn(),
}));
vi.mock("./snippetStore", () => ({
  useSnippetStore: (select: (s: typeof state) => unknown) => select(state),
}));
vi.mock("./SnippetDetailContent", () => ({ SnippetDetailContent: () => null }));
vi.mock("./SnippetContextMenu", () => ({ SnippetContextMenu: () => null }));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (select: (s: unknown) => unknown) => select({ nodes: [] }),
}));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => children,
  ResizablePanel: ({ children }: { children: ReactNode }) => children,
  ResizableHandle: () => null,
}));

describe("断片一覧のタグ", () => {
  afterEach(cleanup);
  it.each([null, "[]", "[", "null", "[null]", "{}", ""])(
    "一件が %j でもほかの断片を開ける",
    (raw) => {
      state.entries[1]!.tagsCache = raw;
      render(<SnippetPanel />);
      expect(screen.getByText("正常な断片")).toBeVisible();
      expect(screen.getByText("A")).toBeVisible();
      expect(screen.getByText("B")).toBeVisible();
      const card = screen.getByRole("group", { name: "別の断片" });
      if (raw === null || raw === "[]") {
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
      } else {
        expect(within(card).getByRole("status")).toBeVisible();
      }
      fireEvent.click(card);
      expect(state.setSelectedSnippet).toHaveBeenLastCalledWith(
        state.entries[1],
      );
      expect(state.entries[1]!.tagsCache).toBe(raw);
    },
  );

  it("混在するタグのうち不正な要素だけを除き、元の値は保持する", () => {
    const raw = JSON.stringify([
      { name: "伏線", color: "red" },
      null,
      { name: { text: "不正" }, color: null },
      { name: "不正な色", color: {} },
      42,
      "抽出時のタグ",
      { name: "人物", color: null },
    ]);
    state.entries[1]!.tagsCache = raw;
    render(<SnippetPanel />);
    const card = within(screen.getByRole("group", { name: "別の断片" }));
    expect(card.getByText("伏線")).toHaveStyle({ backgroundColor: "red" });
    expect(card.getByText("抽出時のタグ")).toBeVisible();
    expect(card.getByText("人物")).toBeVisible();
    expect(card.queryByText("不正な色")).not.toBeInTheDocument();
    expect(card.getByRole("status")).toBeVisible();
    expect(state.entries[1]!.tagsCache).toBe(raw);
  });
});
