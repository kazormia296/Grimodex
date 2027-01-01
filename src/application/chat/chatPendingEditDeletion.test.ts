import { expect, it, vi } from "vitest";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { prepareWithSettledRows } from "./chatPendingEditDeletion";
import type { ChatState } from "./chatStoreTypes";

const row = (id: string) => ({ id }) as ChatMessage;

function conversation(...ids: string[]) {
  let state = {
    activeSessionId: "session",
    messages: ids.map(row),
  } as ChatState;
  return {
    get: () => state,
    remove: (id: string) => {
      state = {
        ...state,
        messages: state.messages.filter((message) => message.id !== id),
      };
    },
  };
}

it("準備の間に消えた行が控えにあれば、今の一覧で準備し直す", async () => {
  const chat = conversation("a", "b");
  const prepare = vi.fn(async () => {
    const capturedMessages = chat.get().messages;
    if (prepare.mock.calls.length === 1) chat.remove("b");
    return { capturedMessages };
  });
  const prepared = await prepareWithSettledRows(chat.get, prepare, () => true);
  expect(prepared?.capturedMessages).toEqual([row("a")]);
  expect(prepare).toHaveBeenCalledTimes(2);
});

it("行が消え、ほかの送信条件も変わっていれば、準備し直さずに断る", async () => {
  const chat = conversation("a", "b");
  const prepare = vi.fn(async () => {
    const capturedMessages = chat.get().messages;
    chat.remove("b");
    return { capturedMessages };
  });
  expect(
    await prepareWithSettledRows(chat.get, prepare, () => false),
  ).toBeNull();
  expect(prepare).toHaveBeenCalledOnce();
});

it("消えた行が無ければ、準備の結果を待たずにそのまま返す", () => {
  const chat = conversation("a");
  const prepared = { capturedMessages: chat.get().messages };
  expect(prepareWithSettledRows(chat.get, () => prepared, vi.fn())).toBe(
    prepared,
  );
  expect(prepareWithSettledRows(chat.get, () => null, vi.fn())).toBeNull();
});
