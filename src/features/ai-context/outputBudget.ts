import type { AiProvider } from "@/features/chat/types";

const DEFAULT_VISIBLE_OUTPUT_TOKENS = 4_096;
const DEFAULT_REASONING_RESERVATION_TOKENS = 32_000;
const MINIMUM_INPUT_HEADROOM_TOKENS = 1_024;
/** 推論の分まで出力を取っても、入力が十分に残る窓。窓が分からないモデルは 8,000 として扱う。 */
const ROOMY_CONTEXT_WINDOW_TOKENS = 128_000;

interface ThinkingLike {
  thinking?: {
    type?: string;
    budget_tokens?: number;
    /** Accepted for normalized callers outside the current chat ThinkingParams. */
    budgetTokens?: number;
  } | null;
  reasoningEnabled?: boolean;
}

export interface ResolveOutputBudgetPlanInput {
  provider: AiProvider;
  model: string;
  apiVariant?: string | null;
  contextWindow: number;
  modelMaxOutputTokens?: number;
  /** Model capability default for user-visible response tokens. */
  defaultVisibleOutputTokens?: number;
  /** Model capability reservation when hidden reasoning shares the output cap. */
  defaultReasoningReservationTokens?: number;
  /** Responses の道具経路で、明示的な thinking 指定がなくても推論分を予約する。 */
  reserveAgentReasoning?: boolean;
  thinking?: ThinkingLike;
}

export interface OutputBudgetPlan {
  /** Value forwarded to Rust. Null only for CLI, whose wire has no max flag. */
  requestMaxOutputTokens: number | null;
  /** Tokens removed from the context window before input selection. */
  responseReservationTokens: number;
  /** False only when a transport has no enforceable output limit (currently CLI). */
  exactOnWire: boolean;
}

function requirePositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function modelBasename(model: string): string {
  return model.split("/").at(-1) ?? model;
}

/**
 * 推論の token も出力の上限に数えるモデルの名前か。gpt は世代が 5 以上で、`-chat` を除く。
 * Rust の `is_openrouter_reasoning_model` と同じ規則にする（`reasoning-model-names.json`）。
 */
export function isReasoningModelName(model: string): boolean {
  const name = modelBasename(model);
  const gpt = /^gpt-(\d+)(.*)$/.exec(name);
  if (gpt) return Number(gpt[1]) >= 5 && !gpt[2]!.startsWith("-chat");
  return /^(?:o1|o3|o4|deepseek-r1)/.test(name);
}

/** 推論の分まで出力を取れる窓か。Ollama の窓は、実際に使う大きさとは限らないので除く。 */
function hasRoomForReasoning(input: ResolveOutputBudgetPlanInput): boolean {
  return (
    input.provider !== "ollama" &&
    input.contextWindow >= ROOMY_CONTEXT_WINDOW_TOKENS
  );
}

/** 名前だけで、推論の分の出力を取るモデルか。gpt の世代 6 以降は、窓が足りる時だけ取る。 */
function reservesReasoningByName(input: ResolveOutputBudgetPlanInput): boolean {
  return (
    isReasoningModelName(input.model) &&
    (hasRoomForReasoning(input) ||
      !/^gpt-(?!5)/.test(modelBasename(input.model)))
  );
}

function supportsReasoningNone(model: string): boolean {
  const name = modelBasename(model).replaceAll(".", "-");
  if (name.startsWith("gpt-5-pro") || name.startsWith("gpt-5-chat")) {
    return false;
  }
  const match = name.match(/^gpt-5-(\d+)/);
  return match ? Number(match[1]) >= 1 : false;
}

function usesResponsesApi(input: ResolveOutputBudgetPlanInput): boolean {
  return (
    input.apiVariant === "responses" &&
    ["openai", "openai-compatible", "openrouter", "sakana"].includes(
      input.provider,
    )
  );
}

function aiNovelistFallback(model: string): number {
  if (model === "spiko_ultra") return 32_768;
  if (["derrida_03", "spiko", "spiko_solid", "spiko_max"].includes(model)) {
    return 4_096;
  }
  return 400;
}

/**
 * thinking が既定で常に働く Anthropic の世代（Fable／Mythos の全版、Opus／Sonnet／Haiku の
 * 5 以降）。thinking の切替が off でも考えるので、request に thinking が無くても上限を
 * 広げる。Rust の `anthropic_model_thinking_always_on` と同じ規則にする。
 */
