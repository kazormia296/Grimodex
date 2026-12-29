import type { ChatPage, ChatPageRef } from "./chatPage.js";

/** 親が作る iframe の固定値。sandbox で子の origin は opaque になる。 */
export const CHAT_PAGE_URL = "app://view/";
export const CHAT_PAGE_SANDBOX = "allow-scripts";
export const CHAT_PAGE_MAX_HTML = 1_000_000;
export const CHAT_PAGE_MAX_URL = 2048;
/** 親の表示と殻の高さ通知に共通の上限（px）。 */
export const CHAT_PAGE_MAX_HEIGHT = 600;
export const CHAT_PAGE_REF = /^(?:codex|scene):([1-9]\d{0,15})$/;

export type ChatPageRender = { type: "render"; html: string };
export type ChatPageSignal =
  | { type: "open-ref"; ref: string }
  | { type: "open-link"; url: string }
  | { type: "height"; height: number };

/**
 * 親側。origin が "null" だけでは別の枠も通るので、表示中の contentWindow を必ず照合する。
 * 殻で表示上限に丸めた高さだけを受け取り、上限を超える合図は拒む。
 */
export function readChatPageSignal(
  event: { source: unknown; origin: string; data: unknown },
  contentWindow: object | null,
): ChatPageSignal | null {
  const { source, origin, data } = event;
  if (!contentWindow || source !== contentWindow || origin !== "null")
    return null;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    !("type" in data) ||
    !Object.hasOwn(data, "type") ||
    Object.keys(data).length !== 2
  )
    return null;

  switch (data.type) {
    case "open-ref": {
      if (!("ref" in data) || typeof data.ref !== "string") return null;
      const match = CHAT_PAGE_REF.exec(data.ref);
      return match && Number.isSafeInteger(Number(match[1]))
        ? { type: "open-ref", ref: data.ref }
        : null;
    }
    case "open-link": {
      if (
        !("url" in data) ||
        typeof data.url !== "string" ||
        data.url.length > CHAT_PAGE_MAX_URL
      )
        return null;
      const url = URL.parse(data.url);
      return url &&
        !url.username &&
        !url.password &&
        (url.protocol === "http:" || url.protocol === "https:") &&
        url.href.length <= CHAT_PAGE_MAX_URL
        ? { type: "open-link", url: url.href }
        : null;
    }
    case "height":
      return "height" in data &&
        typeof data.height === "number" &&
        Number.isInteger(data.height) &&
        data.height >= 0 &&
        data.height <= CHAT_PAGE_MAX_HEIGHT
        ? { type: "height", height: data.height }
        : null;
    default:
      return null;
  }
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
