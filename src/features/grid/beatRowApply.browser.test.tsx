import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  beatDocOf,
  clearAllUnplacedBeatBases,
  getUnplacedBeatBasis,
  recordUnplacedBeatBasis,
} from "@/features/editor/beat/unplacedBeatBasis";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { GridPanel } from "./GridPanel";
import { refreshBeatRowFirst } from "./beatRowRefresh";
import { readBeatRows } from "./readBeatRows";

vi.mock("@tanstack/react-virtual", (original) => original());
vi.mock("./useGridPanelLifecycle", () => ({ useGridPanelLifecycle: vi.fn() }));
vi.mock("@/features/codex/useEnsureCodexTypeColors", () => ({
  useEnsureCodexTypeColors: vi.fn(),
}));
vi.mock("./readBeatRows", () => ({ readBeatRows: vi.fn() }));

// 本番の受け手（GridPanel の登録）を通す試験。受け手は差し替えない。
const chapter = makeNodeData({ id: "ch", nodeType: "folder" });
const scene = makeNodeData({ id: "a", parentId: chapter.id });
const read = vi.mocked(readBeatRows);

const oldBeat = {
  id: "a1",
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "古い" }],
};
const newBeat = {
  id: "a2",
  beatType: "free" as const,
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "新しい" }],
};

const frames = async () => {
  for (let n = 0; n < 3; n++) {
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
  }
};
const panel = () => (
  <div className="fixed left-0 top-0 h-[480px] w-[760px]">
    <GridPanel isActive />
  </div>
);

beforeEach(() => {
  publishCurrentProjectId(scene.projectId);
  setCurrentWorkspaceIdentity({ path: "/grid.gdx", openRevision: 1 });
  useTreeStore.setState({
    projectId: scene.projectId,
    hydratedProjectId: scene.projectId,
    hydratedWorkspaceOpenRevision: 1,
    nodes: [chapter, scene],
    nodePreviews: {
      a: { placed: null, unplaced: '["古い"]', unplacedBeatIds: ["a1"] },
    },
  });
  clearAllUnplacedBeatBases();
  useUnplacedBeatsStore.setState({ sceneBeats: {} });
  read.mockReset();
});

afterEach(() => {
  cleanup();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

it("本番の受け手: 見えているカードの読み直しで、一覧・表示・基点が同じ行から更新される", async () => {
  useUnplacedBeatsStore.getState().setBeats(scene.id, [oldBeat], "load");
  recordUnplacedBeatBasis(scene.id, 1, beatDocOf([oldBeat]));
  read.mockResolvedValue(
    new Map([
      [
        scene.id,
        {
          id: scene.id,
          projectId: scene.projectId,
          parentId: chapter.id,
          nodeType: "scene",
          archivedAt: null,
          fileBacked: false,
          version: 2,
          beats: [newBeat],
        },
      ],
    ]),
  );

  render(panel());
  await frames();
  await act(async () => {
    await refreshBeatRowFirst(scene.id);
  });

  expect(
    useUnplacedBeatsStore
      .getState()
      .getBeats(scene.id)
      .map((beat) => beat.id),
  ).toEqual(["a2"]);
  expect(getUnplacedBeatBasis(scene.id)).toEqual({
    version: 2,
    doc: beatDocOf([newBeat]),
  });
  expect(useTreeStore.getState().nodePreviews[scene.id]?.unplaced).toBe(
    '["新しい"]',
  );
});
