// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatPanel } from "./ChatPanel";
import { useChatStore } from "./chatStore";
import { respondToCodexServerRequest } from "./codexAppApi";

const active = vi.hoisted(() => new Map<string, string>());
vi.mock("./chatStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chatStore")>()),
  isCurrentCodexTurn: (session: string, turn: string) =>
    active.get(session) === turn,
}));
vi.mock("./codexAppApi", () => ({
  respondToCodexServerRequest: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./useChatSessionLifecycle", () => ({
  useChatSessionLifecycle: vi.fn(),
}));
vi.mock("./components/ChatInput", () => ({ ChatInput: () => null }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

const card = () => screen.queryByTestId("codex-approval-card");
const open = (sessionId: string, projectId = "p") =>
  act(() =>
    useChatStore.setState({
      activeProjectId: projectId,
      activeSessionId: sessionId,
      activeSceneId: `scene-${sessionId}`,
      messages: [
        {
          id: "m",
          sessionId,
          role: "user",
          content: "質問",
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  );

async function setup() {
  active.set("A", "turn-A");
  active.set("B", "turn-B");
  let emit: (payload: unknown) => void;
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async () => ({ ok: true, value: { rows: [] } }),
    listen: (name: string, notify: typeof emit) => {
      if (name === "codex-app:event") emit = notify;
      return () => {};
    },
  });
  open("A");
  const { unmount } = render(<ChatPanel />);
  await act(async () => vi.dynamicImportSettled());
  const request = (
    sessionId: string,
    requestId = "r",
    grimodexTurnId = `turn-${sessionId}`,
  ) =>
    act(() =>
      emit({
        projectId: "p",
        sessionId,
        grimodexTurnId,
        event: {
          type: "approval-requested",
          kind: "file-change",
          requestId,
          title: `${sessionId}-${requestId}`,
          summary: "変更",
        },
      }),
    );
  const finish = (sessionId: string, retryable: boolean) =>
    act(() =>
      emit({
        projectId: "p",
        sessionId,
        grimodexTurnId: `turn-${sessionId}`,
        event: { type: "turn-error", retryable },
      }),
    );
  return { request, finish, unmount };
}

it("会話と場面を移っても承認を拒まず、裏に届いた分も起点でだけ回答できる", async () => {
  const { request } = await setup();
  request("A");
  expect(card()).toHaveTextContent("A-r");
  open("B");
  request("A", "next");
  expect(card()).toBeNull();
  request("B");
  expect(card()).toHaveTextContent("B-r");
  open("A");
  expect(respondToCodexServerRequest).not.toHaveBeenCalled();
  expect(card()).toHaveTextContent("A-r");
  await act(async () => {
    fireEvent.click(within(card()!).getAllByRole("button")[1]);
  });
  expect(respondToCodexServerRequest).toHaveBeenCalledExactlyOnceWith({
    projectId: "p",
    sessionId: "A",
    grimodexTurnId: "turn-A",
    requestId: "r",
    decision: "accept",
  });
  expect(card()).toHaveTextContent("A-next");
  open("B");
  expect(card()).toHaveTextContent("B-r");
});

it("表示を切り替えた直後に古いカードから回答を送らない", async () => {
  const { request } = await setup();
  request("A");
  const button = within(card()!).getAllByRole("button")[1];
  await act(async () => {
    useChatStore.setState({ activeSessionId: "B" });
    fireEvent.click(button);
  });
  expect(respondToCodexServerRequest).not.toHaveBeenCalled();
  open("A");
  expect(card()).toHaveTextContent("A-r");
});

it("明示停止した回の要求や遅着は残さず、ほかの会話の承認は維持する", async () => {
  const { request } = await setup();
  request("A");
  request("B");
  active.delete("A");
  act(() => useChatStore.setState({ isStreaming: false }));
  expect(card()).toBeNull();
  request("A", "late");
  expect(card()).toBeNull();
  open("B");
  expect(card()).toHaveTextContent("B-r");
});

it("一時的な失敗では残し、裏で終わった回の承認だけを取り除く", async () => {
  const { request, finish } = await setup();
  request("A");
  request("B");
  finish("A", true);
  expect(card()).toHaveTextContent("A-r");
  open("B");
  finish("A", false);
  expect(card()).toHaveTextContent("B-r");
  open("A");
  expect(card()).toBeNull();
  expect(respondToCodexServerRequest).not.toHaveBeenCalled();
});

it("会話の切替で承認期限を延ばさない", async () => {
  const { request } = await setup();
  vi.useFakeTimers();
  request("A");
  open("B");
  act(() => vi.advanceTimersByTime(119_999));
  request("A");
  open("A");
  expect(card()).toHaveTextContent("A-r");
  act(() => vi.advanceTimersByTime(1));
  expect(card()).toBeNull();
});

it.each(["project", "unmount", "pagehide"])(
  "作品を離れるときと終了時に全会話の保留を破棄する: %s",
  async (exit) => {
    const { request, unmount } = await setup();
    request("A");
    request("B");
    if (exit === "unmount") unmount();
    else if (exit === "pagehide") {
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
      expect(card()).toBeNull();
    } else {
      open("A", "other");
      open("A");
      expect(card()).toBeNull();
    }
    expect(respondToCodexServerRequest).toHaveBeenCalledTimes(2);
    for (const sessionId of ["A", "B"]) {
      expect(respondToCodexServerRequest).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId, decision: "decline" }),
      );
    }
  },
);
