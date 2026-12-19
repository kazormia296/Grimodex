// 英語の目録の残り（読込の時に取る）。`chatSystem` と `agentControl` は index.ts に静的のまま。
// 静的のまま置くのは、送信の前段・予約量が英語を読めるようにするため（agentControl は D2）、
// および、この目録と共有する依存を別の chunk に分けないため（chatSystem）。
// この module は `loadEnglishPrompts`（index.ts）からだけ import() で読む。起動時の JS には入れない。
import type { PromptCatalog } from "../index";
import { EN_AGENT_CONTROL } from "./agentControl";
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

// 英語の目録（chatSystem を除く）。index.ts が chatSystem を足して完全な英語の目録にする。
// 校閲(postEffect) は `loadPostEffectPrompts`。
export const EN_CATALOG_LAZY: Omit<PromptCatalog, "chatSystem"> = {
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
