// 指示文の本文と公開名の固定（試験だけ。動作は変えない）。
// 英語・日本語の指示文を別の module へ移しても、本文（文字列の値）と公開名（関数の名前）、
// 目録の形が変わらないことを確かめる。モジュールを増減したら、この表も更新する。
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as jaAgentControl from "./ja/agentControl";
import * as jaBeat from "./ja/beat";
import * as jaBeatGenerate from "./ja/beatGenerate";
import * as jaChatApi from "./ja/chatApi";
import * as jaChatSystem from "./ja/chatSystem";
import * as jaCodexJudgment from "./ja/cj";
import * as jaCodexRelationClassify from "./ja/codexRelationClassify";
import * as jaCodexYomi from "./ja/codexYomi";
import * as jaGenericImport from "./ja/genericImport";
import * as jaForeshadow from "./ja/foreshadow";
import * as jaInferMentionRoles from "./ja/inferMentionRoles";
import * as jaInlineAi from "./ja/inlineAi";
import * as jaPlotThread from "./ja/plotThread";
import * as jaPostEffect from "./ja/postEffect";
import * as jaSummarization from "./ja/summarization";
import * as enAgentControl from "./en/agentControl";
import * as enBeat from "./en/beat";
import * as enBeatGenerate from "./en/beatGenerate";
import * as enChatApi from "./en/chatApi";
import * as enChatSystem from "./en/chatSystem";
import * as enCodexJudgment from "./en/codexJudgment";
import * as enCodexRelationClassify from "./en/codexRelationClassify";
import * as enCodexYomi from "./en/codexYomi";
import * as enGenericImport from "./en/genericImport";
import * as enForeshadow from "./en/foreshadow";
import * as enInferMentionRoles from "./en/inferMentionRoles";
import * as enInlineAi from "./en/inlineAi";
import * as enPlotThread from "./en/plotThread";
import * as enPostEffect from "./en/postEffect";
import * as enSummarization from "./en/summarization";
import { getPromptCatalog } from "./index";
import { buildBeatSystemPromptEn, buildBeatUserPromptEn } from "./en/beat";
import {
  buildInlineAiSystemPromptEn,
  buildInlineAiUserPromptEn,
} from "./en/inlineAi";
import { buildMentionRolesPromptEn } from "./en/inferMentionRoles";
import { buildSummarizationPromptEn } from "./en/summarization";
import { buildBeatSystemPromptJa, buildBeatUserPromptJa } from "./ja/beat";
import {
  buildInlineAiSystemPromptJa,
  buildInlineAiUserPromptJa,
} from "./ja/inlineAi";
import { buildMentionRolesPromptJa } from "./ja/inferMentionRoles";
import { buildSummarizationPromptJa } from "./ja/summarization";
import {
  buildStorySoFar,
  buildSystemPrompt,
} from "@/features/chat/contextBuilder";
import type { ChatMessage } from "@/features/chat/chatTypes";
import type { TreeNodeData } from "@/features/tree/treeStore";

const MODULES: Record<string, Record<string, unknown>> = {
  "ja/agentControl": jaAgentControl,
  "ja/beat": jaBeat,
  "ja/beatGenerate": jaBeatGenerate,
  "ja/chatApi": jaChatApi,
  "ja/chatSystem": jaChatSystem,
  "ja/codexJudgment": jaCodexJudgment,
  "ja/codexRelationClassify": jaCodexRelationClassify,
  "ja/codexYomi": jaCodexYomi,
  "ja/genericImport": jaGenericImport,
  "ja/foreshadow": jaForeshadow,
  "ja/inferMentionRoles": jaInferMentionRoles,
  "ja/inlineAi": jaInlineAi,
  "ja/plotThread": jaPlotThread,
  "ja/postEffect": jaPostEffect,
  "ja/summarization": jaSummarization,
  "en/agentControl": enAgentControl,
  "en/beat": enBeat,
  "en/beatGenerate": enBeatGenerate,
  "en/chatApi": enChatApi,
  "en/chatSystem": enChatSystem,
  "en/codexJudgment": enCodexJudgment,
  "en/codexRelationClassify": enCodexRelationClassify,
  "en/codexYomi": enCodexYomi,
  "en/genericImport": enGenericImport,
  "en/foreshadow": enForeshadow,
  "en/inferMentionRoles": enInferMentionRoles,
  "en/inlineAi": enInlineAi,
  "en/plotThread": enPlotThread,
  "en/postEffect": enPostEffect,
  "en/summarization": enSummarization,
};

