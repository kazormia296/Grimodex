import { getPromptCatalog } from "@/prompts/index";
import { captureAiOperationAuthority } from "@/features/ai-audit/projectScope";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { generateSynopsisFromContent } from "@/features/chat/chatContentGeneration";
import { sanitizeSceneContent } from "@/features/chat/context/sceneContent";
import { captureSynopsisOwner } from "@/features/chat/synopsisContentOwner";
import {
  auditChapter,
  evaluateSetupStrength,
  proposePastSetups,
} from "@/features/foreshadow/api";
import {
  auditInput,
  proposalInput,
  strengthInput,
} from "@/features/foreshadow/aiPromptInputs";
import { proposePlotThreads } from "@/features/plot-threads/extractThreadsApi";
import {
  inferMentionRoles,
  type RoleInferenceInput,
} from "@/features/editor/beat/inferMentionRoles";
import {
  buildSystemPrompt as buildMapSystemPrompt,
  buildUserPrompt as buildMapUserPrompt,
  generateAiBranchCards,
} from "@/features/map/mapAiApi";
import {
  buildSystemPrompt as buildTreeSystemPrompt,
  buildUserPrompt as buildTreeUserPrompt,
  generateAiTreePlan,
  type GenerateTreePlanInput,
} from "@/features/tree/aiScaffold/generate";
import {
  buildSystemPrompt as buildInlineSystemPrompt,
  buildUserPrompt as buildInlineUserPrompt,
  generateInlineAi,
} from "@/features/editor/inlineAi/inlineAiApi";
import { setInlineAiCodexSources } from "@/features/editor/inlineAi/inlineAiBodySources";
import { getInlineAiCommands } from "@/features/editor/inlineAi/inlineAiCommands";
import type { InlineAiContext } from "@/features/editor/inlineAi/inlineAiTypes";
import type { RequestCase } from "./requestCase.testSupport";

const file = "singleShot.live.test.ts";
const prompts = () => getPromptCatalog("ja");
const synopsisTitle = "再会";
const synopsisBody =
  "朱音は古書店で蓮と再会した。蓮は今度の剣道の大会の話を切り出し、朱音は懐かしさと少しの照れを感じた。";

const audit = {
  chapterId: "chapter-1",
  existingForeshadows: [],
  relatedCodex: [
    {
      id: "char-akane",
      name: "朱音",
      summary: "主人公。古書店でバイトする16歳。",
    },
  ],
  scenes: [
    {
      sceneId: "scene-1",
      title: "",
      orderIndex: 0,
      bodyText:
        "返却された地図帳の見返しに、鉛筆で小さく日付が書かれていた。店主に呼ばれた朱音は、とっさに頁を閉じて棚へ戻した。",
    },
  ],
};
const proposal = {
  intent: "朱音が拾った鍵が、終盤で母の遺した文箱を開ける鍵だと判明する",
  payoffSceneId: "scene-10",
  payoffExcerpt: "鍵は文箱の錠にぴたりと合った。母の字で名が刻まれていた。",
  pastScenes: [
    {
      sceneId: "scene-1",
      title: "",
      orderIndex: 1,
      excerpt: "古書店で鍵を拾う",
    },
    {
      sceneId: "scene-2",
      title: "",
      orderIndex: 2,
      excerpt: "帰り道で蓮と話す",
    },
  ],
  relatedCodex: [{ id: "char-akane", name: "朱音", summary: "主人公" }],
};
const strength = {
  setupId: "setup-1",
  sceneId: "scene-1",
  foreshadowIntent: "鍵が終盤の文箱に対応することの伏線",
  content: JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "落とし物の鍵を朱音は帳場へ届けそびれ、返却期限の札ごと筆箱に入れて帰った。",
            marks: [{ type: "foreshadowSetup", attrs: { setupId: "setup-1" } }],
          },
        ],
      },
    ],
  }),
};
const plotScenes = [
  {
    sceneId: "scene-1",
    title: "出会い",
    orderIndex: 0,
    bodyText: "朱音は古書店で蓮と再会し、剣道の大会の話を聞いた。",
  },
  {
    sceneId: "scene-2",
    title: "決意",
    orderIndex: 1,
    bodyText: "蓮は大会に向けて朱音に応援を頼み、朱音は支えると約束した。",
  },
];
const beat: RoleInferenceInput = {
  beatInstructions: "朱音が蓮に鍵のことを打ち明ける",
  generatedProse:
    "朱音は意を決して蓮に鍵を見せた。蓮はそれを手に取り、じっと見つめた。",
  mentions: [
    { codexId: "char-akane", name: "朱音", currentRole: "mentioned" },
    { codexId: "char-ren", name: "蓮", currentRole: "mentioned" },
  ],
};
const tree: GenerateTreePlanInput = {
  kind: "scaffold",
  instruction:
    "第1章として、朱音が鍵を見つけてから蓮に相談するまでを3シーンで構成して",
  withSynopsis: false,
  outline: [],
  rootRef: null,
  project: { title: "鍵の物語", language: "ja" },
};

