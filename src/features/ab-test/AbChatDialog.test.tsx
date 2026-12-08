// @vitest-environment happy-dom
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadAgentRunInterruptionGate } from "@/application/chat/agentRunInterruptionEntry";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  chatInputDraftKey,
  readChatInputDraft,
  writeChatInputDraft,
} from "@/features/chat/chatInputDraftStorage";
import { useChatStore } from "@/features/chat/chatStore";
import { ChatInput } from "@/features/chat/components/ChatInput";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { AbChatDialog } from "./AbChatDialog";

const mocks = vi.hoisted(() => ({
  append: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  choose: vi.fn(),
}));

vi.mock("@/application/chat/agentRunNotifyAvailability", () => ({
  AGENT_RUN_NOTIFY_ENABLED: true,
}));
vi.mock("sonner", () => ({
  toast: { error: mocks.error, success: mocks.success },
}));
vi.mock("./abDispatchers", () => ({
  createChatAbDispatcher: () => async () => ({ ok: true, text: "比較の返答" }),
}));
vi.mock("./api", () => ({
  createAbRun: async () => ({ id: "比較履歴" }),
  setAbRunChosen: mocks.choose,
}));
vi.mock("@/lib/agentRunResumeApi", () => ({
  invokeAgentRunInterruptedStatus: async () => "none",
}));

// 比較と採用は lazy の読み込みを挟む。遅い runner では既定の待ち（1 秒）を超える。
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });
afterAll(() => {
  configure({ asyncUtilTimeout: 1_000 });
  vi.resetConfig();
});

const projectId = "project-ab";
const workspacePath = "/workspace-ab";
const target = (sessionId: string) => ({
  workspacePath,
  projectId,
  sessionId,
  scopeSlot: "project:::",
});

function saveDraft(sessionId: string, text: string) {
  const binding = target(sessionId);
  const key = chatInputDraftKey(binding);
  writeChatInputDraft(key, binding, 0, {
    doc: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    },
    commandId: null,
  });
  return key;
}

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.append.mockReset();
  await i18next.changeLanguage("ja");
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspacePath: workspacePath,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
  });
  useChatStore.setState({
    activeProjectId: projectId,
    activeSessionId: "chat-a",
    chatScope: "project",
    isLoadingMessages: false,
    isLoadingSessions: false,
    isStreaming: false,
    buildPromptForCopy: async (text) => text,
    appendAdoptedAbTurn: mocks.append,
  });
  useSettingsStore.setState({ cache: { "abTest.defaultModelB": "model-b" } });
  await loadAgentRunInterruptionGate();
  const { useAgentRunInterruptionStore } =
    await import("@/application/chat/agentRunInterruptionStore");
  await waitFor(() => {
    const { selection, byConversation } =
      useAgentRunInterruptionStore.getState();
    expect(selection?.request.chatSessionId).toBe("chat-a");
    expect(byConversation.get(selection?.key ?? "")).toBe("none");
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
});

async function compare() {
  const key = saveDraft("chat-a", "比較する下書き");
  render(<ChatInput onSend={async () => false} />);
  const input = screen.getByRole("textbox") as HTMLElement & { editor: Editor };
  const { editor } = input;
  const open = screen.getByRole("button", { name: "A/B" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  fireEvent.click(await screen.findByRole("button", { name: "比較を実行" }));
  const [adopt] = await screen.findAllByRole("button", {
    name: "この枠を採用",
  });
  // 採用の対象の控えは、結果を描画した後の effect で入る。ボタンが見えた直後は
  // まだのことがあり、その間の click は何も知らせずに捨てられる（負荷の高い CI で
  // append が 0 回になった）。React の保留中の仕事を流してから返す。
  await act(async () => {});
  return { adopt, editor, input, key };
}

it.each(["同じ会話で書き直す", "別の会話を開く", "下書きをそのままにする"])(
  "採用の保存が終わったときに下書きを照合する（%s）",
  async (change) => {
    const { adopt, editor, input, key } = await compare();
    let finishSave!: (ok: boolean) => void;
    mocks.append.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finishSave = resolve;
      }),
    );
    fireEvent.click(adopt);
    await waitFor(() => expect(mocks.append).toHaveBeenCalledOnce());

    let expectedKey = key;
    if (change === "同じ会話で書き直す") {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(() => {
        editor.commands.setContent("新しい下書き");
        fireEvent.blur(input);
      });
    } else if (change === "別の会話を開く") {
      expectedKey = saveDraft("chat-b", "別の会話の下書き");
      act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
    }
    const expected =
      change === "下書きをそのままにする"
        ? { draft: null, text: "" }
        : { draft: readChatInputDraft(expectedKey), text: editor.getText() };
    if (change !== "下書きをそのままにする") {
      expect(expected.draft).not.toBeNull();
      expect(expected.text).toBe(
        change === "別の会話を開く" ? "別の会話の下書き" : "新しい下書き",
      );
    }

    await act(async () => finishSave(true));
    // 保存の後の処理は複数の非同期の段を挟むので、成功の通知まで待つ。
    await waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
    expect(editor.getText()).toBe(expected.text);
    expect(readChatInputDraft(expectedKey)).toEqual(expected.draft);
  },
);

