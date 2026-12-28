import { CHAT_FIGURES_OPEN } from "./chatFigureAvailability.js";
import { CHAT_FIGURE_LIMITS, type ChatFigure } from "./chatFigure.js";

export const SHOW_FIGURE = "show_figure";

export function canShowFigure(
  provider?: string | null,
  protocol?: string | null,
) {
  return (
    CHAT_FIGURES_OPEN &&
    protocol === "native" &&
    (provider === "anthropic" ||
      provider === "openai" ||
      provider === "openrouter")
  );
}

/** セッションの snapshot 自体は変えず、今回の送信先で判定する。 */
export function toolsForChatRoute<T extends { name: string }>(
  tools: T[],
  route: { provider: string; toolProtocol?: string | null } | null,
): T[] {
  return canShowFigure(route?.provider, route?.toolProtocol)
    ? tools
    : tools.filter(({ name }) => name !== SHOW_FIGURE);
}

/** 台帳や送信中の tool_use ではなく、会話の tool_calls だけに使う。 */
export function chatToolRecordParams<
  T extends Readonly<Record<string, unknown>>,
>(name: string, input: T) {
  if (name !== SHOW_FIGURE) return input;
  const title = Object.getOwnPropertyDescriptor(input, "title")?.value;
  const max = CHAT_FIGURE_LIMITS.titleChars;
  return {
    kind: "relation",
    title:
      typeof title === "string" &&
      title.length <= max * 2 &&
      [...title].length <= max
        ? title
        : "",
  };
}

export const FIGURE_SHOWN = "Relation diagram shown.";

type FigureOutcome = {
  readonly figure?: ChatFigure;
  readonly content: unknown;
  readonly error?: string;
  readonly summary: string;
  readonly tokensUsed: number;
};

/** 返事全体で 1 枚。再開時は台帳の結果だけからも成功を判別する。 */
export function createFigureTurn(
  records: readonly {
    name: string;
    figure?: ChatFigure;
    resultSummary: string;
  }[] = [],
) {
  const prior = records.filter(({ name }) => name === SHOW_FIGURE);
  let attempts = prior.length;
  let shown = prior.some((r) => r.figure || r.resultSummary === FIGURE_SHOWN);
  let pending = false;
  return async (toolCallId: string, execute: () => Promise<FigureOutcome>) => {
    const call = { name: SHOW_FIGURE, toolCallId } as const;
    const failure = (error: string) => ({
      ...call,
      content: null,
      error,
      summary: error,
      tokensUsed: 0,
    });
    if (shown || pending)
      return failure("Only one diagram per reply. Do not repeat it.");
    if (attempts >= 2) return failure("No diagram shown; answer in text.");
    attempts++;
    pending = true;
    try {
      const result = await execute();
      if (!result.figure || result.error !== undefined) {
        const reason = result.error || "Invalid diagram.";
        return failure(
          `${reason} ${attempts === 1 ? "Correct the diagram and retry once." : "No diagram shown; answer in text."}`,
        );
      }
      shown = true;
      return { ...result, ...call, summary: FIGURE_SHOWN };
    } finally {
      pending = false;
    }
  };
}
