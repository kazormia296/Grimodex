import {
  buildSummarizationPromptJa,
  SUMMARIZATION_OMITTED_JA,
} from "./summarization";
import {
  buildGenerateBeatsMessagesJa,
  buildGenerateSynopsisMessagesJa,
} from "./beatGenerate";
import {
  buildProposePastSetupsPromptJa,
  buildEvaluateSetupStrengthPromptJa,
  buildAuditChapterPromptJa,
  buildForeshadowReviewExtractionPromptJa,
} from "./foreshadow";
import {
  buildProposePlotThreadsPromptJa,
  buildPlotReviewExtractionPromptJa,
} from "./plotThread";
import {
  buildSynopsisFromContentPromptJa,
  buildSessionTitlePromptJa,
} from "./chatApi";
import { buildCandidateJudgmentPromptJa } from "./cj";
import { buildRelationClassifyPromptJa } from "./codexRelationClassify";
import { buildYomiEstimationPromptJa } from "./codexYomi";
import {
  buildImportExtractPromptJa,
  buildImportPartitionPromptJa,
  buildImportRoleClassifyPromptJa,
} from "./genericImport";

// 同期の入口で使う項目は index.ts に残し、非同期の入口からだけ読む。
export const JA_LAZY_CATALOG = {
  summarization: {
    buildPrompt: buildSummarizationPromptJa,
    omitted: SUMMARIZATION_OMITTED_JA,
  },
  beatGenerate: {
    buildGenerateBeatsMessages: buildGenerateBeatsMessagesJa,
    buildGenerateSynopsisMessages: buildGenerateSynopsisMessagesJa,
  },
  foreshadow: {
    buildProposePastSetupsPrompt: buildProposePastSetupsPromptJa,
    buildEvaluateSetupStrengthPrompt: buildEvaluateSetupStrengthPromptJa,
    buildAuditChapterPrompt: buildAuditChapterPromptJa,
    buildForeshadowReviewExtractionPrompt:
      buildForeshadowReviewExtractionPromptJa,
  },
  plotThread: {
    buildProposePlotThreadsPrompt: buildProposePlotThreadsPromptJa,
    buildPlotReviewExtractionPrompt: buildPlotReviewExtractionPromptJa,
  },
  chatApi: {
    buildSynopsisFromContentPrompt: buildSynopsisFromContentPromptJa,
    buildSessionTitlePrompt: buildSessionTitlePromptJa,
  },
  codexJudgment: {
    buildCandidateJudgmentPrompt: buildCandidateJudgmentPromptJa,
  },
  codexRelationClassify: {
    buildRelationClassifyPrompt: buildRelationClassifyPromptJa,
  },
  codexYomi: {
    buildYomiEstimationPrompt: buildYomiEstimationPromptJa,
  },
  genericImport: {
    buildRoleClassifyPrompt: buildImportRoleClassifyPromptJa,
    buildPartitionPrompt: buildImportPartitionPromptJa,
    buildExtractPrompt: buildImportExtractPromptJa,
  },
};