export const inlineCodex = {
  id: "char-akane",
  summary: "古書に触れると書き手の記憶を読む力を持つ少女。",
  contextMode: "mentioned",
};
export const selected = "彼は走った。";

function inline(
  id: "continue" | "rewrite",
  context: InlineAiContext,
): RequestCase {
  const command = () => getInlineAiCommands().find((c) => c.id === id)!;
  return {
    file,
    surface: `inline_ai_stream:${id}`,
    product: () =>
      generateInlineAi(
        command(),
        setInlineAiCodexSources(
          { ...context },
          {
            summaries: new Map(
              context.codexSummaries
                ? [[inlineCodex.id, inlineCodex.summary]]
                : [],
            ),
            released: new Set(),
            projectId: getCurrentProjectId(),
          },
        ),
        () => {},
      ),
    live: async () => [
      buildInlineUserPrompt(command(), context, "ja"),
      { system: buildInlineSystemPrompt(command(), context, "ja") },
    ],
  };
}

// mode collapse が出やすい手垢のついたテーマで VS の効果を測る。
export const vsThemes = [
  "無人駅をめぐる物語",
  "幼馴染と再会する物語",
  "勇者が魔王を討つ物語",
  "学園で起きる青春の物語",
];

// 製品の依頼ではないため singleShotRequests には含めない。
export const streamingProbe = [
  "朱音と蓮が古書店で交わす短い会話を一往復だけ書いてください。",
  { system: "あなたは小説執筆を助けるアシスタントです。" },
] as const;

export function vsJudge(theme: string, set1: string[], set2: string[]) {
  const system =
    "あなたは創作の評価者です。2 つのアイデア集合を比べ、設定・物語構造・発想の多様さ(互いに似通っていないか)を判定してください。語彙や言い回しの差ではなく、前提・構造の多様性だけを見ること。";
  const user = `テーマ: ${theme}\n\n# 集合1\n${set1.join("\n")}\n\n# 集合2\n${set2.join("\n")}\n\nより多様なのはどちらですか。1 行目に "1" "2" "TIE" のいずれかだけ、2 行目に理由を 1 文。`;
  return [user, { system }] as const;
}

export function mapRequest(theme: string, on?: boolean): RequestCase {
  const project = {
    title: on === undefined ? "鍵の物語" : "アイデア出し",
    language: "ja",
  };
  const count = on === undefined ? 3 : 5;
  const vs = on ? { threshold: 0.05, cot: true, emitProbability: true } : null;
  return {
    file,
    surface:
      on === undefined ? "map_branch" : `map_branch:vs-${on ? "on" : "off"}`,
    product: () => generateAiBranchCards(theme, count, [], project, [], vs),
    live: async () => [
      buildMapUserPrompt(theme, count, [], "ja", on),
      { system: buildMapSystemPrompt(project, [], vs) },
    ],
  };
}

