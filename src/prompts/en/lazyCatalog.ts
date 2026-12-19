// 英語の目録の残り（読込の時に取る）。`agentControl` は index.ts に静的のまま（送信の前段・予約量が使う）。
// この module は `loadEnglishPrompts`（index.ts）からだけ import() で読む。起動時の JS には入れない。
import type { PromptCatalog } from "../index";
import { EN_AGENT_CONTROL } from "./agentControl";
import { EN_CHAT_SYSTEM } from "./chatSystem";
import { buildSummarizationPromptEn } from "./summarization";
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
} from "./foreshadow";
import { buildProposePlotThreadsPromptEn } from "./plotThread";
import { buildCandidateJudgmentPromptEn } from "./codexJudgment";
import { buildYomiEstimationPromptEn } from "./codexYomi";
import {
  buildSynopsisFromContentPromptEn,
  buildSessionTitlePromptEn,
} from "./chatApi";

// 完全な英語カタログ。チャット/Beat/インライン AI/伏線/chatApi/agentControl を
// 英語版に差し替える（校閲(postEffect) は `loadPostEffectPrompts`）。
export const EN_CATALOG_FULL: PromptCatalog = {
  chatSystem: EN_CHAT_SYSTEM,
  agentControl: EN_AGENT_CONTROL,
  summarization: {
    buildPrompt: buildSummarizationPromptEn,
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
  },
  plotThread: {
    buildProposePlotThreadsPrompt: buildProposePlotThreadsPromptEn,
  },
  chatApi: {
    buildSynopsisFromContentPrompt: buildSynopsisFromContentPromptEn,
    buildSessionTitlePrompt: buildSessionTitlePromptEn,
  },
  codexJudgment: {
    buildCandidateJudgmentPrompt: buildCandidateJudgmentPromptEn,
  },
  codexYomi: {
    buildYomiEstimationPrompt: buildYomiEstimationPromptEn,
  },
};
