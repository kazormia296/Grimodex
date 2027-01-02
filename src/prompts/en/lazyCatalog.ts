// 英語の目録の残り（読込の時に取る）。`chatSystem` と `agentControl` は index.ts に静的のまま。
// agentControl は index.ts の静的な import から組み立てる（送信の前段・予約量が英語を読めるように。D2）。
// chatSystem も静的（この目録と共有する依存を、別の chunk に分けないため）。
// この module は `loadEnglishPrompts`（index.ts）からだけ import() で読む。起動時の JS には入れない。
import type { PromptCatalog } from "../index";
import {
  buildSummarizationPromptEn,
  SUMMARIZATION_OMITTED_EN,
} from "./summarization";
import { buildBeatSystemPromptEn, buildBeatUserPromptEn } from "./beat";
import { buildMentionRolesPromptEn } from "./inferMentionRoles";
import {
  buildInlineAiSystemPromptEn,
  buildInlineAiUserPromptEn,
} from "./inlineAi";
import {
  buildGenerateBeatsMessagesEn,
  buildGenerateSynopsisMessagesEn,
} from "./beatGenerate";
import {
  buildProposePastSetupsPromptEn,
  buildEvaluateSetupStrengthPromptEn,
  buildAuditChapterPromptEn,
  buildForeshadowReviewExtractionPromptEn,
} from "./foreshadow";
import { buildProposePlotThreadsPromptEn } from "./plotThread";
import { buildPlotReviewExtractionPromptEn } from "./plotThread";
import { buildCandidateJudgmentPromptEn } from "./codexJudgment";
import { buildRelationClassifyPromptEn } from "./codexRelationClassify";
import { buildYomiEstimationPromptEn } from "./codexYomi";
import {
  buildImportExtractPromptEn,
  buildImportPartitionPromptEn,
  buildImportRoleClassifyPromptEn,
} from "./genericImport";
import {
  buildSynopsisFromContentPromptEn,
  buildSessionTitlePromptEn,
} from "./chatApi";

// 英語の目録（chatSystem と agentControl を除く）。index.ts が両方を静的に足して完全な英語の目録にする。
// 校閲(postEffect) は `loadPostEffectPrompts`。
export const EN_CATALOG_LAZY: Omit<
  PromptCatalog,
  "chatSystem" | "agentControl"
> = {
  summarization: {
    buildPrompt: buildSummarizationPromptEn,
    omitted: SUMMARIZATION_OMITTED_EN,
  },
  beat: {
    buildSystemPrompt: buildBeatSystemPromptEn,
    buildUserPrompt: buildBeatUserPromptEn,
  },
  inferMentionRoles: {
    buildPrompt: buildMentionRolesPromptEn,
  },
  inlineAi: {
    buildSystemPrompt: buildInlineAiSystemPromptEn,
    buildUserPrompt: buildInlineAiUserPromptEn,
  },
  beatGenerate: {
    buildGenerateBeatsMessages: buildGenerateBeatsMessagesEn,
    buildGenerateSynopsisMessages: buildGenerateSynopsisMessagesEn,
  },
  foreshadow: {
    buildProposePastSetupsPrompt: buildProposePastSetupsPromptEn,
    buildEvaluateSetupStrengthPrompt: buildEvaluateSetupStrengthPromptEn,
    buildAuditChapterPrompt: buildAuditChapterPromptEn,
    buildForeshadowReviewExtractionPrompt:
      buildForeshadowReviewExtractionPromptEn,
  },
  plotThread: {
    buildProposePlotThreadsPrompt: buildProposePlotThreadsPromptEn,
    buildPlotReviewExtractionPrompt: buildPlotReviewExtractionPromptEn,
  },
  chatApi: {
    buildSynopsisFromContentPrompt: buildSynopsisFromContentPromptEn,
    buildSessionTitlePrompt: buildSessionTitlePromptEn,
  },
  codexJudgment: {
    buildCandidateJudgmentPrompt: buildCandidateJudgmentPromptEn,
  },
  codexRelationClassify: {
    buildRelationClassifyPrompt: buildRelationClassifyPromptEn,
  },
  codexYomi: {
    buildYomiEstimationPrompt: buildYomiEstimationPromptEn,
  },
  genericImport: {
    buildRoleClassifyPrompt: buildImportRoleClassifyPromptEn,
    buildPartitionPrompt: buildImportPartitionPromptEn,
    buildExtractPrompt: buildImportExtractPromptEn,
  },
};
