// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => vi.fn());
vi.mock("@/../electron/shared/readDomain/lib/storedHtmlText", (original) => {
  loaded();
  return original();
});

// どれも起動時に読む。平文化は使う時に読み込む。
it.each([
  ["会話の API", () => import("@/features/chat/chatApi")],
  ["会話の文脈", () => import("@/features/chat/contextBuilder")],
  ["伏線", () => import("@/features/foreshadow/foreshadowStore")],
  ["あらすじの提案", () => import("@/features/editor/synopsisSuggestionStore")],
  ["あらすじの欄", () => import("@/features/tree/SynopsisArea")],
  ["本文の読み取り", () => import("@/features/editor/document/readStoredBody")],
  ["ゴミ箱", () => import("@/features/trash-bin/captureHooks")],
])(
  "%sを読み込んでも HTML の読み取りを読み込まない",
  async (_, load) => {
    await load();
    expect(loaded).not.toHaveBeenCalled();
  },
  60_000,
);

it("平文化を使う時は HTML の読み取りを読み込む", async () => {
  await import("@/lib/prosemirror");
  expect(loaded).toHaveBeenCalledOnce();
});
