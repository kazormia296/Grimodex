// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { advanceProjectLoadGeneration } from "@/application/project/currentProjectAuthority";
import { projectLifecycleParticipants } from "@/application/project/defaultProjectLifecycle";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { useEditorStore } from "@/features/editor/editorStore";
import { registerEditorDocument } from "@/features/editor/inlineAi/editorDocumentRegistry";
import { useLinearEditorStore } from "@/features/editor/linearEditorStore";
import { useTabStore } from "@/features/editor/tabStore";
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
import { useFullCheckStore } from "../fullCheckStore";
import { IssuesInbox } from "../IssuesInbox";
import { useKouetsuStore } from "../kouetsuStore";
import { DashboardStage } from "./DashboardStage";
import { fixIssue } from "./issueActions";
import { fromLintDiagnostic } from "./issueModel";
import { useUnifiedIssues } from "./useUnifiedIssues";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/features/lint/projectScan", () => ({ scanProject: vi.fn() }));
vi.mock("@/features/lint/useLinter", () => ({ runLintNow: vi.fn() }));
vi.mock("@/features/post-effect/api", () => ({
  listAnnotationsForProject: async () => ({ annotations: [] }),
  listPostEffectRuns: async () => [],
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

function openEditor(id: string, group: 0 | 1 = 0, text = scene.sceneText) {
  const editor = new Editor({
    extensions: [StarterKit],
    content: `<p>${text}</p>`,
  });
  const key = encodeDocumentKey({ kind: "tree", id, storage: "database" });
  editor.on(
    "destroy",
    registerEditorDocument(editor, () => key),
  );
  const slots = useEditorStore.getState();
  if (group === 0) slots.setEditor(editor);
  else slots.setRightEditor(editor);
  return editor;
}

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
  useKouetsuStore.setState({ scope: { type: "project" }, dashboardOn: false });
  useLintConfigStore.setState({ isLoaded: true });
  vi.mocked(scanProject).mockResolvedValue(result);
});

afterEach(() => {
  cleanup();
  const { editor, rightEditor, setEditor, setRightEditor } =
    useEditorStore.getState();
  setEditor(null);
  setRightEditor(null);
  editor?.destroy();
  rightEditor?.destroy();
  useFullCheckStore.setState(useFullCheckStore.getInitialState());
  useTabStore.setState(useTabStore.getInitialState());
  useLinearEditorStore.setState(useLinearEditorStore.getInitialState());
  scan().clear();
  useLintConfigStore.setState(useLintConfigStore.getInitialState());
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
    const editor = openEditor(sceneId);
    expect(applyLintFix(editor, sceneId, scene.diagnostics[0])).toBe(false);
    expect(editor.getText()).toBe("X…Z");
  },
);

function renderLintTile() {
  function Dashboard() {
    const { open } = useUnifiedIssues();
    return (
      <DashboardStage
        open={open}
        lastRuns={{}}
        consistencyRuns={[]}
        impactRuns={[]}
      />
    );
  }
  const ui = render(<Dashboard />);
  return ui.getByText("校正").closest('[role="button"]')!;
}

const cleanScene = { ...scene, sceneText: "X……Z", diagnostics: [] };

async function scanTenIssues() {
  const sceneText = scene.sceneText.repeat(10);
  const diagnostics = Array.from({ length: 10 }, (_, i) => {
    const start = i * scene.sceneText.length + 1;
    const range = { start, end: start + 1 };
    const d = scene.diagnostics[0];
    return { ...d, range, fix: { ...d.fix, range } };
  });
  vi.mocked(scanProject).mockResolvedValueOnce({
    ...result,
    scenes: [{ ...scene, sceneText, diagnostics }],
  });
  await scan().start("A");
  return { editor: openEditor(sceneId, 0, sceneText), sceneText, diagnostics };
}

async function rescanClean(editor: Editor) {
  editor.commands.setContent(`<p>${cleanScene.sceneText.repeat(10)}</p>`);
  vi.mocked(scanProject).mockResolvedValueOnce({
    ...result,
    scenes: [{ ...cleanScene, sceneText: editor.getText() }],
  });
  await act(() => scan().start("A"));
}

async function fixOneInSummary() {
  const { editor, sceneText } = await scanTenIssues();
  const ui = render(<IssuesInbox />);
  expect(ui.getByText("10")).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(ui.getAllByText("Fix")[0]);
  });
  expect(editor.getText()).toBe(sceneText.replace("…", "……"));
  expect(ui.getByText("Open 0")).toBeInTheDocument();
  expectUnrunSummary(ui);
  return { editor, ui };
}

