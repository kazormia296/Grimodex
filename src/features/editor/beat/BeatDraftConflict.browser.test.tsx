import type { ComponentProps, PropsWithChildren } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { toast } from "sonner";
import {
  _resetQuiescenceParticipantsForTests,
  collectQuiescenceParticipantRecovery as recovery,
  getQuiescenceParticipantRegistryRevision,
} from "@/application/lifecycle/quiescenceParticipants";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { GridSceneCard } from "@/features/grid/GridSceneCard";
import { loadSceneFull, saveSceneBeatsOnly } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { EditorWorkspaceShell } from "../EditorWorkspaceShell";
import {
  _resetGridBeatMutationQueueForTests,
  gridBeatMutationTail,
  isGridBeatPending,
  runGridBeatMutation,
} from "./gridBeatMutationQueue";
import { useUnplacedBeatsStore } from "./unplacedBeatsStore";

vi.mock("../EditorWorkspaceProviders", () => ({
  EditorWorkspaceProviders: ({ children }: PropsWithChildren) => children,
}));
vi.mock("../EditorWorkspaceHeader", () => ({
  EditorWorkspaceHeader: () => null,
}));
vi.mock("../EditorWorkspaceDialogs", () => ({
  EditorWorkspaceDialogs: () => null,
}));
vi.mock("../ZenModeController", () => ({ ZenModeController: () => null }));
vi.mock("../background/BackgroundStudioHost", () => ({
  BackgroundStudioHost: () => null,
}));
vi.mock("@/features/codex/CodexStructureReviewHost", () => ({
  CodexStructureReviewHost: () => null,
}));
vi.mock("@/features/work-layer/WorkLayerSurfaceHost", () => ({
  WorkLayerSurfaceHost: () => null,
}));
vi.mock("@/features/layout/LayoutShell", () => ({
  LayoutShell: ({ hidden }: { hidden: boolean }) =>
    hidden ? null : (
      <div data-testid="panel">
        {scenes.map((scene) => (
          <div key={scene.id} data-testid={scene.id}>
            <GridSceneCard scene={scene} display={display} />
          </div>
        ))}
      </div>
    ),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  loadSceneFull: vi.fn(),
  saveSceneBeatsOnly: vi.fn(),
}));
vi.mock("./loadBeatOperationTarget", () => ({
  loadBeatOperationTarget: async () => ({
    status: "loaded",
    projectId: getCurrentProjectId(),
    version: 1,
    content: "",
    beats: [target],
    placedBeatIds: new Set<string>(),
    expectedTarget: { liveSceneFileBacked: false, sceneIncarnationId: "inc" },
  }),
}));

const scenes = ["a", "b"].map((id) => makeNodeData({ id }));
const display = {
  showSynopsis: false,
  showBeats: true,
  showCodex: false,
  showStatusLabel: false,
  showLabelBar: false,
  showForeshadow: false,
  compactCards: false,
};
const beat = {
  id: "beat",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "old" }],
};
let target = beat;
const writes = vi.mocked(saveSceneBeatsOnly);
function holdSave() {
  let finish!: () => void;
  writes.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ contentVersion: 2 } as never);
      }),
  );
  return () => act(async () => finish());
}
const mismatch = new Error(
  "TREE_NODE_VERSION_MISMATCH: node 'a' version conflict; invalid scene beats target",
);
const ja = [
  "このビートを保存できませんでした。書きかけを確認してください。取り消す前に、必要な文をコピーできます。",
  "もう一度保存する",
  "この書きかけだけ取り消す",
];
const en = [
  "Couldn't save this beat. Review your draft. You can copy any text you need before discarding it.",
  "Try saving again",
  "Discard only this draft",
];
const shell = (panelWindow = false) => (
  <EditorWorkspaceShell
    {...({ panelWindow, workspaceProfile: "wide" } as ComponentProps<
      typeof EditorWorkspaceShell
    >)}
  />
);

