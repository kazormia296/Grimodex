// @vitest-environment happy-dom
// 実の wrapper・host・登録簿をつなぎ、preload の bridge だけを作り物にして、
// 内部通信が失敗した時のカードを確かめる。
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearPendingAgentApproval,
  setPendingAgentApproval,
} from "@/application/chat/agentApprovalRegistry";
import AgentApprovalHost from "./AgentApprovalHost";

vi.mock("@/application/chat/agentApprovalAvailability", () => ({
  AGENT_APPROVAL_ENABLED: true,
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ja" } }),
}));
vi.mock("@/features/chronicle/api", () => ({
  getProjectCalendar: vi.fn(),
  calendarFromRow: vi.fn(),
}));

const K = "chat.agentApproval";
const EXPIRES_IN_MS = 30 * 60_000;

/** main の受け口が失敗を返す時の封筒。 */
const FAILED = { ok: false, error: "agent approval request failed" } as const;

function awaiting() {
  return {
    kind: "awaiting",
    interactionId: "i1",
    executionId: "e1",
    chatMessageId: "m1",
    toolCallId: "t1",
    expiresAt: new Date(Date.now() + EXPIRES_IN_MS).toISOString(),
    card: {
      layout: "fields",
      toolName: "update_codex_entry",
      target: { id: "c1", label: "灯台守" },
      fields: [
        {
          field: "summary",
          before: { kind: "text", text: "古い概要" },
          after: { kind: "text", text: "新しい概要" },
        },
      ],
    },
  };
}

function installMain() {
  const main = {
    /** main が受けた回答。受けるのは最初の 1 回だけ。 */
    taken: [] as string[],
    getCalls: 0,
    answerCalls: 0,
    getDown: false,
    /** 回答が main に届かない。 */
    answerDown: false,
    /** main は回答を受けるが、返答が画面に届かない。 */
    replyLost: false,
  };
  const first = awaiting();
  const invoke = async (command: string, request: { decision?: string }) => {
    if (command === "agent_approval_get") {
      main.getCalls += 1;
      if (main.getDown) return FAILED;
      const value = main.taken[0]
        ? { kind: "closed", interactionId: "i1", state: main.taken[0] }
        : first;
      return { ok: true, value };
    }
    main.answerCalls += 1;
    if (main.answerDown) return FAILED;
    const accepted = main.taken.length === 0;
    if (accepted) main.taken.push(request.decision ?? "");
    if (main.replyLost) return FAILED;
    return { ok: true, value: accepted ? "accepted" : "unknown" };
  };
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: { shell: "electron", invoke, listen: () => () => undefined },
  });
  return main;
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function mount() {
  render(<AgentApprovalHost conversationId="conversation" projectId="p1" />);
  await advance(0);
}

async function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
  await advance(0);
}

const button = (name: string) => screen.queryByRole("button", { name });

beforeEach(() => {
  vi.useFakeTimers();
  setPendingAgentApproval({
    conversationId: "conversation",
    projectId: "p1",
    interactionId: "i1",
  });
});

afterEach(() => {
  cleanup();
  clearPendingAgentApproval("conversation", "i1");
  delete window.grimodex;
  vi.useRealTimers();
});

describe("AgentApprovalHost の内部通信の失敗", () => {
  it("offers a retry, only on the author's press, when the first read fails", async () => {
    const main = installMain();
    main.getDown = true;
    await mount();

    expect(screen.getByRole("alert")).toHaveTextContent(`${K}.loadFailed`);
    expect(button(`${K}.approve`)).toBeNull();
    await advance(EXPIRES_IN_MS * 4);
    expect(main.getCalls).toBe(1);

    main.getDown = false;
    await press("common.retry");
    expect(button(`${K}.approve`)).not.toBeNull();
  });

  it("lets the author send again when the answer did not arrive", async () => {
    const main = installMain();
    await mount();
    main.answerDown = true;
    await press(`${K}.approve`);

    expect(screen.getByRole("alert")).toHaveTextContent(`${K}.sendFailed`);
    expect(main.taken).toEqual([]);

    main.answerDown = false;
    await press(`${K}.approve`);
    expect(main.taken).toEqual(["approved"]);
    expect(screen.getByText(`${K}.approved`)).toBeTruthy();
  });

  it("shows the outcome main already has when only the reply is lost", async () => {
    const main = installMain();
    await mount();
    main.replyLost = true;
    await press(`${K}.approve`);

    expect(main.taken).toEqual(["approved"]);
    expect(main.answerCalls).toBe(1);
    expect(screen.getByText(`${K}.approved`)).toBeTruthy();
    expect(screen.queryByText(`${K}.sendFailed`)).toBeNull();
    expect(button(`${K}.approve`)).toBeNull();
    expect(button(`${K}.reject`)).toBeNull();
  });

  it("keeps the first answer when the author then presses the other one", async () => {
    const main = installMain();
    await mount();
    main.replyLost = true;
    main.getDown = true;
    await press(`${K}.approve`);

    // 返答も直後の読みも失敗した時は、届いたかを画面が知らない。
    expect(screen.getByRole("alert")).toHaveTextContent(`${K}.sendFailed`);

    main.replyLost = false;
    main.getDown = false;
    await press(`${K}.reject`);
    expect(main.taken).toEqual(["approved"]);
    expect(main.answerCalls).toBe(2);
    expect(screen.getByText(`${K}.approved`)).toBeTruthy();
    expect(screen.queryByText(`${K}.sendFailed`)).toBeNull();
    expect(screen.queryByText(`${K}.rejected`)).toBeNull();
  });

  it("does not retry by itself while main keeps failing", async () => {
    const main = installMain();
    await mount();
    main.answerDown = true;
    main.getDown = true;
    await press(`${K}.approve`);
    expect([main.answerCalls, main.getCalls]).toEqual([1, 2]);

    // 期限の後の読み直しが 1 回だけあり、その後は何も送らない。
    await advance(EXPIRES_IN_MS * 4);
    expect([main.answerCalls, main.getCalls]).toEqual([1, 3]);
    expect(button(`${K}.approve`)).not.toBeNull();
  });
});