function expectUnrunSummary(ui: ReturnType<typeof render>) {
  expect(ui.queryByText("Open の指摘はありません")).toBeNull();
  expect(ui.container.querySelector('svg[class*="kouetsu-ok"]')).toBeNull();
  expect(ui.getByText("未実行")).toBeInTheDocument();
}

function expectGreenSummary(ui: ReturnType<typeof render>) {
  expect(ui.getByText("Open の指摘はありません")).toBeInTheDocument();
  expect(ui.queryByText("未実行")).toBeNull();
  expect(ui.container.querySelector('svg[class*="kouetsu-ok"]')).not.toBeNull();
}

function startRescan() {
  let pending!: Promise<void>;
  act(() => {
    pending = scan().start("A");
  });
  return pending;
}

it("既定のサマリーは10件中1件を直した後の再検査中も未実行を表示する", async () => {
  const { ui } = await fixOneInSummary();
  const pending = startRescan();
  expectUnrunSummary(ui);
  await act(() => pending);
});

it("10件中1件を直した後に再検査を中止しても未実行を表示する", async () => {
  const { ui } = await fixOneInSummary();
  const pending = startRescan();
  act(() => scan().cancel());
  await act(() => pending);
  expectUnrunSummary(ui);
});

it.each(["失敗", "校正無効"])(
  "10件中1件を直した後の再検査が%sでも未実行を表示する",
  async (reason) => {
    const { ui } = await fixOneInSummary();
    if (reason === "校正無効") {
      useLintConfigStore.setState({ userLayer: { enabled: false } });
    } else {
      vi.mocked(scanProject).mockResolvedValueOnce({
        ...result,
        finished: false,
        fatalError: "error",
      });
    }
    await act(() => scan().start("A"));
    expectUnrunSummary(ui);
  },
);

it("既定のサマリーは10件中1件を直すと未実行になり、再検査で0件なら緑に戻る", async () => {
  const { editor, ui } = await fixOneInSummary();
  await rescanClean(editor);
  expectGreenSummary(ui);
});

async function renderGreenSummary() {
  const ui = render(<IssuesInbox />);
  await act(async () => {});
  expectGreenSummary(ui);
  return ui;
}

it("全章検査が未実行でも0件なら既定のサマリーに緑のチェックを表示する", async () => {
  await renderGreenSummary();
});

it("校正が無効でも0件なら既定のサマリーに緑のチェックを表示する", async () => {
  useLintConfigStore.setState({ userLayer: { enabled: false } });
  await scan().start("A");
  expect(scan().phase).toBe("error");
  await renderGreenSummary();
});

it.each([
  ["中止", null],
  ["失敗", "error"],
] as const)(
  "全章検査が%sでも0件なら既定のサマリーに緑のチェックを表示する",
  async (_, fatalError) => {
    vi.mocked(scanProject).mockResolvedValueOnce({
      ...result,
      finished: false,
      fatalError,
    });
    const pending = scan().start("A");
    scan().invalidateScene(sceneId, scan().owner);
    await pending;
    await renderGreenSummary();
  },
);

it("無効化のない再検査は検査中も0件で完了した時も既定のサマリーに緑を表示する", async () => {
  vi.mocked(scanProject).mockResolvedValue({ ...result, scenes: [cleanScene] });
  await scan().start("A");
  const ui = await renderGreenSummary();
  const pending = startRescan();
  expectGreenSummary(ui);
  await act(() => pending);
  expectGreenSummary(ui);
});

it("全体チェック完了後に修正した校正の行は検出なしではなく未実行を表示する", async () => {
  await scan().start("A");
  openEditor(sceneId);
  useFullCheckStore.setState(({ steps }) => ({
    runState: "done",
    pipelineVisible: true,
    steps: { ...steps, lint: { state: "done", count: 1 } },
    findingsTotal: 1,
  }));
  const ui = render(<IssuesInbox />);
  fireEvent.click(ui.getByRole("button", { name: "校正 1件" }));
  await act(async () => {
    fireEvent.click(ui.getByText("Fix"));
  });
  expect(ui.getByText("完了 — 指摘 1件")).toBeInTheDocument();
  expect(ui.queryByText("検出なし")).toBeNull();
  expect(ui.getByText("未実行")).toBeInTheDocument();
});