it("比較の会話を切り替えた場合は理由を表示し、採用を進めない", async () => {
  const { adopt } = await compare();
  mocks.append.mockResolvedValue(false);
  act(() => useChatStore.setState({ activeSessionId: "chat-b" }));
  await act(async () => fireEvent.click(adopt));
  // 理由の通知は訳の lazy な読み込みの後に出る。出てから「何も呼ばれない」を確かめる。
  await waitFor(() =>
    expect(mocks.error).toHaveBeenCalledWith(
      "比較を始めた会話が変わったため、採用できません。もとの会話を開いてください。",
    ),
  );
  expect(mocks.choose).not.toHaveBeenCalled();
  expect(mocks.append).not.toHaveBeenCalled();
});

// 現れた採用ボタンを、React の保留中の effect が流れる前の microtask で押す。
// act や findBy は effect を流してしまい、この窓が見えなくなる。
function clickAsSoonAsAdoptAppears() {
  return new Promise<void>((resolve) => {
    const observer = new MutationObserver(() => {
      const adopt = [...document.querySelectorAll("button")].find(
        (button) => button.textContent === "この枠を採用" && !button.disabled,
      );
      if (!adopt) return;
      observer.disconnect();
      fireEvent.click(adopt);
      resolve();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

it("結果が出た直後に押した採用も、捨てずに保存まで進める", async () => {
  saveDraft("chat-a", "比較する下書き");
  render(<ChatInput onSend={async () => false} />);
  const open = screen.getByRole("button", { name: "A/B" });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  const run = await screen.findByRole("button", { name: "比較を実行" });
  mocks.append.mockResolvedValue(true);
  const clicked = clickAsSoonAsAdoptAppears();
  fireEvent.click(run);
  await clicked;
  await waitFor(() => expect(mocks.append).toHaveBeenCalledOnce());
});

async function adoptWithPendingDecision(slotIndex: number) {
  let decide!: (ok: boolean) => void;
  const onAdopt = vi.fn();
  const view = render(
    <AbChatDialog
      open
      onOpenChange={() => {}}
      projectId={projectId}
      basePrompt="比較する本文"
      beforeAdopt={(targetIsCurrent) => ({
        isCurrent: targetIsCurrent,
        decision: new Promise<boolean>((resolve) => {
          decide = resolve;
        }),
      })}
      onAdopt={onAdopt}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "比較を実行" }));
  const adopt = await screen.findAllByRole("button", {
    name: "この枠を採用",
  });
  await act(async () => {
    fireEvent.click(adopt[slotIndex]);
  });
  return { decide, onAdopt, view };
}

it.each([
  ["そのまま", 1],
  ["比較を閉じる", 0],
  ["その枠を消す", 0],
] as const)(
  "判定を待つ間の変化（%s）に合わせて、採用の有無を決める",
  async (change, adoptions) => {
    const { decide, onAdopt, view } = await adoptWithPendingDecision(1);
    if (change === "比較を閉じる") view.unmount();
    if (change === "その枠を消す") {
      fireEvent.click(
        screen.getByRole("button", { name: i18next.t("abTest.removeSlot") }),
      );
    }
    await act(async () => decide(true));
    expect(mocks.choose).toHaveBeenCalledTimes(adoptions);
    expect(onAdopt).toHaveBeenCalledTimes(adoptions);
  },
);
