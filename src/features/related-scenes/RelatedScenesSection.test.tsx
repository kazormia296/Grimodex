// @vitest-environment happy-dom
import { useLayoutEffect } from "react";
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  render,
  act,
  screen,
  cleanup,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { useProjectStore } from "@/features/project/projectStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTreeStore } from "@/features/tree/treeStore";
import { useSemanticNavStore } from "@/features/semantic-search/semanticNavStore";
import type { RelatedScene } from "./selectRelatedScenes";
import type { Nir1RelatedScenesFetchResult } from "./nir1RelatedScenesFetchTypes";
import type { Nir1RelatedScenesSession } from "./nir1RelatedScenesSession";

vi.mock("./fetchRelatedScenes", () => ({
  fetchRelatedPastScenes: vi.fn(),
  RELATED_SCENES_MAX: 8,
  RELATED_SCENES_FETCH_LIMIT: 30,
}));

vi.mock("./nir1RelatedScenesApi", () => ({
  listenRelatedScenesIndexReady: vi.fn(async () => () => {}),
  listenRelatedScenesGraphReady: vi.fn(async () => () => {}),
  qualifyNir1Evidence: vi.fn(),
}));

import { fetchRelatedPastScenes } from "./fetchRelatedScenes";
import { RelatedScenesSection } from "./RelatedScenesSection";

const mockFetch = vi.mocked(fetchRelatedPastScenes);

function rawResult(scenes: RelatedScene[]): Nir1RelatedScenesFetchResult {
  return {
    status: "completed",
    rawStatus: "completed",
    origin: null,
    queryBinding: "binding",
    initialSnapshot: null,
    completion: null,
    rawScenes: scenes,
    result: { kind: "raw", scenes, ir: { status: "empty" } },
    session: null,
    timing: { tFetchMs: 0, tRawReadyMs: 1, tReturnMs: 1 },
  };
}

function setActive(id: string) {
  useTreeStore.setState({ activeSceneId: id });
}

/** 過去判定と遷移に必要な最小ノードを読書順に積む。 */
function seedNodes(ids: string[]) {
  useTreeStore.setState({
    nodes: ids.map((id, index) => ({
      id,
      nodeType: "scene",
      parentId: null,
      sortOrder: String(index).padStart(3, "0"),
    })),
  } as never);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useSemanticNavStore.setState({ pendingJump: null });
  seedNodes([]);
  setActive("");
});

afterEach(() => {
  cleanup();
  usePhaseStore.setState({
    resolutionMode: usePhaseStore.getInitialState().resolutionMode,
  });
  useProjectStore.setState({ currentProjectId: null });
  useWorkspaceStore.setState({
    activeWorkspacePath: null,
    workspaceOpenRevision: 0,
  });
  vi.useRealTimers();
});

// Complete listener registration, then advance the real hook's debounce.
// Rendering assertions must not depend on host scheduling during the full suite.
async function finishFetch() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
}