it("全章の指摘10件のうち1件を直すと一覧から消え、再検査まで問題なしと表示しない", async () => {
  const { editor, sceneText, diagnostics } = await scanTenIssues();
  const tile = renderLintTile();
  expect(tile.textContent).toContain("10");
  const issue = fromLintDiagnostic(sceneId, 0, diagnostics[0]);
  await act(async () => {
    expect(await fixIssue(issue)).toBe(true);
  });
  expect(editor.getText()).toBe(sceneText.replace("…", "……"));
  expect(scan().scenes).toEqual([]);
  expect(tile.textContent).not.toContain("問題なし");
  expect(tile.textContent).toContain("未実行");

  await rescanClean(editor);
  expect(tile.textContent).toContain("問題なし");
});

it("無効化のない全章検査で0件なら問題なしと表示する", async () => {
  vi.mocked(scanProject).mockResolvedValueOnce({
    ...result,
    scenes: [cleanScene],
  });
  await scan().start("A");
  const tile = renderLintTile();
  await act(async () => {});
  expect(tile.textContent).toContain("問題なし");
});

it("無効化した場面を含むフォルダだけを未実行に戻す", async () => {
  useTreeStore.setState({
    nodes: [
      makeNodeData({ id: "f", nodeType: "folder" }),
      makeNodeData({ id: sceneId, parentId: "f" }),
      makeNodeData({ id: "g", nodeType: "folder" }),
      makeNodeData({ id: "other", parentId: "g" }),
    ],
  });
  vi.mocked(scanProject).mockResolvedValueOnce({
    ...result,
    scenes: [scene, { ...cleanScene, sceneId: "other" }],
  });
  await scan().start("A");
  useKouetsuStore.getState().setScope({ type: "folder", anchorId: "f" });
  const tile = renderLintTile();
  const ui = within(render(<IssuesInbox />).container);
  await act(async () => scan().invalidateScene(sceneId, scan().owner));
  expect(tile.textContent).toContain("未実行");
  expect(ui.queryByText("Open の指摘はありません")).toBeNull();
  expect(ui.getByText("未実行")).toBeInTheDocument();
  act(() =>
    useKouetsuStore.getState().setScope({ type: "folder", anchorId: "g" }),
  );
  expect(tile.textContent).toContain("問題なし");
  expect(ui.getByText("Open の指摘はありません")).toBeInTheDocument();

  const pending = startRescan();
  expect(ui.getByText("Open の指摘はありません")).toBeInTheDocument();
  act(() =>
    useKouetsuStore.getState().setScope({ type: "folder", anchorId: "f" }),
  );
  expect(ui.getByText("未実行")).toBeInTheDocument();
  act(() => scan().cancel());
  await act(() => pending);
  expect(ui.getByText("未実行")).toBeInTheDocument();
});

it("修正直前に本文・場面・診断の所属を確かめ、一致時だけ置換する", async () => {
  await scan().start("A");
  const issues = renderHook(useUnifiedIssues);
  await act(async () => {});
  const issue = issues.result.current.open[0];
  const editor = openEditor(sceneId, 0, "XYZ");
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
  await act(async () => {
    expect(await fixIssue(issues.result.current.open[0])).toBe(true);
  });
  expect(issues.result.current.open).toEqual([]);
  expect(editor.getText()).toBe("X……Z");
  expect(runLintNow).toHaveBeenCalledOnce();
});

it("全章の同じ修正を連打しても一度だけ置換し、その場面だけを無効にする", async () => {
  const other = { ...structuredClone(scene), sceneId: "other" };
  vi.mocked(scanProject).mockResolvedValueOnce({
    ...result,
    scenes: [scene, other],
  });
  await scan().start("A");
  const editor = openEditor(sceneId);
  const issue = fromLintDiagnostic(sceneId, 0, scene.diagnostics[0]);
  const clicks = await Promise.all([fixIssue(issue), fixIssue(issue)]);
  expect(editor.getText()).toBe("X……Z");
  expect(clicks).toEqual([true, false]);
  expect(runLintNow).toHaveBeenCalledOnce();
  expect(scan().scenes).toEqual([other]);
  expect(editor.commands.undo()).toBe(true);
  expect(editor.getText()).toBe("X…Z");
  expect(await fixIssue(issue)).toBe(false);
});

it("全章の検査後に範囲外だけ書き換えた場合も、入力を残し置換失敗を知らせる", async () => {
  await scan().start("A");
  const editor = openEditor(sceneId);
  editor.commands.insertContentAt(4, "追記");
  const issue = fromLintDiagnostic(sceneId, 0, scene.diagnostics[0]);
  expect(await fixIssue(issue)).toBe(false);
  expect(editor.getText()).toBe("X…Z追記");
  expect(toast.error).toHaveBeenCalledWith("置換できませんでした", {
    description: "該当箇所が本文中で見つからないか変更されています",
  });
  expect(runLintNow).not.toHaveBeenCalled();
  expect(editor.commands.undo()).toBe(true);
  expect(editor.getText()).toBe("X…Z");
});

