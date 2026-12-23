// @vitest-environment happy-dom
// MobileWorkspaceSurfaces.tsx の onSend が受付を sendMessage に渡す。
// 通常（HTTP・CLI・Codex app-server・Ollama）は chatTurnStoreActions.ts:2091 で送信開始時に通知する。
// Mastra は mastraTurnOwner.ts:2088 の送信直前の通知を chatTurnMastraEngine.ts:431–432 で受け、
// chatTurnStoreActions.ts:996–1000 で受付を通知する。
// Legacy agent は chatAgentSendToLLM.ts:99 から chatTurnStoreActions.ts:1062–1063 の受付を通知し、
// chatAgentSendToLLM.ts:121 で LLM に送信する。
// 3 経路を実行するにはストアと各送信経路のセットアップが必要なため、ここでは画面の受付・復旧を試験する。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getChatInputDraftPurges } from "@/features/chat/chatInputDraftPurge";
import {
  chatInputDraftKey,
  readChatInputDraft,
  writeChatInputDraft,
} from "@/features/chat/chatInputDraftStorage";
import {
  putChatInputReturn,
  resetChatInputReturnsForTests,
  textDraft,
} from "@/features/chat/chatInputReturns";
import { useChatStore } from "@/features/chat/chatStore";
import i18n from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { PhoneChatSurface } from "./PhoneChatSurface";

const sessionId = "phone-accept-session";
const draft = "Review the opening scene";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  localStorage.clear();
  resetChatInputReturnsForTests();
  setCurrentWorkspaceIdentity({
    path: "/ws/phone-chat-accept",
    openRevision: 1,
  });
  useChatStore.setState({
    activeProjectId: "project-1",
    activeSessionId: sessionId,
  });
});

afterEach(async () => {
  cleanup();
  setCurrentWorkspaceIdentity(null);
  const { activeProjectId, activeSessionId } = useChatStore.getInitialState();
  useChatStore.setState({ activeProjectId, activeSessionId });
  await i18n.changeLanguage("ja");
});

function submitDraft() {
  const onSend =
    vi.fn<React.ComponentProps<typeof PhoneChatSurface>["onSend"]>();
  render(
    <PhoneChatSurface
      messages={[]}
      activeSessionId={sessionId}
      onSend={onSend}
    />,
  );
  const input = screen.getByRole("textbox", { name: "Message" });
  fireEvent.change(input, { target: { value: draft } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(onSend).toHaveBeenCalledOnce();
  const [text, accept, restore] = onSend.mock.calls[0];
  expect(text).toBe(draft);
  return { input, accept, restore };
}

describe("phone の送信受付", () => {
  it("keeps the draft until the send is accepted", () => {
    const { input } = submitDraft();

    expect(input).toHaveValue(draft);
  });

  it("clears the draft once accepted", () => {
    const { input, accept } = submitDraft();
    expect(input).toHaveValue(draft);

    act(() => {
      accept?.();
    });

    expect(input).toHaveValue("");
  });

  it("restores the draft after a rollback", () => {
    const { input, accept, restore } = submitDraft();
    act(() => {
      accept?.();
    });
    expect(input).toHaveValue("");

    act(() => {
      expect(restore(sessionId)).toBe(true);
    });

    expect(input).toHaveValue(draft);
  });

  it("別の会話の戻し稿が残ったまま移っても、移り先の保存済みの下書きを残す", () => {
    const from = "phone-accept-from";
    const to = "phone-accept-to";
    const returned = "戻した文";
    const saved = "保存済みの下書き";
    const target = (sessionId: string) => ({
      workspacePath: "/ws/phone-chat-accept",
      projectId: "project-1",
      sessionId,
      scopeSlot: "",
    });
    const onSend =
      vi.fn<React.ComponentProps<typeof PhoneChatSurface>["onSend"]>();
    const surface = (sessionId: string) => (
      <PhoneChatSurface
        messages={[]}
        activeSessionId={sessionId}
        onSend={onSend}
      />
    );
    const { rerender } = render(surface(from));
    const input = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(input, { target: { value: draft } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onSend).toHaveBeenCalledOnce();
    const [, accept, restore] = onSend.mock.calls[0];
    act(() => {
      accept?.();
    });
    expect(input).toHaveValue("");

    const move = (sessionId: string) => {
      act(() => {
        useChatStore.setState({ activeSessionId: sessionId });
      });
      rerender(surface(sessionId));
    };
    // 移り先へ移ってから、元の会話（from）の失敗した送信を戻す。
    move(to);
    act(() => {
      expect(restore(from)).toBe(true);
    });
    // 元の会話へ戻すと、戻した文が欄に入り、その保存稿は from の鍵で欄が持つ。
    move(from);
    expect(input).toHaveValue(draft);

    // 移り先に保存済みの下書きと、取り込み待ちの戻し文を置く。
    const purgeIndex = getChatInputDraftPurges().length;
    const toKey = chatInputDraftKey(target(to));
    expect(
      writeChatInputDraft(toKey, target(to), purgeIndex, textDraft(saved)),
    ).toBe("saved");
    putChatInputReturn({ target: target(to), purgeIndex, text: returned });

    // from の鍵の保存稿を欄が持ったまま移っても、移り先の保存済みの下書きを読んで残す。
    move(to);
    expect(input).toHaveValue(`${returned}\n\n${draft}\n\n${saved}`);
    expect(readChatInputDraft(toKey)?.doc).toEqual(
      textDraft(`${returned}\n\n${draft}\n\n${saved}`).doc,
    );
  });
});