describe("RelatedScenesSection", () => {
  it.each([
    {
      count: 6,
      additions: ["rule-a", "rule-b"],
      keep: 6,
      tail: ["rule-a", "rule-b"],
    },
    {
      count: 7,
      additions: ["rule-a", "rule-b"],
      keep: 6,
      tail: ["rule-a", "rule-b"],
    },
    {
      count: 8,
      additions: ["rule-a", "rule-b"],
      keep: 6,
      tail: ["rule-a", "rule-b"],
    },
    { count: 8, additions: ["base-7", "rule-a"], keep: 7, tail: ["rule-a"] },
    { count: 7, additions: ["rule-a", "rule-a"], keep: 7, tail: ["rule-a"] },
    { count: 8, additions: [], keep: 8, tail: [] },
  ])(
    "fits rule rows after $count normal rows with $additions",
    async ({ count, additions, keep, tail }) => {
      const scenes = Array.from({ length: count }, (_, i) => ({
        sceneId: `base-${i}`,
        sceneTitle: `Kavor-${i}`,
        chunkText: "Zylar",
        score: 0.91,
      }));
      mockFetch.mockResolvedValue({
        ...rawResult(scenes),
        origin: {
          workspacePath: "/m3-related",
          openRevision: 1,
          projectId: "m3-project",
          querySceneId: "current",
          queryGeneration: 1,
        },
        ruleScenes: additions.map((sceneId) => ({
          sceneId,
          sceneTitle: "Qirin",
          synopsis: "Norel",
        })),
      });
      useProjectStore.setState({ currentProjectId: "m3-project" });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/m3-related",
        workspaceOpenRevision: 1,
      });
      seedNodes([...tail, "current"]);
      setActive("current");
      render(<RelatedScenesSection enabled />);
      await finishFetch();

      const rows = screen.getAllByTestId("related-scene-row");
      expect(
        rows.map((row) => row.getAttribute("data-related-scene-id")),
      ).toEqual([
        ...scenes.slice(0, keep).map(({ sceneId }) => sceneId),
        ...tail,
      ]);
      expect(rows[0].textContent).toBe("Kavor-091%Zylar");
      for (const row of rows.slice(keep)) {
        expect(row.textContent).toBe("QirinNorel");
        expect(row.querySelectorAll("button")).toHaveLength(1);
      }
      if (tail.length) {
        fireEvent.click(rows[keep].querySelector("button")!);
        expect(useTreeStore.getState().activeSceneId).toBe(tail[0]);
        expect(useSemanticNavStore.getState().pendingJump).toBeNull();
      }
    },
  );

  it.each(["story", "archive"] as const)(
    "removes the displayed rule row in the first %s render and blocks its old click",
    async (change) => {
      mockFetch.mockResolvedValue({
        ...rawResult([]),
        origin: {
          workspacePath: "/m3-related",
          openRevision: 1,
          projectId: "m3-project",
          querySceneId: "current",
          queryGeneration: 1,
        },
        ruleScenes: [
          { sceneId: "past", sceneTitle: "星玻璃", synopsis: "Vexa-7" },
        ],
      });
      useProjectStore.setState({ currentProjectId: "m3-project" });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/m3-related",
        workspaceOpenRevision: 1,
      });
      usePhaseStore.setState({ resolutionMode: "reading" });
      seedNodes(["past", "current"]);
      useTreeStore.setState(({ nodes }) => ({
        nodes: nodes.map((node) => ({
          ...node,
          storyTimeOrder: node.id === "past" ? "z" : "a",
        })),
      }));
      setActive("current");
      const visibleBeforeEffects: boolean[] = [];
      function ObserveSection() {
        const nodes = useTreeStore((state) => state.nodes);
        const mode = usePhaseStore((state) => state.resolutionMode);
        useLayoutEffect(() => {
          visibleBeforeEffects.push(screen.queryByText("星玻璃") !== null);
        }, [nodes, mode]);
        return <RelatedScenesSection enabled />;
      }
      render(<ObserveSection />);
      await finishFetch();
      const button = screen.getByRole("button", { name: /星玻璃/ });
      visibleBeforeEffects.length = 0;
      act(() => {
        if (change === "story") {
          usePhaseStore.getState().setResolutionMode("story");
        } else {
          useTreeStore.setState(({ nodes }) => ({
            nodes: nodes.map((node) =>
              node.id === "past" ? { ...node, archivedAt: "2026-01-01" } : node,
            ),
          }));
        }
        button.click();
        expect(useTreeStore.getState().activeSceneId).toBe("current");
      });
      expect(visibleBeforeEffects).toEqual([false]);
      expect(screen.queryByText("星玻璃")).toBeNull();
    },
  );

  it("アクティブシーンが無いときは検索せず、行を出さない", async () => {
    setActive("");
    render(<RelatedScenesSection enabled />);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId("related-scene-row")).toHaveLength(0);
  });

  it("無効 (enabled=false) のときは検索しない", () => {
    setActive("s2");
    render(<RelatedScenesSection enabled={false} />);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("関連過去シーンを行として描画し、スコアを%表示する", async () => {
    const scenes: RelatedScene[] = [
      {
        sceneId: "s1",
        sceneTitle: "井戸端の密談",
        chunkText: "エリカが鍵を渡した場面",
        score: 0.92,
      },
    ];
    mockFetch.mockResolvedValue(rawResult(scenes));
    setActive("s2");
    render(<RelatedScenesSection enabled />);

    await finishFetch();
    expect(screen.getByText("井戸端の密談")).toBeTruthy();
    expect(mockFetch).toHaveBeenCalledWith(
      "s2",
      expect.objectContaining({ mode: "hybrid" }),
    );
    expect(screen.getByText("92%")).toBeTruthy();
    expect(screen.getByText("エリカが鍵を渡した場面")).toBeTruthy();
  });

  it("折りたたむ (見出しクリック) と検索が止まり行が消える", async () => {
    const scenes: RelatedScene[] = [
      {
        sceneId: "s1",
        sceneTitle: "井戸端の密談",
        chunkText: "エリカが鍵を渡した場面",
        score: 0.92,
      },
    ];
    mockFetch.mockResolvedValue(rawResult(scenes));
    setActive("s2");
    render(<RelatedScenesSection enabled />);

    await finishFetch();
    const row = screen.getByText("井戸端の密談");
    expect(row).toBeTruthy();

    // 見出し(aria-expanded ボタン)をクリックして折りたたむ
    const header = screen.getByRole("button", { expanded: true });
    fireEvent.click(header);

    // 閉じる動き（CollapsibleSection）の後に外れる。動きは偽の時計では
    // 進まないので、ここからは本物の時計で待つ。
    vi.useRealTimers();
    await waitFor(() => {
      expect(screen.queryAllByTestId("related-scene-row")).toHaveLength(0);
    });
  });

  it("行クリックで requestJump + setActiveScene が走る (ジャンプ配線)", async () => {
    const scenes: RelatedScene[] = [
      {
        sceneId: "s1",
        sceneTitle: "井戸端の密談",
        chunkText: "エリカが鍵を渡した場面",
        score: 0.92,
      },
    ];
    mockFetch.mockResolvedValue(rawResult(scenes));
    seedNodes(["s1", "s2"]);
    setActive("s2");
    render(<RelatedScenesSection enabled />);

    await finishFetch();
    const row = screen.getByText("井戸端の密談");
    fireEvent.click(row);

    expect(useSemanticNavStore.getState().pendingJump).toEqual({
      sceneId: "s1",
      chunkText: "エリカが鍵を渡した場面",
    });
    expect(useTreeStore.getState().activeSceneId).toBe("s1");
  });

  it("削除済みシーン (tree に無い) の行クリックではジャンプしない", async () => {
    const scenes: RelatedScene[] = [
      {
        sceneId: "deleted",
        sceneTitle: "消えた章",
        chunkText: "もう存在しない本文",
        score: 0.9,
      },
    ];
    mockFetch.mockResolvedValue(rawResult(scenes));
    seedNodes(["s2"]); // "deleted" は tree に無い
    setActive("s2");
    render(<RelatedScenesSection enabled />);

    await finishFetch();
    const row = screen.getByText("消えた章");
    fireEvent.click(row);

    expect(useSemanticNavStore.getState().pendingJump).toBeNull();
    expect(useTreeStore.getState().activeSceneId).toBe("s2");
  });
});