const digest = (value: unknown): string =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex")
    .slice(0, 16);

// 各 module の文字列・オブジェクトの export（本文）の digest。関数の export は公開名だけを見る。
function textPins(): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const [name, mod] of Object.entries(MODULES)) {
    for (const key of Object.keys(mod).sort()) {
      const value = mod[key];
      if (typeof value === "function") continue;
      pins[`${name}.${key}`] = digest(value);
    }
  }
  return pins;
}

// 各 module の関数の export の名前の digest（公開名）。
function exportNamePins(): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const [name, mod] of Object.entries(MODULES)) {
    const fns = Object.keys(mod)
      .filter((key) => typeof mod[key] === "function")
      .sort();
    pins[name] = digest(fns);
  }
  return pins;
}

// 目録の形（キーの構造と、葉の型）の digest。値の本文は含めない。
function catalogShape(value: unknown): unknown {
  if (typeof value === "function") return "function";
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [
          key,
          catalogShape((value as Record<string, unknown>)[key]),
        ]),
    );
  }
  return typeof value;
}

const TEXT_PINS: Record<string, string> = {
  "ja/agentControl.JA_AGENT_CONTROL": "1072d1f835bfe6d6",
  "ja/chatSystem.JA_CHAT_SYSTEM": "9bdcdd50c34c5f24",
  "ja/chatSystem.JA_L1_TRIM_MARKERS": "c8bb7571810deeee",
  "ja/chatSystem.JA_L3_TRIM_MARKERS": "abdf5ad4b5968a98",
  "ja/chatSystem.JA_TYPE_LABELS": "4e16162e4e02d23a",
  "ja/postEffect.JA_POST_EFFECT": "e0f25fe059f0b19e",
  "ja/summarization.SUMMARIZATION_OMITTED_JA": "c29eb5edd7929d8a",
  "en/agentControl.EN_AGENT_CONTROL": "ea6a8068ab774e5c",
  "en/chatSystem.EN_CHAT_SYSTEM": "d5e29f365c1b1c37",
  "en/chatSystem.EN_L1_TRIM_MARKERS": "c8bb7571810deeee",
  "en/chatSystem.EN_L3_TRIM_MARKERS": "abdf5ad4b5968a98",
  "en/chatSystem.EN_TYPE_LABELS": "5ca499c44b2e5135",
  "en/postEffect.EN_POST_EFFECT": "9b8e201c4561b89b",
  "en/summarization.SUMMARIZATION_OMITTED_EN": "10db396975f37566",
};
const EXPORT_NAME_PINS: Record<string, string> = {
  "ja/agentControl": "4f53cda18c2baa0c",
  "ja/beat": "bf19f2248722955b",
  "ja/beatGenerate": "0b8de343bbeee329",
  "ja/chatApi": "dd73f92bf41b8888",
  "ja/chatSystem": "4f53cda18c2baa0c",
  "ja/codexJudgment": "d4ed2526f3e6fb66",
  "ja/codexRelationClassify": "9c8846ff971aebd3",
  "ja/codexYomi": "cfdd5d9eed76a55d",
  "ja/genericImport": "10824a082f8197ca",
  "ja/foreshadow": "80097bd8648fc2e2",
  "ja/inferMentionRoles": "c8309e3396bcc11c",
  "ja/inlineAi": "5692e06f7eccfc9b",
  "ja/plotThread": "2c1d9f10403271c3",
  "ja/postEffect": "4f53cda18c2baa0c",
  "ja/summarization": "133728acf16e007d",
  "en/agentControl": "4f53cda18c2baa0c",
  "en/beat": "9210c14c3af64b50",
  "en/beatGenerate": "e6853dc7b050435a",
  "en/chatApi": "c2874c45b768cd61",
  "en/chatSystem": "4f53cda18c2baa0c",
  "en/codexJudgment": "b87bc4d42cc9f928",
  "en/codexRelationClassify": "fb0abdae7100227e",
  "en/codexYomi": "61a4f20ca08cf068",
  "en/genericImport": "f0b0e3d2d8bc44d7",
  "en/foreshadow": "92c8659334a7fbd8",
  "en/inferMentionRoles": "cc043724d31bc0ae",
  "en/inlineAi": "177dfe8a1ff669ea",
  "en/plotThread": "fb8103d7e6b28e95",
  "en/postEffect": "4f53cda18c2baa0c",
  "en/summarization": "5b8980a1e9cef104",
};
const CATALOG_SHAPE_PINS: Record<string, string> = {
  ja: "17c43c8765bcd9a6",
  en: "17c43c8765bcd9a6",
};

