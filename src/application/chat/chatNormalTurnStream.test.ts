import { describe, expect, it, vi } from "vitest";
import type { ChatSystem } from "@/features/chat/chatSendContext";
import { resolveChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import {
  normalTurnLoopOptions,
  rebuiltSystemRecorder,
} from "./chatNormalTurnStream";

it("通常の会話の道具の予算も、窓から出力の予約を引いて決める", () => {
  const route = resolveChatTurnRoute({
    surface: "chat",
    activeSettings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai",
      model: "gpt-5.4",
    },
    activeApiVariant: "responses",
    taskEffort: "medium",
  });
  expect(route.outputBudget.responseReservationTokens).toBe(32_000);
  const prompts = { agentControl: () => ({}) } as unknown as Parameters<
    typeof normalTurnLoopOptions
  >[0];
  expect(normalTurnLoopOptions(prompts, "ja", route)).toMatchObject({
    contextWindow: 1_050_000,
    tokenBudget: 305_400,
  });
  expect(normalTurnLoopOptions(prompts, "ja", undefined)).toMatchObject({
    contextWindow: 0,
    tokenBudget: 2_000,
  });
});

describe("rebuiltSystemRecorder", () => {
  const sources = {} as NonNullable<
    Parameters<typeof rebuiltSystemRecorder>[0]
  >;
  const recorded = (next: ChatSystem, segments?: string[]) => {
    const record = vi.fn();
    const begin = vi.fn();
    const check = rebuiltSystemRecorder(sources, segments, record, begin);
    expect(check?.sendSources).toBe(sources);
    check?.onSendAccepted(next);
    expect(begin).toHaveBeenCalledOnce();
    return record.mock.calls;
  };

  it("区切りで送る回は区切りをつないだ文を、そうでなければ全体の文を渡す", () => {
    const next = { prompt: "全体", cacheSegments: ["前", "中"] };
    expect(recorded({ ...next, volatileTail: "後" }, ["元"])).toEqual([
      ["前中後"],
    ]);
    expect(recorded(next, ["元"])).toEqual([["前中"]]);
    expect(recorded(next)).toEqual([["全体"]]);
    expect(recorded({ prompt: "全体" }, ["元"])).toEqual([["全体"]]);
  });

  it("照合する物が無ければ何も足さない", () => {
    expect(
      rebuiltSystemRecorder(undefined, [], vi.fn(), vi.fn()),
    ).toBeUndefined();
  });
});