it.each([0, 1] as const)(
  "分割表示で本文が同じでも区画 %i の指摘はその場面のエディタだけを置換する",
  async (group) => {
    await scan().start("A");
    const left = openEditor(group === 0 ? sceneId : "other");
    const right = openEditor(group === 1 ? sceneId : "other", 1);
    useTabStore.setState({ secondaryGroupOpen: true, activeGroupIndex: group });
    const issue = fromLintDiagnostic(sceneId, 0, scene.diagnostics[0]);
    expect(await fixIssue(issue)).toBe(true);
    expect(left.getText()).toBe(group === 0 ? "X……Z" : "X…Z");
    expect(right.getText()).toBe(group === 1 ? "X……Z" : "X…Z");
    if (group === 0) expect(runLintNow).toHaveBeenCalledWith(left, sceneId);
    else expect(runLintNow).not.toHaveBeenCalled();
  },
);

it.each([0, 1] as const)(
  "分割表示の区画 %i が別の場面を読み込んでいれば、同じ本文でも置換しない",
  async (group) => {
    await scan().start("A");
    const left = openEditor("other-left");
    const right = openEditor("other-right", 1);
    useTabStore.setState({ secondaryGroupOpen: true, activeGroupIndex: group });
    const issue = fromLintDiagnostic(sceneId, 0, scene.diagnostics[0]);
    expect(await fixIssue(issue)).toBe(false);
    expect(
      applyLintFix(group === 0 ? left : right, sceneId, scene.diagnostics[0]),
    ).toBe(false);
    expect(left.getText()).toBe("X…Z");
    expect(right.getText()).toBe("X…Z");
    expect(runLintNow).not.toHaveBeenCalled();
  },
);

it("変換中は置換も全章の結果の破棄もしない", async () => {
  await scan().start("A");
  const editor = openEditor(sceneId);
  vi.spyOn(editor.view, "composing", "get").mockReturnValue(true);
  expect(applyLintFix(editor, sceneId, scene.diagnostics[0])).toBe(false);
  expect(editor.getText()).toBe("X…Z");
  expect(scan().scenes).toEqual([scene]);
  expect(runLintNow).not.toHaveBeenCalled();
});

it("縦並びでは場面 ID に登録されたエディタだけが置換できる", async () => {
  await scan().start("A");
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>X…Z</p>",
  });
  useTabStore.setState({ isLinearMode: true });
  useLinearEditorStore.getState().setFocusedEditor(editor, sceneId);
  const issue = fromLintDiagnostic(sceneId, 0, scene.diagnostics[0]);
  expect(await fixIssue(issue)).toBe(false);
  useLinearEditorStore.getState().registerEditor(sceneId, editor);
  expect(await fixIssue(issue)).toBe(true);
  expect(editor.getText()).toBe("X……Z");
});

it("全章の検査中にライブで直した場面の古い結果は完了時にも戻さない", async () => {
  const pending = scan().start("A");
  const editor = openEditor(sceneId);
  const diagnostics = structuredClone(scene.diagnostics);
  useLintStore.setState({
    currentSceneId: sceneId,
    diagnostics,
    lastSceneText: scene.sceneText,
  });
  expect(applyLintFix(editor, sceneId, diagnostics[0])).toBe(true);
  vi.mocked(scanProject).mock.calls[0][0].onSceneComplete?.(scene);
  expect(scan().scenes).toEqual([]);
  await pending;
  expect(scan().scenes).toEqual([]);
  await scan().start("A");
  expect(scan().scenes).toEqual([scene]);
});

it("ライブ校正でも対象文字の変更後は単独・一括ともに置換しない", () => {
  const editor = openEditor(sceneId, 0, "XYZ");
  useLintStore.setState({
    currentSceneId: sceneId,
    diagnostics: scene.diagnostics,
    lastSceneText: scene.sceneText,
  });
  applyLintFix(editor, sceneId, scene.diagnostics[0]);
  applyAllLintFixes(editor, sceneId, scene.diagnostics);
  expect(editor.getText()).toBe("XYZ");
  editor.commands.setContent("<p>X…Y</p>");
  expect(applyLintFix(editor, sceneId, scene.diagnostics[0])).toBe(false);
  applyAllLintFixes(editor, sceneId, scene.diagnostics);
  expect(editor.getText()).toBe("X…Y");
  expect(runLintNow).not.toHaveBeenCalled();
  editor.commands.setContent("<p>X…Z</p>");
  applyAllLintFixes(editor, sceneId, scene.diagnostics);
  expect(editor.getText()).toBe("X……Z");
});
