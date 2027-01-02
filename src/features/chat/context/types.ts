import { unreadableSummaryMark } from "@/../electron/shared/summaryReadSafety";
import type {
  ContextDecision,
  ContextItem,
  ContextPlan,
} from "@/features/ai-context/types";
import type {
  BuildSystemPromptInput,
  CodexContext,
  NoteContext,
  PinnedSnippetContext,
  PinnedStickyContext,
} from "../contextBuilder";

/** 参照ピルでは平文、AI の概要行では指定言語の印を使う。 */
export function codexContextSummary(
  entry: CodexContext,
  promptLang?: string,
): string {
  if (entry.relationVia) return "";
  if (promptLang !== undefined && entry.summaryUnreadable)
    return unreadableSummaryMark(promptLang);
  return entry.summary.trim() || entry.contentFallback || "";
}

/** L3 は先頭を削って末尾を残す。参照タブの印だけが途中から残ったら、その断片を除く。 */
export function trimActiveTabMark(
  text: string,
  tab: BuildSystemPromptInput["activeTabContent"],
): string {
  if (!tab?.summaryUnreadable || text.endsWith(tab.content)) return text;
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

/** 窓に収めるために、場面の前を切った事の記録。送る文には入れない。 */
export function trimmedSceneDecision(
  scene: { id: string; title: string },
  before: string,
  after: string,
  countTokens: (text: string) => number,
): ContextDecision {
  return {
    key: `scene:${scene.title.trim() || scene.id}`,
    status: "trimmed",
    reason: "budget-priority",
    tokensBefore: countTokens(before),
    tokensAfter: countTokens(after),
  };
}

export type ChatContextPayload =
  | {
      kind: "codex";
      entry: CodexContext;
      includePinnedExtras: boolean;
    }
  | { kind: "note"; note: NoteContext }
  | { kind: "snippet"; snippet: PinnedSnippetContext }
  | { kind: "sticky"; sticky: PinnedStickyContext }
  | { kind: "map"; markdown: string };

export type ChatContextItemKind = ChatContextPayload["kind"];

export type ChatContextItem = ContextItem<
  ChatContextPayload,
  ChatContextItemKind
>;

export type ChatContextPlan = ContextPlan<
  ChatContextPayload,
  ChatContextItemKind
>;

/**
 * Only selected, full-body Spotlight items may short-circuit Agent fetches.
 * Source candidates are insufficient because the budget selector can remove
 * an atomic pin, and focus currently lives outside the typed L4 plan.
 */
export function fullyInjectedCodexIdsFromPlan(plan: ChatContextPlan): string[] {
  return plan.items.flatMap((item) => {
    if (item.payload.kind !== "codex") return [];
    const { entry, includePinnedExtras } = item.payload;
    return includePinnedExtras && Boolean(entry.fullContent?.trim())
      ? [entry.id]
      : [];
  });
}
