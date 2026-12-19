// 英語の指示文の遅延読込（B1・B2）。読込の前の英語は、ja を返さず throw する。
// test-setup は英語を先に読むので、ここでは module を取り直して未読込の状態を作る。
import { beforeEach, describe, expect, it, vi } from "vitest";

describe("英語の指示文の遅延読込", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("B1: 未読込の英語の目録は throw し、ja の目録を返さない", async () => {
    const prompts = await import("@/prompts/index");
    expect(prompts.isEnglishPromptsLoaded()).toBe(false);
    expect(() => prompts.getPromptCatalog("en")).toThrow();
  });

  it("B2: 読込の後、英語の目録の各項目は英語の本文と同じ", async () => {
    const prompts = await import("@/prompts/index");
    await prompts.loadEnglishPrompts();
    expect(prompts.isEnglishPromptsLoaded()).toBe(true);

    const en = prompts.getPromptCatalog("en");
    // 比べる本文は、同じ module instance から取る（resetModules の後の import）。
    const chatSystem = await import("@/prompts/en/chatSystem");
    const agentControl = await import("@/prompts/en/agentControl");
    const beat = await import("@/prompts/en/beat");
    expect(en.chatSystem).toBe(chatSystem.EN_CHAT_SYSTEM);
    expect(en.agentControl).toBe(agentControl.EN_AGENT_CONTROL);
    expect(en.beat.buildSystemPrompt).toBe(beat.buildBeatSystemPromptEn);
    expect(en.beat.buildUserPrompt).toBe(beat.buildBeatUserPromptEn);
  });
});
