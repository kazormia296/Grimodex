// 返事の記録・再開用。起動時に使う利用可否の判定からは読み込まない。
import {
  CHAT_FIGURE_LIMITS,
  parseStoredChatFigure,
  type ChatFigure,
} from "./chatFigure.js";
import { FIGURE_SHOWN, SHOW_FIGURE } from "./chatFigureTool.js";
import {
  isChatPageTitle,
  PAGE_ERRORS,
  parseStoredChatPage,
  type ChatPage,
} from "./chatPage.js";
import { PAGE_SHOWN, SHOW_PAGE } from "./chatPageTool.js";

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

type PageRecord = { name: string; page?: unknown; resultSummary: string };
type PageOutcome = {
  readonly page?: ChatPage;
  readonly content: unknown;
  readonly tokensUsed: number;
  readonly error?: string;
};

export function hasRecordedPage(records: readonly PageRecord[]) {
  return records.some(
    (r) =>
      r.name === SHOW_PAGE &&
      r.resultSummary === PAGE_SHOWN &&
      parseStoredChatPage(r.page) !== null,
  );
}

const stop = "No page shown; answer in text.";
const retry = "Correct the page and retry once.";
const alreadyShown = "Only one page per reply. Do not repeat it.";

/** 保存された自由文は返さず、検査時に作る理由だけを復元する。 */
export function restoredPageError(
  summary: string,
  shown: boolean,
  attempts: number,
) {
  for (const reason of Object.values(PAGE_ERRORS)) {
    if (summary === `${reason} ${retry}` || summary === `${reason} ${stop}`)
      return summary;
  }
  if (shown) return alreadyShown;
  return attempts < 2 ? "No page shown. Retry once." : stop;
}

export function createPageTurn(records: readonly PageRecord[] = []) {
  let shown = hasRecordedPage(records);
  let attempts = records.filter((r) => r.name === SHOW_PAGE).length;
  let pending = false;
  return async (toolCallId: string, execute: () => Promise<PageOutcome>) => {
    const call = { name: SHOW_PAGE, toolCallId } as const;
    const fail = (error: string) => ({
      ...call,
      error,
      content: null,
      summary: error,
      tokensUsed: 0,
    });
    if (shown || pending) return fail(alreadyShown);
    if (attempts >= 2) return fail(stop);
    attempts++;
    pending = true;
    try {
      const result = await execute();
      if (result.page && result.error === undefined) {
        shown = true;
        return {
          ...call,
          page: result.page,
          content: result.content,
          summary: PAGE_SHOWN,
          tokensUsed: result.tokensUsed,
        };
      }
      const reason =
        Object.values(PAGE_ERRORS).find(
          (message) => message === result.error,
        ) ?? PAGE_ERRORS.input;
      return fail(`${reason} ${attempts === 1 ? retry : stop}`);
    } finally {
      pending = false;
    }
  };
}