// 組み立てた出力（送信される指示文）の固定。入力は固定の値を使い、出力の digest を比べる。
// 予約量（chatTurnPreflight）は、この試験の対象外（別の試験で固定する）。
type BeatInput = Parameters<typeof buildBeatSystemPromptJa>[0];
const BEAT_INPUT: BeatInput = {
  instructions: "主人公が森に入る",
  beatType: "free",
  projectTitle: "テスト作品",
  sceneTitle: "森",
  sceneTextSoFar: "朝の光が差していた。",
  povName: null,
};
type InlineCommand = Parameters<typeof buildInlineAiSystemPromptJa>[0];
type InlineContext = Parameters<typeof buildInlineAiSystemPromptJa>[1];
const INLINE_COMMAND: InlineCommand = {
  id: "rewrite",
  label: "書き直し",
  description: "選択した文を書き直す",
  mode: "replace",
  needsSelection: true,
};
const INLINE_CONTEXT: InlineContext = {
  projectTitle: "テスト作品",
  sceneTitle: "森",
  sceneText: "朝の光が差していた。",
  codexSummaries: "- 太郎: 主人公",
  selectedText: "太郎は歩いた。",
};
const MENTION_INPUT: Parameters<typeof buildMentionRolesPromptJa>[0] = {
  beatInstructions: "太郎が森に入る",
  generatedProse: "太郎は森に入った。",
  mentions: [{ codexId: "c-taro", name: "太郎", currentRole: "mentioned" }],
};
const SUMMARY_MESSAGES = [
  { id: "m1", sessionId: "s1", role: "user", content: "森へ行こう" },
  {
    id: "m2",
    sessionId: "s1",
    role: "assistant",
    content: "はい、行きましょう",
  },
] as ChatMessage[];
const SUMMARY_OPTS = { previousSummary: "前回の要約", generation: 2 };
it("日本語の遅延目録は全ビルダーで直接組み立てた指示文と一致する", () => {
  const ja = getPromptCatalog("ja");
  function compare<T extends unknown[]>(
    actual: (...args: T) => unknown,
    direct: (...args: T) => unknown,
    ...args: T
  ) {
    expect(actual(...args)).toEqual(direct(...args));
  }
  compare(
    ja.summarization.buildPrompt,
    jaSummarization.buildSummarizationPromptJa,
    SUMMARY_MESSAGES,
    SUMMARY_OPTS,
  );
  compare(
    ja.beatGenerate.buildGenerateBeatsMessages,
    jaBeatGenerate.buildGenerateBeatsMessagesJa,
    "作品",
    "森",
    "概要",
  );
  compare(
    ja.beatGenerate.buildGenerateSynopsisMessages,
    jaBeatGenerate.buildGenerateSynopsisMessagesJa,
    "作品",
    "森",
    "ビート",
  );
  compare(
    ja.foreshadow.buildProposePastSetupsPrompt,
    jaForeshadow.buildProposePastSetupsPromptJa,
    {
      intent: "再会",
      payoffSceneId: "s",
      payoffExcerpt: "森",
      sceneSummary: "朝",
      codexSummary: "太郎",
    },
  );
  compare(
    ja.foreshadow.buildEvaluateSetupStrengthPrompt,
    jaForeshadow.buildEvaluateSetupStrengthPromptJa,
    {
      foreshadowIntent: "再会",
      setupExcerpt: "約束",
    },
  );
  const chapter = { existingList: "約束", codexList: "太郎", sceneTexts: "森" };
  compare(
    ja.foreshadow.buildAuditChapterPrompt,
    jaForeshadow.buildAuditChapterPromptJa,
    chapter,
  );
  compare(
    ja.plotThread.buildProposePlotThreadsPrompt,
    jaPlotThread.buildProposePlotThreadsPromptJa,
    chapter,
  );
  const review = {
    scenes: [],
    codexEntries: [],
    customInstruction: "再会",
    responseVersion: "v1",
    maxCandidates: 2,
  };
  compare(
    ja.foreshadow.buildForeshadowReviewExtractionPrompt,
    jaForeshadow.buildForeshadowReviewExtractionPromptJa,
    {
      ...review,
      existingForeshadows: [],
    },
  );
  compare(
    ja.plotThread.buildPlotReviewExtractionPrompt,
    jaPlotThread.buildPlotReviewExtractionPromptJa,
    {
      ...review,
      existingThreadNames: [],
    },
  );
  compare(
    ja.chatApi.buildSynopsisFromContentPrompt,
    jaChatApi.buildSynopsisFromContentPromptJa,
    "森",
    "朝",
  );
  compare(
    ja.chatApi.buildSessionTitlePrompt,
    jaChatApi.buildSessionTitlePromptJa,
    "質問",
    "返答",
  );
  compare(
    ja.codexJudgment.buildCandidateJudgmentPrompt,
    jaCodexJudgment.buildCandidateJudgmentPromptJa,
    {
      candidates: [{ surface: "太郎", lemma: "太郎", count: 1, context: "朝" }],
      existingEntries: [],
    },
  );
  compare(
    ja.codexRelationClassify.buildRelationClassifyPrompt,
    jaCodexRelationClassify.buildRelationClassifyPromptJa,
    { relationNames: ["親子"], existingCategories: ["家族"] },
  );
  compare(
    ja.codexYomi.buildYomiEstimationPrompt,
    jaCodexYomi.buildYomiEstimationPromptJa,
    {
      entries: [{ id: "c", category: "人物", surfaces: ["太郎"] }],
    },
  );
});