export const shots = {
  synopsis: {
    file,
    surface: "synopsis",
    product: () =>
      generateSynopsisFromContent(
        synopsisTitle,
        synopsisBody,
        captureSynopsisOwner(getCurrentProjectId()),
      ),
    live: async () => [
      prompts().chatApi.buildSynopsisFromContentPrompt(
        synopsisTitle,
        sanitizeSceneContent(synopsisBody),
      ),
    ],
  },
  audit: {
    file,
    surface: "foreshadow_audit_chapter",
    product: () =>
      auditChapter(
        audit,
        captureAiOperationAuthority(
          getCurrentProjectId(),
          "foreshadow_audit_chapter",
        ),
      ),
    live: async () => [
      prompts().foreshadow.buildAuditChapterPrompt(
        await auditInput(audit, audit.scenes),
      ),
    ],
  },
  plot: {
    file,
    surface: "plot_thread_propose",
    product: () =>
      proposePlotThreads(
        { scenes: plotScenes, existingThreads: [] },
        captureAiOperationAuthority(
          getCurrentProjectId(),
          "plot_thread_propose",
        ),
      ),
    live: async () => [
      prompts().plotThread.buildProposePlotThreadsPrompt({
        existingList: "(なし)",
        sceneTexts: plotScenes
          .map(
            ({ sceneId, title, orderIndex, bodyText }) =>
              `--- sceneId=${sceneId}, title=${title}, order=${orderIndex} ---\n${bodyText}`,
          )
          .join("\n\n"),
      }),
    ],
  },
  proposal: {
    file,
    surface: "foreshadow_propose_past_setups",
    product: () =>
      proposePastSetups(
        proposal,
        captureAiOperationAuthority(
          getCurrentProjectId(),
          "foreshadow_propose_past_setups",
        ),
      ),
    live: async () => [
      prompts().foreshadow.buildProposePastSetupsPrompt(
        await proposalInput(proposal),
      ),
    ],
  },
  strength: {
    file,
    surface: "foreshadow_evaluate_setup_strength",
    product: () =>
      evaluateSetupStrength(
        strength,
        captureAiOperationAuthority(
          getCurrentProjectId(),
          "foreshadow_evaluate_setup_strength",
        ),
      ),
    live: async () => [
      prompts().foreshadow.buildEvaluateSetupStrengthPrompt(
        await strengthInput(strength, "ja"),
      ),
    ],
  },
  beat: {
    file,
    surface: "beat_role",
    product: () => inferMentionRoles(beat),
    live: async () => [prompts().inferMentionRoles.buildPrompt(beat)],
  },
  map: mapRequest("朱音が鍵の謎を追っていく展開のアイデア"),
  tree: {
    file,
    surface: "tree_scaffold",
    product: () =>
      generateAiTreePlan({
        ...tree,
        auditAuthority: captureAiOperationAuthority(
          getCurrentProjectId(),
          "tree_scaffold",
        ),
      }),
    live: async () => [
      buildTreeUserPrompt(tree),
      { system: buildTreeSystemPrompt(tree) },
    ],
    reply: '{"ops":[]}',
  },
  continue: inline("continue", {
    projectTitle: "鋼の戴冠",
    sceneTitle: "古書店の密談",
    sceneText:
      "朱音は埃をかぶった棚から革表紙の本を抜き取った。頁を開くと、見覚えのある筆跡が並んでいた。",
    codexSummaries: `- 朱音: ${inlineCodex.summary}`,
    cursorContext: "頁を開くと、見覚えのある筆跡が並んでいた。【カーソル】",
    customInstruction: "",
  }),
  rewrite: inline("rewrite", {
    projectTitle: "鋼の戴冠",
    sceneTitle: "追跡",
    sceneText: `路地裏に銃声が響いた。${selected}息が上がり、視界が滲む。`,
    codexSummaries: "",
    selectedText: selected,
    customInstruction: "",
  }),
} satisfies Record<string, RequestCase>;

export const singleShotRequests: RequestCase[] = [
  ...Object.values(shots),
  ...vsThemes.flatMap((theme) => [
    mapRequest(theme, false),
    mapRequest(theme, true),
  ]),
];
