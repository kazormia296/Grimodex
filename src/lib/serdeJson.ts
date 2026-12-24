/** serde_json's recursion limit: the 128th nested array／object fails. */
const SERDE_MAX_DEPTH = 128;

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

/**
 * Whether serde_json would refuse a value `JSON.parse` read: a number out of
 * the f64 range (JS reads it as infinite), an escaped lone surrogate in a
 * string or a key, or nesting at the recursion limit (DR-DD1C-21). The walk
 * stops at the limit, so it stays bounded.
 */
export function refusedBySerdeJson(value: unknown, depth: number): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value === "string") return hasLoneSurrogate(value);
  if (value === null || typeof value !== "object") return false;
  if (depth >= SERDE_MAX_DEPTH) return true;
  if (Array.isArray(value)) {
    return value.some((entry) => refusedBySerdeJson(entry, depth + 1));
  }
  return Object.entries(value).some(
    ([key, entry]) =>
      hasLoneSurrogate(key) || refusedBySerdeJson(entry, depth + 1),
  );
}

function wellFormed(text: string): string {
  return text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD",
  );
}

/**
 * A JSON array text serde_json reads: unchanged when it already does,
 * otherwise with lone surrogates replaced (a number out of range becomes
 * null). Null when the text is not an array or cannot be made readable.
 */
export function readableJsonArray(raw: string): string | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return null;
    if (!refusedBySerdeJson(value, 1)) return raw;
    const repaired = JSON.stringify(value, (_key, entry: unknown) => {
      if (typeof entry === "string") return wellFormed(entry);
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        return entry;
      }
      return Object.fromEntries(
        Object.entries(entry).map(([key, item]) => [wellFormed(key), item]),
      );
    });
    return refusedBySerdeJson(JSON.parse(repaired), 1) ? null : repaired;
  } catch {
    return null;
  }
}