const SCENE = {
  id: "scene-current",
  title: "現在のシーン",
  content: "太郎は窓の外を見つめていた。",
};
const NOW = "2026-01-01T00:00:00.000Z";
function treeNode(
  id: string,
  nodeType: TreeNodeData["nodeType"],
  parentId: string | null,
  sortOrder: string,
  synopsis: string | null,
): TreeNodeData {
  return {
    id,
    projectId: "project-1",
    parentId,
    nodeType,
    sortOrder,
    title: id,
    synopsis,
    intent: null,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
}
const STORY_TREE: TreeNodeData[] = [
  treeNode("ch1", "folder", null, "a0", null),
  treeNode("ch2", "folder", null, "a1", null),
  treeNode("c1s1", "scene", "ch1", "a0", "chapter-1-scene-1-synopsis"),
  treeNode("c1s2", "scene", "ch1", "a1", "chapter-1-scene-2-synopsis"),
  treeNode("c2s1", "scene", "ch2", "a0", "chapter-2-scene-1-synopsis"),
];

const COMPOSED_PINS: Record<string, string> = {
  "ja/beat.system": "b4f95f161bcae7dd",
  "ja/beat.user": "9252c50c9cab89f9",
  "en/beat.system": "f407396967303161",
  "en/beat.user": "059367173ce38bac",
  "ja/inlineAi.system": "a021ec143aa57cd5",
  "ja/inlineAi.user": "96acc1ca62eaa7f2",
  "en/inlineAi.system": "46b0cea71f7c3bbc",
  "en/inlineAi.user": "93416e23cecc3159",
  "ja/summarization": "f5fc484992df75a7",
  "en/summarization": "abbbfdf3e21394ae",
  "ja/summarization.first": "8e52f3c33ea5e380",
  "en/summarization.first": "f0fcd00cd516ac61",
  "ja/mentionRoles": "9948102f0101ff2f",
  "en/mentionRoles": "c2ad5e3206e352e3",
  "ja/systemPrompt": "4ffbd263b0501540",
  "ja/storySoFar": "a0d2fbcc444ec3e5",
  "en/storySoFar": "da4fc737c9ff5d07",
};

function composedOutputs(): Record<string, string> {
  return {
    "ja/beat.system": buildBeatSystemPromptJa(BEAT_INPUT),
    "ja/beat.user": buildBeatUserPromptJa(BEAT_INPUT),
    "en/beat.system": buildBeatSystemPromptEn(BEAT_INPUT),
    "en/beat.user": buildBeatUserPromptEn(BEAT_INPUT),
    "ja/inlineAi.system": buildInlineAiSystemPromptJa(
      INLINE_COMMAND,
      INLINE_CONTEXT,
    ),
    "ja/inlineAi.user": buildInlineAiUserPromptJa(
      INLINE_COMMAND,
      INLINE_CONTEXT,
    ),
    "en/inlineAi.system": buildInlineAiSystemPromptEn(
      INLINE_COMMAND,
      INLINE_CONTEXT,
    ),
    "en/inlineAi.user": buildInlineAiUserPromptEn(
      INLINE_COMMAND,
      INLINE_CONTEXT,
    ),
    "ja/summarization": buildSummarizationPromptJa(
      SUMMARY_MESSAGES,
      SUMMARY_OPTS,
    ),
    "en/summarization": buildSummarizationPromptEn(
      SUMMARY_MESSAGES,
      SUMMARY_OPTS,
    ),
    "ja/summarization.first": buildSummarizationPromptJa(SUMMARY_MESSAGES),
    "en/summarization.first": buildSummarizationPromptEn(SUMMARY_MESSAGES),
    "ja/mentionRoles": buildMentionRolesPromptJa(MENTION_INPUT),
    "en/mentionRoles": buildMentionRolesPromptEn(MENTION_INPUT),
    "ja/systemPrompt": buildSystemPrompt({ scene: SCENE }).prompt,
    "ja/storySoFar": buildStorySoFar("c1s2", STORY_TREE, 10_000, "ja"),
    "en/storySoFar": buildStorySoFar("c1s2", STORY_TREE, 10_000, "en"),
  };
}

describe("指示文の本文と公開名の固定", () => {
  it("各 module の本文（文字列・オブジェクトの export）が変わらない", () => {
    const actual = textPins();
    expect(actual).toEqual(TEXT_PINS);
  });

  it("各 module の公開名（関数の export の名前）が変わらない", () => {
    const actual = exportNamePins();
    expect(actual).toEqual(EXPORT_NAME_PINS);
  });

  it("ja と en の目録は同じ形で、形の digest が固定値と一致する", () => {
    const ja = catalogShape(getPromptCatalog("ja"));
    const en = catalogShape(getPromptCatalog("en"));
    expect(en).toEqual(ja);
    const shape = digest(ja);
    expect({ ja: shape, en: digest(en) }).toEqual(CATALOG_SHAPE_PINS);
  });

  it("組み立てた指示文（ja/en と送信内容）の出力が変わらない", () => {
    const actual = Object.fromEntries(
      Object.entries(composedOutputs()).map(([key, value]) => [
        key,
        digest(value),
      ]),
    );
    expect(actual).toEqual(COMPOSED_PINS);
  });
});
