// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import { usePostEffectRunStore } from "@/features/post-effect/runStore";
import type { PostEffectRun } from "@/features/post-effect/types";
import { useTreeStore } from "@/features/tree/treeStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { useKouetsuStore, type KouetsuScope } from "../kouetsuStore";
import { DashboardStage } from "./DashboardStage";
import type { UnifiedIssue } from "./issueModel";

vi.mock("./issueActions", () => ({ runCategoryCheck: vi.fn() }));

const codex: PostEffectRun = {
  id: "c",
  projectId: "p1",
  effectType: "consistency",
  scopeType: "project",
  scopeTargetId: null,
  model: "test",
  promptVersion: "v1",
  inputHash: null,
  status: "completed",
  summary: null,
  errorMessage: null,
  startedAt: "2026-07-06 10:00:00",
  completedAt: "2026-07-06 10:01:00",
};
const intra = { ...codex, id: "i", effectType: "intra_scene_consistency" };
const pair = [codex, intra];
const failed = {
  ...codex,
  id: "c2",
  startedAt: "2026-07-06 10:02:00",
  status: "failed",
};
const partial = [failed, ...pair];
const scene = pair.map((r) => ({
  ...r,
  scopeType: "scene",
  scopeTargetId: "a",
}));
const folder = pair.map((r) => ({
  ...r,
  scopeType: "folder",
  scopeTargetId: "f",
}));

beforeEach(() => {
  useTreeStore.setState({
    activeSceneId: "a",
    nodes: [makeNodeData({ id: "f", nodeType: "folder" })],
  });
  usePostEffectRunStore.setState({ runs: {} });
  useKouetsuStore.setState({ scope: { type: "project" } });
});

function show(
  consistencyRuns: PostEffectRun[],
  open: UnifiedIssue[] = [],
  impactRuns: PostEffectRun[] = [],
) {
  const now = new Date().toISOString();
  render(
    <DashboardStage
      open={open}
      lastRuns={{
        consistency: now,
        intra_scene_consistency: now,
        typo_detection: now,
        impact_review: now,
      }}
      consistencyRuns={consistencyRuns}
      impactRuns={impactRuns}
    />,
  );
}

function tile(label = "整合性") {
  return within(
    screen.getByText(label).closest<HTMLElement>('[role="button"]')!,
  );
}

function expectUnrun() {
  const view = tile();
  expect(view.getByText("未実行")).toBeInTheDocument();
  expect(view.queryByText("問題なし")).toBeNull();
  expect(view.queryByText("たった今")).toBeNull();
  expect(view.getByRole("button", { name: "整合性: 実行" })).toHaveAttribute(
    "title",
    "実行",
  );
}

function expectOk() {
  const view = tile();
  expect(view.getByText("問題なし")).toBeInTheDocument();
  expect(view.getByRole("button", { name: "整合性: 再実行" })).toHaveAttribute(
    "title",
    "再実行",
  );
}

describe("影響タイル", () => {
  const done = { ...codex, effectType: "impact_review" };
  const skipped = {
    ...failed,
    effectType: "impact_review",
    errorMessage: "1/2",
  };

  it.each(["failed", "cancelled", "running"])(
    "完了後の最新の実行が %s なら影響なしを示さない",
    (status) => {
      show([], [], [{ ...skipped, status }, done]);
      expect(tile("影響レビュー").getByText("未実行")).toBeInTheDocument();
      expect(tile("影響レビュー").queryByText("影響なし")).toBeNull();
    },
  );

  it("最新の同じ秒に部分失敗が混じれば未実行を示す", () => {
    show([], [], [done, { ...skipped, startedAt: done.startedAt }]);
    expect(tile("影響レビュー").getByText("未実行")).toBeInTheDocument();
  });

  it("部分失敗の後に完了すれば影響なしを示す", () => {
    show([], [], [{ ...done, startedAt: "2026-07-06 10:03:00" }, skipped]);
    expect(tile("影響レビュー").getByText("影響なし")).toBeInTheDocument();
  });

  it("履歴が完了でも実行中は影響なしを示さない", () => {
    show([], [], [done]);
    act(() =>
      usePostEffectRunStore.getState().begin({
        runId: "impact-2",
        projectId: "p1",
        effectType: "impact_review",
        scopeType: "project",
        scopeTargetId: null,
      }),
    );
    expect(tile("影響レビュー").getByText("未実行")).toBeInTheDocument();
  });

  it("対象外の場面があっても保存済みの指摘を数える", () => {
    show([], [{ cat: "impact", sev: "high" } as UnifiedIssue], [skipped, done]);
    expect(tile("影響レビュー").getByText("1")).toBeInTheDocument();
  });
});

describe("整合性タイル", () => {
  it("完了後の実行が失敗したときは未実行を示す", () => {
    show(partial);
    expectUnrun();
  });

  it.each(pair)("$effectType だけが完了したときは未実行を示す", (run) => {
    show([run]);
    expectUnrun();
  });

  it.each(["cancelled", "running"])(
    "完了後に %s なら未実行を示す",
    (status) => {
      show([{ ...failed, status }, ...pair]);
      expectUnrun();
    },
  );

  it("最新の同じ秒に完了と失敗があるときは未実行を示す", () => {
    show([...pair, { ...failed, startedAt: codex.startedAt }]);
    expectUnrun();
  });

  it("両方の最新の実行が完了なら問題なしを示す", () => {
    show([...pair, { ...failed, startedAt: "2026-07-06 09:00:00" }]);
    expectOk();
  });

  it("片方が実行中なら未実行を示してボタンを無効にする", () => {
    usePostEffectRunStore.getState().begin({
      runId: "i2",
      projectId: "p1",
      effectType: intra.effectType,
      scopeType: "project",
      scopeTargetId: null,
    });
    show(pair);
    expectUnrun();
    expect(tile().getByRole("button")).toBeDisabled();
  });

  it.each<[KouetsuScope, PostEffectRun[]]>([
    [{ type: "scene" }, pair],
    [{ type: "project" }, scene],
    [
      { type: "folder", anchorId: "f" },
      folder.map((r) => ({ ...r, scopeTargetId: "g" })),
    ],
  ])("%j で別の範囲だけが完了なら未実行を示す", (scope, rows) => {
    useKouetsuStore.setState({ scope });
    show(rows);
    expectUnrun();
  });

  it.each<[KouetsuScope, PostEffectRun[]]>([
    [{ type: "folder", anchorId: "f" }, folder],
    [{ type: "scene" }, scene],
  ])("%j で同じ範囲が完了なら問題なしを示す", (scope, rows) => {
    useKouetsuStore.setState({ scope });
    show([failed, ...rows]);
    expectOk();
  });

  it("場面を切り替えると選択中の場面の実行結果を示す", () => {
    useKouetsuStore.setState({ scope: { type: "scene" } });
    show(scene);
    expectOk();
    act(() => useTreeStore.setState({ activeSceneId: "b" }));
    expectUnrun();
  });

  it("指摘があるときは件数と時刻と再実行を示し、誤字脱字の表示を保つ", () => {
    show(partial, [{ cat: "consistency", sev: "high" } as UnifiedIssue]);
    const view = tile();
    expect(view.getByText("1")).toBeInTheDocument();
    expect(view.getByText("たった今")).toBeInTheDocument();
    expect(
      view.getByRole("button", { name: "整合性: 再実行" }),
    ).toHaveAttribute("title", "再実行");
    expect(tile("誤字脱字").getByText("問題なし")).toBeInTheDocument();
  });
});
