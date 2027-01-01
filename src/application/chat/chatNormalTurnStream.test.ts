import { describe, expect, it, vi } from "vitest";
import type { ChatSystem } from "@/features/chat/chatSendContext";
import { rebuiltSystemRecorder } from "./chatNormalTurnStream";

describe("rebuiltSystemRecorder", () => {
  const sources = {} as NonNullable<
    Parameters<typeof rebuiltSystemRecorder>[0]
  >;
  const recorded = (next: ChatSystem, segments?: string[]) => {
    const record = vi.fn();
    const check = rebuiltSystemRecorder(sources, segments, record);
    expect(check?.sendSources).toBe(sources);
    check?.onRebuilt(next);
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
    expect(rebuiltSystemRecorder(undefined, [], vi.fn())).toBeUndefined();
  });
});
