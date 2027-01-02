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

  it("B2: 読込の後、英語の目録の各項目は英語の本文と同じ（日本語の目録の葉を全て覆う）", async () => {
    const prompts = await import("@/prompts/index");
    await prompts.loadEnglishPrompts();
    expect(prompts.isEnglishPromptsLoaded()).toBe(true);

    // 比べる本文は、同じ module instance から取る（resetModules の後の import）。
    const summarization = await import("@/prompts/en/summarization");
    const beat = await import("@/prompts/en/beat");
    const mentionRoles = await import("@/prompts/en/inferMentionRoles");
    const inlineAi = await import("@/prompts/en/inlineAi");
    const beatGenerate = await import("@/prompts/en/beatGenerate");
    const foreshadow = await import("@/prompts/en/foreshadow");
    const plotThread = await import("@/prompts/en/plotThread");
    const chatApi = await import("@/prompts/en/chatApi");
    const codexJudgment = await import("@/prompts/en/codexJudgment");
    const codexRelationClassify =
      await import("@/prompts/en/codexRelationClassify");
    const codexYomi = await import("@/prompts/en/codexYomi");
    const genericImport = await import("@/prompts/en/genericImport");
    const chatSystem = await import("@/prompts/en/chatSystem");
    const agentControl = await import("@/prompts/en/agentControl");

    // 目録の葉（パス → 英語の本文）。葉の一覧は日本語の目録と一致しなければならない。
    const expected: Record<string, unknown> = {
      chatSystem: chatSystem.EN_CHAT_SYSTEM,
      agentControl: agentControl.EN_AGENT_CONTROL,
      "summarization.buildPrompt": summarization.buildSummarizationPromptEn,
      "summarization.omitted": summarization.SUMMARIZATION_OMITTED_EN,
      "beat.buildSystemPrompt": beat.buildBeatSystemPromptEn,
      "beat.buildUserPrompt": beat.buildBeatUserPromptEn,
      "inferMentionRoles.buildPrompt": mentionRoles.buildMentionRolesPromptEn,
      "inlineAi.buildSystemPrompt": inlineAi.buildInlineAiSystemPromptEn,
      "inlineAi.buildUserPrompt": inlineAi.buildInlineAiUserPromptEn,
      "beatGenerate.buildGenerateBeatsMessages":
        beatGenerate.buildGenerateBeatsMessagesEn,
      "beatGenerate.buildGenerateSynopsisMessages":
        beatGenerate.buildGenerateSynopsisMessagesEn,
      "foreshadow.buildProposePastSetupsPrompt":
        foreshadow.buildProposePastSetupsPromptEn,
      "foreshadow.buildEvaluateSetupStrengthPrompt":
        foreshadow.buildEvaluateSetupStrengthPromptEn,
      "foreshadow.buildAuditChapterPrompt":
        foreshadow.buildAuditChapterPromptEn,
      "foreshadow.buildForeshadowReviewExtractionPrompt":
        foreshadow.buildForeshadowReviewExtractionPromptEn,
      "plotThread.buildProposePlotThreadsPrompt":
        plotThread.buildProposePlotThreadsPromptEn,
      "plotThread.buildPlotReviewExtractionPrompt":
        plotThread.buildPlotReviewExtractionPromptEn,
      "chatApi.buildSynopsisFromContentPrompt":
        chatApi.buildSynopsisFromContentPromptEn,
      "chatApi.buildSessionTitlePrompt": chatApi.buildSessionTitlePromptEn,
      "codexJudgment.buildCandidateJudgmentPrompt":
        codexJudgment.buildCandidateJudgmentPromptEn,
      "codexRelationClassify.buildRelationClassifyPrompt":
        codexRelationClassify.buildRelationClassifyPromptEn,
      "codexYomi.buildYomiEstimationPrompt":
        codexYomi.buildYomiEstimationPromptEn,
      "genericImport.buildRoleClassifyPrompt":
        genericImport.buildImportRoleClassifyPromptEn,
      "genericImport.buildPartitionPrompt":
        genericImport.buildImportPartitionPromptEn,
      "genericImport.buildExtractPrompt":
        genericImport.buildImportExtractPromptEn,
    };

    const en = prompts.getPromptCatalog("en");
    for (const [path, value] of Object.entries(expected)) {
      expect(valueAt(en, path), path).toBe(value);
    }
    expect(() => prompts.getPromptCatalog("ja")).toThrow("日本語の指示文");
    await prompts.ensurePromptsForLanguage("ja");
    // 日本語の目録の葉が、英語の表に全て載っている（抜けがあれば、ここで落ちる）。
    expect(new Set(leafPaths(prompts.getPromptCatalog("ja")))).toEqual(
      new Set(Object.keys(expected)),
    );
  });
});

/** パス（"beat.buildSystemPrompt"）の値を取る。 */
function valueAt(root: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (node, key) => (node as Record<string, unknown>)[key],
      root,
    );
}

/** 目録の葉のパス。chatSystem・agentControl は値そのもの、他は関数と文字列の項目。 */
function leafPaths(catalog: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(catalog)) {
    if (key === "chatSystem" || key === "agentControl") {
      out.push(key);
      continue;
    }
    if (value && typeof value === "object") {
      for (const [sub, fn] of Object.entries(value)) {
        if (typeof fn === "function" || typeof fn === "string")
          out.push(`${key}.${sub}`);
      }
    }
  }
  return out;
}
