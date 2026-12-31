// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _clearProvidersForTests,
  registerProvider,
} from "../providers/registry";
import {
  _resetReindexProgressForTests,
  useReindexProgressStore,
} from "@/features/semantic-search/reindexProgressStore";
import { semanticSearchProvider } from "../providers/semanticSearchProvider";
import { usePanelStore } from "../store/commandCenterStore";
import type {
  CommandCenterProvider,
  CommandCenterSection,
  ProviderSearchContext,
} from "../providers/types";
import { useCommandCenterSearch } from "./useCommandCenterSearch";

function makeProvider(
  id: string,
  options: {
    order?: number;
    hideWhenEmpty?: boolean;
    search?: (ctx: ProviderSearchContext) => Promise<CommandCenterSection>;
  } = {},
): CommandCenterProvider {
  return {
    id,
    order: options.order ?? 1,
    title: id,
    hideWhenEmpty: options.hideWhenEmpty ?? true,
    search:
      options.search ??
      (async (ctx) => ({
        id,
        title: id,
        order: options.order ?? 1,
        items: [
          {
            id: `${id}:0`,
            kind: "lexical-scene",
            title: `${id} for "${ctx.query}"`,
            onSelect: () => {},
          },
        ],
      })),
  };
}

function resetStore() {
  usePanelStore.getState().reset();
  usePanelStore.getState().setDescriptionMode(false);
}

