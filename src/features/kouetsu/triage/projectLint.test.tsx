// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { advanceProjectLoadGeneration } from "@/application/project/currentProjectAuthority";
import { projectLifecycleParticipants } from "@/application/project/defaultProjectLifecycle";
import { useEditorStore } from "@/features/editor/editorStore";
import { applyAllLintFixes, applyLintFix } from "@/features/lint/lintActions";
import { useLintConfigStore } from "@/features/lint/lintConfigStore";
import { useLintProjectStore } from "@/features/lint/lintProjectStore";
import { useLintStore } from "@/features/lint/lintStore";
import { scanProject } from "@/features/lint/projectScan";
import { runLintNow } from "@/features/lint/useLinter";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { useKouetsuStore } from "../kouetsuStore";
import { DashboardStage } from "./DashboardStage";
import { fixIssue } from "./issueActions";
import { useUnifiedIssues } from "./useUnifiedIssues";

vi.mock("@/features/lint/projectScan", () => ({ scanProject: vi.fn() }));
vi.mock("@/features/lint/useLinter", () => ({ runLintNow: vi.fn() }));
vi.mock("@/features/post-effect/api", () => ({
  listAnnotationsForProject: async () => ({ annotations: [] }),
  listSceneLensForProject: async () => [],
}));

const scan = useLintProjectStore.getState;
const sceneId = "scene";
const range = { start: 1, end: 2 };
const scene = {
  sceneId,
  sceneTitle: "scene",
  sceneText: "X…Z",
  diagnostics: [
    {
      rule_id: "ja/ellipsis-single",
      severity: "warning" as const,
      message: "…",
      range,
      fix: { range, replacement: "……", label: "修正" },
    },
  ],
  warnings: [],
};
const result = { finished: true, fatalError: null, scenes: [scene] };

function publish(projectId: string, revision: number) {
  useProjectStore.setState({
    currentProjectId: projectId,
    projectPublication: { projectId, revision },
  });
  useTreeStore.setState({
    projectId,
    activeSceneId: sceneId,
    nodes: [makeNodeData({ id: sceneId, projectId, nodeType: "scene" })],
  });
}

beforeEach(() => {
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  publish("A", 1);
  useKouetsuStore.setState({ scope: { type: "project" } });
  useLintConfigStore.setState({ isLoaded: true });
  vi.mocked(scanProject).mockResolvedValue(result);
});

afterEach(() => {
  cleanup();
  const editor = useEditorStore.getState().editor;
  useEditorStore.getState().setEditor(null);
  editor?.destroy();
  scan().clear();
  useLintStore.getState().clear();
  setCurrentWorkspaceIdentity(null);
  vi.clearAllMocks();
});

it("作品のリセットで全章の結果と保留中のジャンプを一緒に捨てる", async () => {
  await scan().start("A");
  scan().requestJump({ sceneId, range });
  for (const participant of projectLifecycleParticipants) {
    if (participant.id.startsWith("lint"))
      participant.reset?.({ projectId: "B" });
  }
  expect(scan()).toMatchObject({
    phase: "idle",
    scenes: [],
    pendingJump: null,
  });
});

it("再検査中に前の進捗・場面・完了が届いても反映しない", async () => {
  vi.mocked(scanProject).mockResolvedValueOnce({
    ...result,
    fatalError: "old",
  });
  const first = scan().start("A");
  const [old] = vi.mocked(scanProject).mock.calls[0];
  scan().cancel();
  const next = scan().start("A");
  old.onProgress?.({
    completed: 1,
    total: 2,
    currentSceneId: sceneId,
    currentSceneTitle: "old",
  });
  old.onSceneComplete?.(scene);
  expect(scan()).toMatchObject({ phase: "running", completed: 0, scenes: [] });
  await Promise.all([first, next]);
  expect(scan()).toMatchObject({
    phase: "done",
    scenes: [scene],
    fatalError: null,
  });
});

it("同じ作品IDでも読込世代が進んだら、リセット前に届いた完了を捨てる", async () => {
  const first = scan().start("A");
  advanceProjectLoadGeneration();
  await first;
  expect(scan()).toMatchObject({
    phase: "idle",
    scenes: [],
    completedAt: null,
  });
});

it.each(["作品", "作業場"])(
  "%s世代が変わった後は同じ場面IDでも結果も完了も表示しない",
  async (change) => {
    await scan().start("A");
    const issues = renderHook(useUnifiedIssues);
    await act(async () => {});
    expect(issues.result.current.open).toHaveLength(1);
    const ui = render(
      <DashboardStage
        open={[]}
        lastRuns={{}}
        consistencyRuns={[]}
        impactRuns={[]}
      />,
    );
    const tile = ui.getByText("校正").closest('[role="button"]')!;
    expect(tile.textContent).toContain("問題なし");
    await act(async () => {
      if (change === "作品") publish("B", 2);
      else setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
    });
    expect(issues.result.current.open).toEqual([]);
    expect(tile.textContent).toContain("未実行");
    const editor = new Editor({
      extensions: [StarterKit],
      content: "<p>X…Z</p>",
    });
    useEditorStore.getState().setEditor(editor);
    expect(applyLintFix(editor, sceneId, scene.diagnostics[0])).toBe(false);
    expect(editor.getText()).toBe("X…Z");
  },
);

it("修正直前に本文・場面・診断の所属を確かめ、一致時だけ置換する", async () => {
  await scan().start("A");
  const issues = renderHook(useUnifiedIssues);
  await act(async () => {});
  const issue = issues.result.current.open[0];
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>XYZ</p>",
  });
  useEditorStore.getState().setEditor(editor);
  expect(await fixIssue(issue)).toBe(false);
  expect(editor.getText()).toBe("XYZ");
  editor.commands.setContent("<p>X…Z</p>");
  act(() => useTreeStore.setState({ activeSceneId: "other" }));
  expect(await fixIssue(issue)).toBe(false);
  act(() => useTreeStore.setState({ activeSceneId: sceneId }));
  vi.mocked(scanProject).mockResolvedValueOnce(structuredClone(result));
  await act(() => scan().start("A"));
  expect(await fixIssue(issue)).toBe(false);
  expect(runLintNow).not.toHaveBeenCalled();
  expect(await fixIssue(issues.result.current.open[0])).toBe(true);
  expect(editor.getText()).toBe("X……Z");
  expect(runLintNow).toHaveBeenCalledOnce();
});

it("ライブ校正でも対象文字の変更後は単独・一括ともに置換しない", () => {
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>XYZ</p>",
  });
  useEditorStore.getState().setEditor(editor);
  useLintStore.setState({
    currentSceneId: sceneId,
    diagnostics: scene.diagnostics,
    lastSceneText: scene.sceneText,
  });
  applyLintFix(editor, sceneId, scene.diagnostics[0]);
  applyAllLintFixes(editor, sceneId, scene.diagnostics);
  expect(editor.getText()).toBe("XYZ");
  expect(runLintNow).not.toHaveBeenCalled();
  editor.commands.setContent("<p>X…Z</p>");
  applyAllLintFixes(editor, sceneId, scene.diagnostics);
  expect(editor.getText()).toBe("X……Z");
});