describe("NIR interpretation display", () => {
  it("keeps Raw excerpt separate, shows full modality and never labels RRF as cosine percent", async () => {
    const raw = {
      sceneId: "s1",
      sceneTitle: "Bridge",
      chunkText: "Original prose",
      score: 0.92,
    };
    const result = rawResult([raw]);
    const ir = {
      sceneId: "s1",
      sceneTitle: "Bridge",
      irCosine: 0.91,
      interpretation: {
        summary: "The bridge may have fallen",
        actuality: "rumored",
        attribution: "the guard",
        narrativeFrame: "reported speech",
      },
      validatedEvidence: {
        excerpt: "Only verified evidence",
        navigationIdentity: "opaque",
      },
      review: "human-approved" as const,
      freshness: "fresh" as const,
    };
    mockFetch.mockResolvedValue({
      ...result,
      result: {
        kind: "fused",
        ir: { status: "available" },
        scenes: [
          {
            kind: "raw-ir",
            sceneId: "s1",
            sceneTitle: "Bridge",
            rank1: 1,
            raw,
            ir,
          },
        ],
      },
    });
    setActive("s2");
    render(<RelatedScenesSection />);
    await finishFetch();
    expect(screen.getByText("The bridge may have fallen")).toBeTruthy();
    expect(screen.getByText("Original prose")).toBeTruthy();
    expect(screen.getByText("rumored")).toBeTruthy();
    expect(screen.getByText("the guard")).toBeTruthy();
    expect(screen.getByText("reported speech")).toBeTruthy();
    expect(screen.getByTestId("nir1-evidence-link").textContent).toContain(
      "Only verified evidence",
    );
    expect(screen.queryByText("3%")).toBeNull();
    expect(screen.queryByText("92%")).toBeNull();
  });

  it("distinguishes unavailable IR from empty search and releases the displayed owner on collapse", async () => {
    const release = vi.fn();
    const value = rawResult([]);
    mockFetch.mockResolvedValue({
      ...value,
      result: {
        kind: "raw",
        scenes: [],
        ir: { status: "unavailable", reason: "index-unavailable" },
      },
      session: {
        release,
        subscribeInvalidation: () => () => {},
      } as unknown as Nir1RelatedScenesSession,
    });
    setActive("s2");
    render(<RelatedScenesSection />);
    await finishFetch();
    expect(screen.getByTestId("nir1-unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { expanded: true }));
    expect(release).toHaveBeenCalledOnce();
  });
});