describe("useCommandCenterSearch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetStore();
  });

  afterEach(() => {
    cleanup();
    _resetReindexProgressForTests();
    vi.useRealTimers();
    _clearProvidersForTests();
  });

  it("parses search text and exclusion tokens into the panel store", () => {
    renderHook(() => useCommandCenterSearch(usePanelStore));
    act(() => {
      usePanelStore.getState().setQuery("chapter -rain");
    });

    expect(usePanelStore.getState()).toMatchObject({
      parsedQuery: "chapter",
      excludes: ["rain"],
    });
    expect(usePanelStore.getState()).not.toHaveProperty("mode");
  });

  it("invokes providers with the trimmed query after debounce", async () => {
    const search = vi.fn<
      (ctx: ProviderSearchContext) => Promise<CommandCenterSection>
    >(async () => ({
      id: "lexical",
      title: "lexical",
      order: 1,
      items: [
        {
          id: "x",
          kind: "lexical-scene",
          title: "hit",
          onSelect: () => {},
        },
      ],
    }));
    registerProvider(makeProvider("lexical", { search }));
    renderHook(() => useCommandCenterSearch(usePanelStore, { limit: 10 }));

    act(() => {
      usePanelStore.getState().setQuery("邂逅");
    });
    expect(search).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0]).toMatchObject({
      query: "邂逅",
      limit: 10,
    });
    expect(search.mock.calls[0][0]).not.toHaveProperty("mode");
    expect(usePanelStore.getState().sections[0].items[0].id).toBe("x");
  });

  it("shows a loading section while debounce is pending", () => {
    registerProvider(makeProvider("lexical"));
    renderHook(() => useCommandCenterSearch(usePanelStore));
    act(() => {
      usePanelStore.getState().setQuery("x");
    });

    expect(usePanelStore.getState().sections[0].state?.kind).toBe("loading");
  });

  it("discards stale responses when the query changes mid-flight", async () => {
    let resolveFirst: ((value: CommandCenterSection) => void) | undefined;
    const search = vi.fn((ctx: ProviderSearchContext) => {
      if (ctx.query === "first") {
        return new Promise<CommandCenterSection>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        id: "lexical",
        title: "lexical",
        order: 1,
        items: [
          {
            id: "second",
            kind: "lexical-scene" as const,
            title: "second",
            onSelect: () => {},
          },
        ],
      });
    });
    registerProvider(makeProvider("lexical", { search }));
    renderHook(() => useCommandCenterSearch(usePanelStore));

    act(() => {
      usePanelStore.getState().setQuery("first");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    act(() => {
      usePanelStore.getState().setQuery("second");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    act(() => {
      resolveFirst?.({
        id: "lexical",
        title: "lexical",
        order: 1,
        items: [
          {
            id: "first",
            kind: "lexical-scene",
            title: "first",
            onSelect: () => {},
          },
        ],
      });
    });
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(
      usePanelStore.getState().sections[0].items.map((item) => item.id),
    ).toEqual(["second"]);
  });

  it("clears all sections when the query becomes empty", async () => {
    registerProvider(makeProvider("lexical"));
    renderHook(() => useCommandCenterSearch(usePanelStore));
    act(() => {
      usePanelStore.getState().setQuery("hello");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(usePanelStore.getState().sections).toHaveLength(1);

    act(() => {
      usePanelStore.getState().setQuery("");
    });
    expect(usePanelStore.getState().sections).toEqual([]);
  });

  it("reuses a superset result when limit decreases for the same query", async () => {
    const search = vi.fn<
      (ctx: ProviderSearchContext) => Promise<CommandCenterSection>
    >(async () => ({
      id: "lexical",
      title: "lexical",
      order: 1,
      items: [],
    }));
    registerProvider(makeProvider("lexical", { search, hideWhenEmpty: false }));
    const { rerender } = renderHook(
      ({ limit }: { limit: number }) =>
        useCommandCenterSearch(usePanelStore, { limit }),
      { initialProps: { limit: 10 } },
    );

    act(() => {
      usePanelStore.getState().setQuery("hello");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    rerender({ limit: 50 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    rerender({ limit: 10 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    rerender({ limit: 50 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(search).toHaveBeenCalledTimes(2);
  });

  it("再索引終了時の再取得中も閲覧中の結果を残し、検索語の変更時だけ消す", async () => {
    const progress = useReindexProgressStore.getState();
    progress.begin("workspace", 1, "p1", "run");
    const search = vi.fn(makeProvider("semantic").search);
    registerProvider({ ...semanticSearchProvider, search });
    renderHook(() => useCommandCenterSearch(usePanelStore));
    act(() => usePanelStore.getState().setQuery("hello"));
    await act(() => vi.advanceTimersByTimeAsync(300));
    const first = usePanelStore.getState().sections[0];
    expect(first.items).toHaveLength(1);
    act(() => progress.finish("run"));
    expect(usePanelStore.getState().sections[0]).toBe(first);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(search).toHaveBeenCalledTimes(2);
    act(() => usePanelStore.getState().setQuery("next"));
    expect(usePanelStore.getState().sections[0].items).toEqual([]);
  });

  it.each(["finish", "fail"] as const)(
    "検索中に再索引が終了したら旧応答を破棄し、最新の結果だけを残す (%s)",
    async (end) => {
      const progress = useReindexProgressStore.getState();
      progress.begin("workspace", 1, "p1", "run");
      let resolveOld!: (section: CommandCenterSection) => void;
      const search = vi
        .fn(makeProvider("semantic").search)
        .mockImplementationOnce(
          () =>
            new Promise<CommandCenterSection>((resolve) => {
              resolveOld = resolve;
            }),
        );
      registerProvider({ ...semanticSearchProvider, search });
      renderHook(() => useCommandCenterSearch(usePanelStore));
      act(() => usePanelStore.getState().setQuery("hello"));
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledOnce();
      act(() => progress[end]("run"));
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(search).toHaveBeenCalledTimes(2);
      expect(search.mock.calls[0][0].signal.aborted).toBe(true);
      await act(async () => {
        resolveOld({ id: "semantic", title: "old", order: 2, items: [] });
      });
      expect(usePanelStore.getState().sections[0].items[0].id).toBe(
        "semantic:0",
      );
    },
  );

  it("再索引で検索中の文字検索はやり直さない", async () => {
    const progress = useReindexProgressStore.getState();
    progress.begin("workspace", 1, "p1", "run");
    let resolveLexical!: (section: CommandCenterSection) => void;
    const search = vi.fn(
      () =>
        new Promise<CommandCenterSection>((resolve) => {
          resolveLexical = resolve;
        }),
    );
    registerProvider(makeProvider("lexical", { search }));
    renderHook(() => useCommandCenterSearch(usePanelStore));
    act(() => usePanelStore.getState().setQuery("hello"));
    await act(() => vi.advanceTimersByTimeAsync(200));
    act(() => progress.finish("run"));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(search).toHaveBeenCalledOnce();
    await act(async () => {
      resolveLexical({ id: "lexical", title: "current", order: 1, items: [] });
    });
  });

  it("replaces partial semantic results on successful reindex without a query change", async () => {
    const progress = useReindexProgressStore.getState();
    progress.begin("workspace", 1, "p1", "run");
    const lexical = vi.fn(makeProvider("lexical").search);
    const sceneIds = ["first"];
    const search = vi.fn(async () => ({
      id: "semantic",
      title: "semantic",
      order: 2,
      items: sceneIds.map((id) => ({
        id,
        kind: "semantic-chunk" as const,
        title: id,
        onSelect: () => {},
      })),
    }));
    registerProvider(makeProvider("lexical", { search: lexical }));
    registerProvider({ ...semanticSearchProvider, search });
    renderHook(() => useCommandCenterSearch(usePanelStore));
    const results = () =>
      usePanelStore
        .getState()
        .sections.find((s) => s.id === "semantic")
        ?.items.map((item) => item.id);
    const flush = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });

    act(() => usePanelStore.getState().setQuery("hello"));
    await flush();
    expect(results()).toEqual(["first"]);
    sceneIds.push("last");
    act(() => progress.finish("old-run"));
    await flush();
    expect(results()).toEqual(["first"]);
    act(() => progress.finish("run"));
    await flush();
    expect(results()).toEqual(["first", "last"]);
    act(() => progress.finish("run"));
    await flush();
    expect(search).toHaveBeenCalledTimes(2);
    expect(lexical).toHaveBeenCalledTimes(1);

    sceneIds.push("saved-before-failure");
    act(() => {
      progress.begin("workspace", 1, "p1", "failed");
      progress.fail("failed");
    });
    await flush();
    expect(results()).toEqual(["first", "last", "saved-before-failure"]);
    act(() => progress.finish("failed"));
    await flush();
    expect(search).toHaveBeenCalledTimes(3);
    expect(lexical).toHaveBeenCalledTimes(1);
  });

  it("busts memo only for a provider whose cacheKeyExtras changed", async () => {
    let semanticToggle = false;
    const lexicalSearch = vi.fn<
      (ctx: ProviderSearchContext) => Promise<CommandCenterSection>
    >(async () => ({
      id: "lexical",
      title: "lexical",
      order: 1,
      items: [],
    }));
    const semanticSearch = vi.fn<
      (ctx: ProviderSearchContext) => Promise<CommandCenterSection>
    >(async () => ({
      id: "semantic",
      title: "semantic",
      order: 2,
      items: [],
    }));
    registerProvider(
      makeProvider("lexical", {
        search: lexicalSearch,
        hideWhenEmpty: false,
      }),
    );
    registerProvider({
      ...makeProvider("semantic", {
        order: 2,
        search: semanticSearch,
        hideWhenEmpty: false,
      }),
      cacheKeyExtras: () => `t=${semanticToggle ? 1 : 0}`,
    });
    renderHook(() => useCommandCenterSearch(usePanelStore, { limit: 10 }));
    act(() => {
      usePanelStore.getState().setQuery("hello");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    semanticToggle = true;
    act(() => {
      usePanelStore.getState().setDescriptionMode(true);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(lexicalSearch).toHaveBeenCalledTimes(1);
    expect(semanticSearch).toHaveBeenCalledTimes(2);
  });

  it("writes an error state when a provider throws", async () => {
    registerProvider(
      makeProvider("lexical", {
        hideWhenEmpty: false,
        search: async () => {
          throw new Error("boom");
        },
      }),
    );
    renderHook(() => useCommandCenterSearch(usePanelStore));
    act(() => {
      usePanelStore.getState().setQuery("hello");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(usePanelStore.getState().sections[0].state).toEqual({
      kind: "error",
      message: "boom",
    });
  });
});
