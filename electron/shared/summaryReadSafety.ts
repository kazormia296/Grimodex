import { isSummaryDocument, summaryPlain } from "./summaryDocument.js";

export function summaryForAi(stored: string | null): {
  text: string | null;
  unreadable: boolean;
} {
  if (stored === null) return { text: null, unreadable: false };
  if (
    !isReadableStoredSummary(stored) ||
    (isSummaryDocument(stored) &&
      (hasLoneSurrogate(stored) || exceedsJsonLimits(stored)))
  ) {
    return { text: null, unreadable: true };
  }
  return { text: summaryPlain(stored), unreadable: false };
}

// JSON.parse で消える重複キーの先の値も、serde_json の深さと数値の範囲で判定する。
function exceedsJsonLimits(stored: string): boolean {
  let depth = 0;
  const tokens = /"(?:[^"\\]|\\.)*"|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
  for (const [token] of stored.matchAll(tokens)) {
    if (token[0] === '"') continue;
    if (token === "{" || token === "[") {
      if (++depth >= 128) return true;
    } else if (token === "}" || token === "]") {
      depth--;
    } else if (!Number.isFinite(Number(token))) {
      return true;
    }
  }
  return false;
}

// 重複キーの先の値も含め、エスケープされたバックスラッシュと正しい対を除いて調べる。
function hasLoneSurrogate(stored: string): boolean {
  const surrogate = /\\ud[89a-f][\da-f]{2}/iu;
  return (
    surrogate.test(stored) &&
    surrogate.test(
      stored.replace(/\\\\|\\ud[89ab][\da-f]{2}\\ud[c-f][\da-f]{2}/giu, " "),
    )
  );
}

export function unreadableSummaryMark(lang?: string | null): string {
  return lang?.startsWith("en")
    ? "(summary exists but cannot be read)"
    : "（概要はあるが、読めない）";
}

export function summaryLineForAi(
  entry: { id: string; summary: string | null },
  lang: string | null | undefined,
  resolved?: ReadonlyMap<string, string | null>,
  unreadable?: ReadonlySet<string>,
): string {
  if (resolved?.has(entry.id)) {
    return unreadable?.has(entry.id)
      ? unreadableSummaryMark(lang)
      : (resolved.get(entry.id)?.trim() ?? "");
  }
  const value = summaryForAi(entry.summary);
  return value.unreadable
    ? unreadableSummaryMark(lang)
    : (value.text?.trim() ?? "");
}

export function isReadableStoredSummary(
  stored: string | null | undefined,
): boolean {
  if (!stored) return true;
  let node: unknown;
  try {
    node = JSON.parse(stored);
  } catch {
    return true;
  }
  if (!isObject(node) || node.type !== "doc") return true;
  return isReadableNode(node, null);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReadableNode(node: unknown, parent: string | null): boolean {
  if (!isObject(node)) return false;
  const { type } = node;
  const allowed =
    (parent === null && type === "doc") ||
    (parent === "doc" && type === "paragraph") ||
    (parent === "paragraph" && type === "hardBreak") ||
    (parent === "paragraph" &&
      type === "text" &&
      typeof node.text === "string");
  if (!allowed) return false;

  return Object.entries(node).every(([key, value]) => {
    switch (key) {
      case "type":
        return true;
      case "text":
        return type === "text";
      case "attrs":
        return isObject(value) && Object.keys(value).length === 0;
      case "content":
        return (
          Array.isArray(value) &&
          value.every((child) => isReadableNode(child, type))
        );
      case "marks":
        return (
          Array.isArray(value) &&
          value.length <= 1 &&
          value.every(
            (mark) => type === "text" && isReadableAuthorshipMark(mark),
          )
        );
      default:
        return false;
    }
  });
}

function isReadableAuthorshipMark(mark: unknown): boolean {
  if (
    !isObject(mark) ||
    Object.keys(mark).length !== 2 ||
    mark.type !== "authorship" ||
    !isObject(mark.attrs)
  )
    return false;
  const { source } = mark.attrs;
  if (source !== "human" && source !== "ai" && source !== "unknown")
    return false;

  return Object.entries(mark.attrs).every(([key, value]) => {
    switch (key) {
      case "source":
        return true;
      case "timestamp":
      case "model":
      case "chatMessageId":
      case "traceId":
      case "toolName":
      case "toolVersion":
        return value === null || typeof value === "string";
      case "manualOverride":
        return typeof value === "boolean";
      case "originalLength":
        return value === null || Number.isSafeInteger(value);
      default:
        return false;
    }
  });
}
