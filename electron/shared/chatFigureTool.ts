import { CHAT_FIGURES_OPEN } from "./chatFigureAvailability.js";
import { CHAT_PAGES_OPEN } from "./chatPageAvailability.js";
import { SHOW_PAGE } from "./chatPageTool.js";

export const SHOW_FIGURE = "show_figure";
export const FIGURE_SHOWN = "Relation diagram shown.";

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
