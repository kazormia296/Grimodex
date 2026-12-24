import type { PromptLang } from "./shared/types";
import { JA_CHAT_SYSTEM } from "./ja/chatSystem";
import { JA_AGENT_CONTROL } from "./ja/agentControl";
import { buildSummarizationPromptJa } from "./ja/summarization";
import { buildBeatSystemPromptJa, buildBeatUserPromptJa } from "./ja/beat";
import { buildMentionRolesPromptJa } from "./ja/inferMentionRoles";
import {
  buildInlineAiSystemPromptJa,
  buildInlineAiUserPromptJa,
} from "./ja/inlineAi";
import {
  buildGenerateBeatsMessagesJa,
  buildGenerateSynopsisMessagesJa,
} from "./ja/beatGenerate";
import {
  buildProposePastSetupsPromptJa,
  buildEvaluateSetupStrengthPromptJa,
  buildAuditChapterPromptJa,
  buildForeshadowReviewExtractionPromptJa,
} from "./ja/foreshadow";
import { buildProposePlotThreadsPromptJa } from "./ja/plotThread";
import { buildPlotReviewExtractionPromptJa } from "./ja/plotThread";
import {
  buildSynopsisFromContentPromptJa,
  buildSessionTitlePromptJa,
} from "./ja/chatApi";
// 校閲(postEffect) の指示文は起動時には読まない（`loadPostEffectPrompts` が使う時に読む）。
// ここに静的な値の import を足すと、起動時の JS の graph に戻る。
import type { JA_POST_EFFECT } from "./ja/postEffect";
import { buildCandidateJudgmentPromptJa } from "./ja/cj";
import { buildYomiEstimationPromptJa } from "./ja/codexYomi";
// 英語の agentControl は静的のまま（送信の前段・予約量が英語を読めるように。D2）。
// 英語の chatSystem も静的（遅延の目録と共有する依存を、共有 chunk に分けないため）。
// 英語の残りの目録は、読込の時に取る（`./en/lazyCatalog`。`loadEnglishPrompts` だけが読む）。
import { EN_AGENT_CONTROL } from "./en/agentControl";
import { EN_CHAT_SYSTEM } from "./en/chatSystem";

const JA_CATALOG = {
  chatSystem: JA_CHAT_SYSTEM,
  agentControl: JA_AGENT_CONTROL,
  summarization: {
    buildPrompt: buildSummarizationPromptJa,
  },
  beat: {
    buildSystemPrompt: buildBeatSystemPromptJa,
    buildUserPrompt: buildBeatUserPromptJa,
  },
  inferMentionRoles: {
    buildPrompt: buildMentionRolesPromptJa,
  },
  inlineAi: {
    buildSystemPrompt: buildInlineAiSystemPromptJa,
    buildUserPrompt: buildInlineAiUserPromptJa,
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
  codexYomi: {
    buildYomiEstimationPrompt: buildYomiEstimationPromptJa,
  },
};

/** postEffect の各 system prompt を string 値に widen した形 (ja/en 共通)。 */
export type PostEffectPrompts = { [K in keyof typeof JA_POST_EFFECT]: string };

export type PromptCatalog = typeof JA_CATALOG;

// 英語の目録は読込の後に入る（未読込の間は null）。残りの英語の本文は `./en/lazyCatalog`。
let englishCatalog: PromptCatalog | null = null;
let englishLoading: Promise<void> | null = null;

/** 英語の目録が読込済みか（同期の確認。読込は行わない）。 */
export function isEnglishPromptsLoaded(): boolean {
  return englishCatalog !== null;
}

/**
 * 英語の指示文を読む（1 回だけ。成功は保持し、失敗は次の呼出しでやり直す）。
 * import() はこの 1 箇所だけにする（依存を別の chunk に複製しないため）。
 */
export function loadEnglishPrompts(): Promise<void> {
  if (englishCatalog) return Promise.resolve();
  if (!englishLoading) {
    englishLoading = import("./en/lazyCatalog")
      .then((mod) => {
        englishCatalog = {
          ...mod.EN_CATALOG_LAZY,
          chatSystem: EN_CHAT_SYSTEM,
          agentControl: EN_AGENT_CONTROL,
        };
      })
      .catch((error: unknown) => {
        // 失敗は保持しない。次の呼出しで読み直す（成功側で例外が起きた時も同じ）。
        englishLoading = null;
        throw error;
      });
  }
  return englishLoading;
}

/** 英語の作品で、まだ読んでいない時だけ true（同期の確認。送信の開始時刻を変えないため）。 */
export function englishPromptsPending(lang: PromptLang | string): boolean {
  return lang === "en" && englishCatalog === null;
}

/** 非同期の入口の先頭で使う。英語以外（日本語を含む）は何も読まない。 */
export async function ensurePromptsForLanguage(
  lang: PromptLang | string,
): Promise<void> {
  if (englishPromptsPending(lang)) await loadEnglishPrompts();
}

const _warned = new Set<string>();

function warnUnknownLang(lang: string): void {
  if (!_warned.has(lang)) {
    console.warn(`[prompts] no catalog for lang="${lang}", falling back to ja`);
    _warned.add(lang);
  }
}

export function getPromptCatalog(lang: PromptLang | string): PromptCatalog {
  if (lang === "ja") return JA_CATALOG;
  if (lang === "en") {
    if (englishCatalog) return englishCatalog;
    // 未読込の英語は ja で代用しない。読込は loadEnglishPrompts が行う。
    throw new Error(
      "英語の指示文を読み込めていません。少し待ってからもう一度お試しください。",
    );
  }
  warnUnknownLang(lang);
  return JA_CATALOG;
}

/** 言語別の agent 制御。静的なので、英語も読込を要さない（送信の前段・予約量が使う）。 */
export function getAgentControlPrompts(
  lang: PromptLang | string,
): PromptCatalog["agentControl"] {
  if (lang === "en") return EN_AGENT_CONTROL;
  if (lang !== "ja") warnUnknownLang(lang);
  return JA_CATALOG.agentControl;
}

/** 言語別の chatSystem。静的なので、英語も読込を要さない（文脈の組立て・再開・プレビューが使う）。 */
export function getChatSystemPrompts(
  lang: PromptLang | string,
): PromptCatalog["chatSystem"] {
  if (lang === "en") return EN_CHAT_SYSTEM;
  if (lang !== "ja") warnUnknownLang(lang);
  return JA_CATALOG.chatSystem;
}

/**
 * 校閲(postEffect) の指示文を、使う時に読む。言語の選び方は `getPromptCatalog` と同じ。
 * typo カテゴリは英語向け(spelling/grammar/punctuation)を ja の5種に union 済
 * (Rust allow-list / FE TypoCategory)。
 */
export async function loadPostEffectPrompts(
  lang: PromptLang | string,
): Promise<PostEffectPrompts> {
  if (lang !== "ja" && lang !== "en") warnUnknownLang(lang);
  if (lang === "en") {
    return (await import("./en/postEffect")).EN_POST_EFFECT;
  }
  // ja/en は `as const` で互いに異なる文字列リテラル型になるため、string へ widen する。
  return (await import("./ja/postEffect")).JA_POST_EFFECT as PostEffectPrompts;
}