beforeEach(async () => {
  vi.clearAllMocks();
  target = beat;
  await i18next.changeLanguage("ja");
  seedWritableProject();
  const preview = {
    unplaced: '["old"]',
    placed: null,
    unplacedBeatIds: [beat.id],
  };
  useTreeStore.setState({
    nodes: scenes,
    nodePreviews: { a: preview, b: preview },
  });
  vi.mocked(loadSceneFull).mockResolvedValue({
    projectId: getCurrentProjectId(),
    version: 1,
    content: "{}",
    unplacedBeatsDoc: JSON.stringify([beat]),
  } as never);
  writes.mockReset().mockResolvedValue({ contentVersion: 2 } as never);
});
afterEach(async () => {
  cleanup();
  await act(async () => {});
  _resetQuiescenceParticipantsForTests();
  _resetGridBeatMutationQueueForTests();
  useUnplacedBeatsStore.getState().resetForProject();
});

async function rejectDraft(id = "a", add = false) {
  const card = screen.getByTestId(id);
  if (add) fireEvent.click(card.querySelector("ol + div button")!);
  else fireEvent.doubleClick(within(card).getByText("old"));
  const input = await within(card).findByRole("textbox");
  fireEvent.change(input, { target: { value: `draft-${id}` } });
  expect(screen.queryByText(`draft-${id}`, { selector: "pre" })).toBeNull();
  writes.mockRejectedValueOnce(mismatch);
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(recovery()).toContainEqual(
    expect.objectContaining({ sceneId: id, text: `draft-${id}` }),
  );
  return input;
}

it.each([false, true])(
  "拒否の通知とは別に、パネル外に承認文と二操作だけを出す（追加=%s）",
  async (add) => {
    render(shell());
    await rejectDraft("a", add);
    expect(toast.error).toHaveBeenCalledTimes(1);
    const message = await screen.findByText(ja[0]);
    const section = message.closest("aside")!;
    expect(section.closest("main")).toBe(screen.getByRole("main"));
    expect(screen.getByTestId("panel").contains(message)).toBe(false);
    expect(
      screen.queryByText(vi.mocked(toast.error).mock.calls[0][0] as string),
    ).toBeNull();
    for (const text of [ja, en]) {
      if (text === en) await act(() => i18next.changeLanguage("en"));
      expect(section.textContent).toBe(text[0] + "draft-a" + text[1] + text[2]);
      expect(
        within(section)
          .getAllByRole("button")
          .map((b) => b.textContent),
      ).toEqual(text.slice(1));
      const labelId = section.getAttribute("aria-labelledby");
      expect(labelId).toBeTruthy();
      expect(document.getElementById(labelId!)?.textContent).toBe(text[0]);
    }
    expect(writes).toHaveBeenCalledTimes(1);
  },
);

it("再試行も拒まれたら保持し、連打と通常保存は合流し、成功後だけ外す", async () => {
  render(shell());
  const input = await rejectDraft();
  const retry = await screen.findByText(ja[1]);
  // 他の窓が同じ番号を変更済みなら、再試行からの上書きは 0 件。
  target = { ...beat, content: [{ type: "text", text: "other" }] };
  writes.mockClear();
  await act(async () => {
    fireEvent.click(retry);
  });
  expect(toast.error).toHaveBeenCalledTimes(2);
  expect(writes).not.toHaveBeenCalled();
  expect(isGridBeatPending("a")).toBe(true);
  expect(screen.getByText(ja[0])).toBeVisible();
  expect(input).toHaveValue("draft-a");
  target = beat;
  const finish = holdSave();
  await act(async () => {
    fireEvent.click(retry);
    fireEvent.click(retry);
    fireEvent.keyDown(input, { key: "Enter" });
  });
  expect(writes).toHaveBeenCalledOnce();
  await finish();
  expect(screen.queryByText(ja[0])).toBeNull();
  expect(isGridBeatPending("a")).toBe(false);
  expect(recovery()).toEqual([]);
  expect(writes).toHaveBeenCalledOnce();
});

