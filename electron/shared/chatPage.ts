import { CHAT_PAGE_REF } from "./chatPageBridge.js";

export const CHAT_PAGE_LIMITS = {
  titleChars: 60,
  summaryChars: 200,
  htmlChars: 60_000,
  refs: 40,
  idChars: 100,
} as const;

export interface ChatPageRef {
  readonly kind: "codex" | "scene";
  readonly id: string;
}

export interface ChatPage {
  readonly version: 1;
  readonly kind: "html";
  readonly title: string;
  readonly summary: string;
  /** 表示は隔離された殻だけで行う。検査後も信頼しない。 */
  readonly html: string;
  readonly refs: readonly ChatPageRef[];
}

export const PAGE_SUMMARY_FIX = "Replaced summary line breaks with spaces.";
export const PAGE_ERRORS = {
  input: "Invalid page arguments or size.",
  title: "Invalid page title.",
  summary: "Invalid page summary (up to 200 characters).",
  html: "Invalid page HTML (up to 60,000 characters).",
  refs: "Invalid page references.",
  unavailable: "Page reference unavailable.",
} as const;

type ParseResult =
  | { ok: true; page: ChatPage; fixes: string[] }
  | { ok: false; reason: string };

function record(value: unknown, count: number): value is object {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Reflect.ownKeys(value).length === count
  );
}

function field(record: object, key: string | number): unknown {
  const d = Object.getOwnPropertyDescriptor(record, key);
  return d?.enumerable ? d.value : undefined;
}

function text(value: unknown, max: number, multiline = false): value is string {
  return (
    typeof value === "string" &&
    value.length <= max * 2 &&
    [...value].length <= max &&
    /[^\s\p{Default_Ignorable_Code_Point}]/u.test(value) &&
    !/[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\u{E0000}-\u{E007F}]/u.test(
      multiline ? value.replace(/[\r\n\t]/gu, "") : value,
    )
  );
}

export function isChatPageTitle(value: unknown): value is string {
  return text(value, CHAT_PAGE_LIMITS.titleChars);
}

function parsePage(value: unknown, stored: boolean): ParseResult {
  const limits = CHAT_PAGE_LIMITS;
  const fail = (reason: string) => ({ ok: false, reason }) as const;
  try {
    if (
      !record(value, stored ? 6 : 4) ||
      (stored &&
        (field(value, "kind") !== "html" || field(value, "version") !== 1))
    )
      return fail(PAGE_ERRORS.input);
    const title = field(value, "title");
    if (!isChatPageTitle(title)) return fail(PAGE_ERRORS.title);
    const raw = field(value, "summary");
    if (!text(raw, limits.summaryChars, !stored))
      return fail(PAGE_ERRORS.summary);
    const summary = raw.replace(/\r\n|[\r\n\t]/gu, " ");
    const html = field(value, "html");
    if (!text(html, limits.htmlChars, true)) return fail(PAGE_ERRORS.html);
    const list = field(value, "refs");
    if (!Array.isArray(list)) return fail(PAGE_ERRORS.refs);
    const length = list.length;
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > limits.refs ||
      Reflect.ownKeys(list).length !== length + 1
    )
      return fail(PAGE_ERRORS.refs);
    const refs: ChatPageRef[] = [];
    for (let i = 0; i < length; i++) {
      const item = field(list, i);
      if (!record(item, 2)) return fail(PAGE_ERRORS.refs);
      const kind = field(item, "kind");
      const id = field(item, "id");
      if ((kind !== "codex" && kind !== "scene") || !text(id, limits.idChars))
        return fail(PAGE_ERRORS.refs);
      refs.push({ kind, id });
    }
    return {
      ok: true,
      page: { version: 1, kind: "html", title, summary, html, refs },
      fixes: summary === raw ? [] : [PAGE_SUMMARY_FIX],
    };
  } catch {
    return fail(PAGE_ERRORS.input);
  }
}

export function parseChatPageInput(value: unknown): ParseResult {
  return parsePage(value, false);
}

export function parseStoredChatPage(value: unknown): ChatPage | null {
  const result = parsePage(value, true);
  return result.ok ? result.page : null;
}

/** 殻の合図は作品の ID ではなく、検査済みの配列全体での位置。 */
export function chatPageRef(
  page: ChatPage,
  signal: string,
): ChatPageRef | null {
  const match = CHAT_PAGE_REF.exec(signal);
  if (!match) return null;
  const index = Number(match[1]) - 1;
  if (index >= page.refs.length) return null;
  const item = page.refs[index];
  return item && signal.startsWith(`${item.kind}:`) ? item : null;
}
