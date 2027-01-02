export interface AiEvalRoute {
  sourceRef: string;
  via?: string;
  pathIds: readonly string[];
  noPathReason?: string;
  route:
    | "mastra"
    | "product-direct"
    | "legacy-agent-loop"
    | "direct-http"
    | "rust-direct-http"
    | "browser-mock";
  followsProduct:
    | "must-switch"
    | "switch-with-baseline"
    | "stays-direct"
    | "retired";
  proof?: string;
  proofRef?: string;
  note: string;
}

const chronicleStages = [
  "narrative_observation_extract",
  "narrative_event_synthesize",
];
const anthropic =
  "scripts/quality/chronicle-prompt-cache-diag/anthropicPayload.ts";
const postEffects = [
  "post_effect_intent_drift",
  "post_effect_review",
  "post_effect_consistency",
  "post_effect_timeline_consistency",
  "post_effect_pseudo_comment",
  "post_effect_impact_review",
];

// pathIds は測る面を表す。製品の送信経路も通るかどうかは route で区別する。
export const AI_EVAL_ROUTES: readonly AiEvalRoute[] = [
  {
    sourceRef: "src/features/chat/agent/agentToolCall.live.test.ts",
    pathIds: [
      "chat_agent_main",
      "agent_research_subagent",
      "agent_call_limit",
      "context_creator",
    ],
    route: "legacy-agent-loop",
    followsProduct: "must-switch",
    note: "道具の実行、子への委譲、呼び出し上限を renderer のループで検証する。",
  },
  {
    sourceRef: "src/features/ai-verification/singleShot.live.test.ts",
    pathIds: [
      "synopsis",
      "session_title",
      "summarization",
      "foreshadow_audit_chapter",
      "plot_thread_propose",
      "foreshadow_propose_past_setups",
      "foreshadow_evaluate_setup_strength",
      "beat_role",
      "map_branch",
      "tree_scaffold",
      "chat_stream_non_agent",
      "inline_ai_stream",
    ],
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "単発の生成品質を測る。会話とインラインも単発で送り、配信自体は測らない。",
  },
  {
    sourceRef: "src/features/codex/candidateJudgment.live.test.ts",
    pathIds: ["codex_judgment"],
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "Codex 候補の判定と応答の解析を検証する。",
  },
  {
    sourceRef: "src/features/codex/codexYomi.live.test.ts",
    pathIds: ["codex_yomi"],
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "Codex の名前の読みの推定を検証する。",
  },
  {
    sourceRef: "src/features/impact-review/impactReview.live.test.ts",
    pathIds: ["post_effect_impact_review"],
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "Codex の差分による本文への影響を校閲用のプロンプトで検証する。",
  },
  {
    sourceRef:
      "src/features/narrative-extraction/eval/chronicleLegacy.live.test.ts",
    pathIds: ["chronicle_extract"],
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "旧一括抽出の年表を比較基準として測る。",
  },
  {
    sourceRef:
      "src/features/narrative-extraction/eval/chronicleObservation.live.test.ts",
    pathIds: ["narrative_observation_extract"],
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "年表の観測抽出と根拠の一致を測る。",
  },
  {
    sourceRef:
      "src/features/narrative-extraction/eval/chronicleProduction.live.test.ts",
    pathIds: chronicleStages,
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "製品の観測抽出からイベント合成、提案作成までの品質を測る。",
  },
  {
    sourceRef: "src/features/chronicle/chronicleInjectionEval.live.test.ts",
    pathIds: [],
    noPathReason: "年表の注入を比較する合成評価に固有の登録はない。",
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "年表の注入が生成結果の人物の状態に及ぼす効果を採点する。",
  },
  {
    sourceRef: "src/features/chronicle/chronicleSecrecyEval.live.test.ts",
    pathIds: [],
    noPathReason: "秘匿情報の開示時点を比較する合成評価に固有の登録はない。",
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "シーンの読む順による秘密の漏れを採点する。",
  },
  {
    sourceRef: "src/features/codex/relationInjectionEval.live.test.ts",
    pathIds: ["relation_injection"],
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "人物関係の注入が生成結果に及ぼす効果を採点する。",
  },
  {
    sourceRef:
      "scripts/quality/b1-approved-codex-rank-eval/run-eval.live.test.ts",
    via: anthropic,
    pathIds: [],
    noPathReason: "承認済み Codex の順位比較は製品の生成面ではない。",
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "承認済み Codex の順位付けの有無で回答を比較する。",
  },
  {
    sourceRef:
      "scripts/quality/chronicle-prompt-cache-diag/run-diag.live.test.ts",
    via: anthropic,
    pathIds: chronicleStages,
    route: "direct-http",
    followsProduct: "stays-direct",
    note: "年表抽出でキャッシュ用の分割の有無による品質差を測る。",
  },
  {
    sourceRef: "src/features/ai-policy/webAiConsent.live.test.tsx",
    pathIds: [],
    noPathReason:
      "browser_byok_web は AI_PATHS ではなく AI_RUNTIME_ROUTES の経路。",
    route: "browser-mock",
    followsProduct: "retired",
    note: "旧 Web Editor の同意と再同意をループバックで検証する。",
  },
  {
    sourceRef: "src-tauri/src/commands/post_effect.rs",
    pathIds: postEffects,
    route: "rust-direct-http",
    followsProduct: "must-switch",
    note: "校閲の代表的な依頼を call_post_effect_api に送り、JSON の解析まで検証する。",
  },
  {
    sourceRef: "src-tauri/crates/grimodex-ai/src/ai_responses.rs",
    pathIds: postEffects,
    route: "rust-direct-http",
    followsProduct: "must-switch",
    note: "Responses の校閲用送信を検証する。同じファイルの単発・道具・検索は提供元の通信仕様を測る。",
  },
  {
    sourceRef: "src-tauri/crates/grimodex-ai/src/lib.rs",
    pathIds: ["ab_chat"],
    route: "rust-direct-http",
    followsProduct: "stays-direct",
    note: "A/B 会話の提供元別の応答と OpenRouter Fusion の通信を send_chat で検証する。",
  },
  {
    sourceRef: "scripts/quality/identity-review-load/run-measure-b.mjs",
    via: "scripts/quality/identity-review-load/launcher-common.mjs",
    pathIds: ["codex_judgment"],
    route: "mastra",
    followsProduct: "must-switch",
    proofRef: "scripts/quality/identity-review-load/run-measure-b.test.mjs",
    proof:
      "Codex 候補判定の送信ごとに Mastra の実往復を照合し、途中の直送も拒む",
    note: "製品の Codex 候補判定を起動し、送信ごとに Mastra の往復を照合する。",
  },
  {
    sourceRef: "scripts/quality/nir1-graph-eval/frozen-setup-driver.mjs",
    via: "scripts/quality/nir1-graph-eval/launcher.mjs",
    pathIds: chronicleStages,
    route: "product-direct",
    followsProduct: "switch-with-baseline",
    note: "関連場面の固定評価の準備で製品の年表抽出を起動し、偽の AI で応答する。",
  },
];