export function anthropicThinkingAlwaysOn(model: string): boolean {
  return /^claude-(?:fable-|mythos-|(?:opus|sonnet|haiku)-(?:[5-9]|\d\d))/.test(
    modelBasename(model),
  );
}

function manualThinkingBudget(thinking?: ThinkingLike): number | null {
  if (thinking?.thinking?.type !== "enabled") return null;
  const value =
    thinking.thinking.budget_tokens ?? thinking.thinking.budgetTokens ?? null;
  if (value === null) return null;
  requirePositiveSafeInteger(value, "thinking budget");
  return value;
}

/**
 * Resolve the single output limit used both by context reservation and the
 * provider request body. Rust receives this value and only chooses the field
 * name (`max_tokens`, `max_completion_tokens`, or `max_output_tokens`).
 */
export function resolveOutputBudgetPlan(
  input: ResolveOutputBudgetPlanInput,
): OutputBudgetPlan {
  requirePositiveSafeInteger(input.contextWindow, "contextWindow");
  for (const key of [
    "modelMaxOutputTokens",
    "defaultVisibleOutputTokens",
    "defaultReasoningReservationTokens",
  ] as const) {
    const value = input[key];
    if (value !== undefined) requirePositiveSafeInteger(value, key);
  }

  const visibleOutputTokens =
    input.defaultVisibleOutputTokens ?? DEFAULT_VISIBLE_OUTPUT_TOKENS;
  const reasoningReservationTokens =
    input.defaultReasoningReservationTokens ??
    DEFAULT_REASONING_RESERVATION_TOKENS;

  if (input.provider === "cli") {
    const policyReservation = Math.max(
      visibleOutputTokens,
      Math.round(input.contextWindow * 0.05),
    );
    return {
      requestMaxOutputTokens: null,
      responseReservationTokens: policyReservation,
      exactOnWire: false,
    };
  }

  let requestMaxOutputTokens: number;
  if (input.provider === "ai-novelist") {
    requestMaxOutputTokens =
      input.modelMaxOutputTokens ?? aiNovelistFallback(input.model);
  } else if (input.provider === "anthropic") {
    const thinkingBudget = manualThinkingBudget(input.thinking);
    // thinking の token も max_tokens に数える。adaptive を送るときと、常に考える世代は
    // 4,096 では thinking だけで打ち切られる。
    requestMaxOutputTokens = thinkingBudget
      ? thinkingBudget + visibleOutputTokens
      : input.thinking?.thinking?.type === "adaptive" ||
          anthropicThinkingAlwaysOn(input.model)
        ? reasoningReservationTokens
        : visibleOutputTokens;
  } else if (usesResponsesApi(input)) {
    const reasoningActive =
      (input.reserveAgentReasoning &&
        input.contextWindow >= ROOMY_CONTEXT_WINDOW_TOKENS) ||
      input.thinking?.reasoningEnabled === true ||
      (input.thinking?.reasoningEnabled === false &&
        supportsReasoningNone(input.model)) ||
      reservesReasoningByName(input);
    requestMaxOutputTokens = reasoningActive
      ? reasoningReservationTokens
      : visibleOutputTokens;
  } else {
    // 推論を頼むと、考える分も上限に数えられる。
    const asksReasoning =
      input.thinking?.reasoningEnabled === true && hasRoomForReasoning(input);
    requestMaxOutputTokens =
      asksReasoning || reservesReasoningByName(input)
        ? reasoningReservationTokens
        : visibleOutputTokens;
  }

  requirePositiveSafeInteger(requestMaxOutputTokens, "requestMaxOutputTokens");
  // Never put an impossible max-output value on a small/custom context window.
  // The same clamped value is sent on wire and reserved locally.
  requestMaxOutputTokens = Math.min(
    requestMaxOutputTokens,
    input.modelMaxOutputTokens ?? Number.POSITIVE_INFINITY,
    Math.max(1, input.contextWindow - MINIMUM_INPUT_HEADROOM_TOKENS),
  );
  return {
    requestMaxOutputTokens,
    responseReservationTokens: requestMaxOutputTokens,
    exactOnWire: true,
  };
}
