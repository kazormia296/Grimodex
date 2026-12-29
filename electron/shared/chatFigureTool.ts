import { CHAT_FIGURES_OPEN } from "./chatFigureAvailability.js";
import { CHAT_PAGES_OPEN } from "./chatPageAvailability.js";
import { isChatPageTitle } from "./chatPage.js";
import { SHOW_PAGE } from "./chatPageTool.js";
import {
  CHAT_FIGURE_LIMITS,
  parseStoredChatFigure,
  type ChatFigure,
} from "./chatFigure.js";

export const SHOW_FIGURE = "show_figure";

export function chatToolAllowed(
  name: string,
  provider?: string | null,
  protocol?: string | null,
) {
  if (name !== SHOW_FIGURE && name !== SHOW_PAGE) return true;
  return (
    (name === SHOW_FIGURE ? CHAT_FIGURES_OPEN : CHAT_PAGES_OPEN) &&
    protocol === "native" &&
    (provider === "anthropic" ||
      provider === "openai" ||
      provider === "openrouter")
  );
}

export function canShowFigure(
  provider?: string | null,
  protocol?: string | null,
) {
  return chatToolAllowed(SHOW_FIGURE, provider, protocol);
}

/** セッションの snapshot 自体は変えず、今回の送信先で判定する。 */
export function toolsForChatRoute<T extends { name: string }>(
  tools: T[],
  route: { provider: string; toolProtocol?: string | null } | null,
): T[] {
  return tools.filter(({ name }) =>
    chatToolAllowed(name, route?.provider, route?.toolProtocol),
  );
}

/** 台帳や送信中の tool_use ではなく、会話の tool_calls だけに使う。 */
export function chatToolRecordParams<
  T extends Readonly<Record<string, unknown>>,
>(name: string, input: T) {
  if (name !== SHOW_FIGURE && name !== SHOW_PAGE) return input;
  let title: unknown;
  try {
    if (input !== null && typeof input === "object" && !Array.isArray(input))
      title = Object.getOwnPropertyDescriptor(input, "title")?.value;
  } catch {
    title = "";
  }
  if (name === SHOW_PAGE)
    return { kind: "html", title: isChatPageTitle(title) ? title : "" };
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

type FigureRecord = { name: string; figure?: unknown; resultSummary: string };

export function hasRecordedFigure(records: readonly FigureRecord[]) {
  return records.some(
    (r) => r.name === SHOW_FIGURE && parseStoredChatFigure(r.figure) !== null,
  );
}

/** 返事全体で 1 枚。再開時は表示できる図と失敗した試行を別々に数える。 */
export function createFigureTurn(records: readonly FigureRecord[] = []) {
  let shown = hasRecordedFigure(records);
  let attempts = records.filter(
    (r) => r.name === SHOW_FIGURE && r.resultSummary !== FIGURE_SHOWN,
  ).length;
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