it("再試行中に再編集したら、前の世代の成功で新しい文を閉じない", async () => {
  render(shell());
  const input = await rejectDraft("a", true);
  const retry = await screen.findByText(ja[1]);
  const finish = holdSave();
  await act(async () => {
    fireEvent.click(retry);
  });
  fireEvent.change(input, { target: { value: "later" } });
  writes.mockRejectedValueOnce(mismatch);
  await finish();
  expect(input).toHaveValue("later");
  expect(screen.getByText("later", { selector: "pre" })).toBeVisible();
  expect(isGridBeatPending("a")).toBe(true);
  expect(recovery()).toMatchObject([{ text: "later" }]);
});

it("取消のクリックで blur 保存を始めず、別の稿・印・保存列を変えない", async () => {
  render(shell());
  await rejectDraft("b");
  const input = await rejectDraft("a");
  const section = (
    await screen.findByText("draft-a", { selector: "pre" })
  ).closest("aside")!;
  const other = recovery().find(
    (item) => (item as { sceneId: string }).sceneId === "b",
  );
  let release!: () => void;
  const reservation = runGridBeatMutation(
    "b",
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const tail = gridBeatMutationTail("b");
  try {
    input.focus();
    await act(() => userEvent.click(within(section).getByText(ja[2])));
    expect(writes).toHaveBeenCalledTimes(2);
    expect(input.isConnected).toBe(false);
    expect(isGridBeatPending("a")).toBe(false);
    expect(recovery()).toEqual([other]);
    expect(screen.getAllByText(ja[0])).toHaveLength(1);
    expect(gridBeatMutationTail("b")).toBe(tail);
  } finally {
    release();
    await reservation;
  }
  expect(isGridBeatPending("b")).toBe(true);
});

it("再描画と再読込で登録と稿を保ち、離脱後は回収だけに残す", async () => {
  const view = render(shell());
  await rejectDraft();
  await screen.findByText(ja[0]);
  const revision = getQuiescenceParticipantRegistryRevision();
  const before = recovery();
  view.rerender(shell());
  act(() =>
    useTreeStore.getState().setNodePreview("a", {
      unplaced: '["updated"]',
      unplacedBeatIds: [beat.id],
    }),
  );
  expect(screen.getAllByText(ja[0])).toHaveLength(1);
  view.rerender(shell(true));
  await waitFor(() => expect(screen.queryByText(ja[0])).toBeNull());
  view.rerender(shell());
  expect(screen.queryByText(ja[0])).toBeNull();
  expect(getQuiescenceParticipantRegistryRevision()).toBe(revision);
  expect(recovery()).toEqual(before);
  expect(isGridBeatPending("a")).toBe(true);
  expect(writes).toHaveBeenCalledTimes(1);
});

it("書きかけの pre を押す・選択しても、blur で保存せず、解決欄を残す", async () => {
  render(shell());
  const input = await rejectDraft("a");
  input.focus();
  expect(document.activeElement).toBe(input);
  const pre = await screen.findByText("draft-a", { selector: "pre" });
  await act(() => userEvent.click(pre));
  const range = document.createRange();
  range.selectNodeContents(pre);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  await act(async () => {});
  expect(writes).toHaveBeenCalledTimes(1);
  expect(pre).toBeVisible();
  expect(isGridBeatPending("a")).toBe(true);
});

it("Tab で解決欄のボタンへ移る間も、blur で保存せず、書込みを増やさない", async () => {
  render(shell());
  const input = await rejectDraft("a");
  const retry = await screen.findByText(ja[1]);
  input.focus();
  for (let i = 0; i < 60 && document.activeElement !== retry; i++) {
    await act(() => userEvent.tab());
  }
  expect(writes).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(retry);
  expect(screen.getByText("draft-a", { selector: "pre" })).toBeVisible();
});

it("再試行の保存中に取り消すと、欄を閉じ、保存の後に別の書込みを出さない", async () => {
  render(shell());
  const input = await rejectDraft("a");
  const retry = await screen.findByText(ja[1]);
  const finish = holdSave();
  await act(async () => {
    fireEvent.click(retry);
  });
  expect(writes).toHaveBeenCalledTimes(2);
  await act(() => userEvent.click(screen.getByText(ja[2])));
  expect(input.isConnected).toBe(false);
  await finish();
  expect(writes).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(ja[0])).toBeNull();
  expect(recovery()).toEqual([]);
});
