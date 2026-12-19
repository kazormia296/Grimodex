// 英語の指示文が未読込のままでも、静的な口（chatSystem・agentControl）と、それを使う文脈の組立てが
// 止まらないこと。読込に失敗した後で、送信の前段・再開・プレビューの組立てが throw しないための試験。
// 英語を読んだ時と同じ本文を返すことも確かめる（未読込でも本文を変えない）。
import { describe, expect, it, vi } from "vitest";
import {
  buildSystemPrompt,
  type SceneContext,
} from "@/features/chat/contextBuilder";

const scene: SceneContext = {
  id: "scene-1",
  title: "Dawn Dialogue",
  content: "Taro watched the light outside the window.",
};

describe("英語の指示文が未読込でも止まらない静的な口", () => {
  it("未読込の英語の chatSystem・agentControl は、読込を起こさず英語の本文を返す", async () => {
    vi.resetModules();
    const prompts = await import("@/prompts/index");
    expect(prompts.isEnglishPromptsLoaded()).toBe(false);

    const { EN_CHAT_SYSTEM } = await import("@/prompts/en/chatSystem");
    const { EN_AGENT_CONTROL } = await import("@/prompts/en/agentControl");
    expect(prompts.getChatSystemPrompts("en")).toBe(EN_CHAT_SYSTEM);
    expect(prompts.getAgentControlPrompts("en")).toBe(EN_AGENT_CONTROL);
    expect(prompts.isEnglishPromptsLoaded()).toBe(false);
  });

  it("未読込の英語でも、文脈の組立ては throw せず、読込を済ませた後と同じ本文を返す", async () => {
    const expected = buildSystemPrompt({ scene, lang: "en" });

    vi.resetModules();
    const prompts = await import("@/prompts/index");
    const contextBuilder = await import("@/features/chat/contextBuilder");
    expect(prompts.isEnglishPromptsLoaded()).toBe(false);

    expect(() =>
      contextBuilder.buildSystemPrompt({ scene, lang: "en" }),
    ).not.toThrow();
    expect(contextBuilder.buildSystemPrompt({ scene, lang: "en" })).toEqual(
      expected,
    );
    // 組立てだけでは英語の目録を読まない（読込は loadEnglishPrompts の一箇所から）。
    expect(prompts.isEnglishPromptsLoaded()).toBe(false);
  });

  it("未読込の英語で getPromptCatalog は従来どおり throw し、ja の目録を代用しない", async () => {
    vi.resetModules();
    const prompts = await import("@/prompts/index");
    expect(() => prompts.getPromptCatalog("en")).toThrow();
    expect(prompts.getPromptCatalog("ja").chatSystem).toBeDefined();
  });
});
