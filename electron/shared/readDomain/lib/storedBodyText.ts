import type { MentionNames } from "../features/codex/mentionText.js";
import { extractText, type StoredNode } from "./prosemirror.js";

export const EMPTY_MENTION_NAMES: MentionNames = {
  codex: new Map(),
  scene: new Map(),
};

/**
 * The text of a snippet body as the model is shown it (`search_snippets`' preview).
 *
 * `snippets.content` has three stored forms: a ProseMirror doc as JSON, a plain text (the
 * lines an AI wrote) and an HTML (the `getHTML()` that a person's detail field saves). The
 * renderer reads them with the editor's schema (`snippetBodyText`); this core cannot (it
 * imports no TipTap and no DOM), so the HTML is read here by one forward scan of the string.
 * The result is the raw text: the caller folds the white space and cuts the length.
 *
 * - empty, null, or "{}" (the renderer reads "{}" as an empty body): ""
 * - a doc JSON: its text and resolved mentions (the text is never read as HTML)
 * - a stored HTML: its text (see `htmlText`)
 * - anything else, which includes a body that only looks like JSON ("2024", "true", "null",
 *   `{"a":1}`, `[1]`): the string itself
 */
export function storedBodyPreviewText(
  raw: string | null | undefined,
  names = EMPTY_MENTION_NAMES,
  parsed?: StoredNode | string,
): string {
  if (raw == null || raw === "" || raw === "{}") return "";
  const body = parsed ?? parseStoredBody(raw);
  if (typeof body === "string") return body;
  try {
    return extractText(body, names);
  } catch {
    return hasDetailAtom(body, false) ? "" : raw;
  }
}

/**
 * The start of a stored HTML: a tag the schema puts at the top of a body, followed by a
 * white space, "/" or ">". It is a copy of `STORED_HTML_START` of the renderer's
 * `readStoredBody.ts` (the core cannot import it); `snippetPreviewParity.test.ts` fixes
 * the two to the same text and the same answers. It is tested on the body as it is stored
 * (not trimmed), as the renderer does.
 */
export const STORED_HTML_START =
  /^<(?:p|h[1-6]|blockquote|ul|ol|pre|table|div|hr)[ \t\r\n\f/>]/;

export const isStoredBodyHtml = (text: string): boolean =>
  STORED_HTML_START.test(text);

// 生の JSON に戻す前は、表示対象外の属性や配列でない content も調べる。
export function hasDetailAtom(doc: StoredNode, includeRuby = true): boolean {
  const stack: unknown[] = [doc];
  while (stack.length) {
    const value = stack.pop();
    if (value === null || typeof value !== "object") continue;
    if (
      "type" in value &&
      (value.type === "mention" || (includeRuby && value.type === "ruby"))
    ) {
      return true;
    }
    for (const child of Object.values(value)) stack.push(child);
  }
  return false;
}

function mayHaveMentionSpan(text: string): boolean {
  return (
    /data-entry-id/iu.test(text) ||
    (text.includes("mention") && /(?:class|data-type)\s*=/iu.test(text))
  );
}

// parse できない値で、言及の node の形が残るものは中身を返さない。
// 項目の本文（entryBody）は doc の node の形（"type":"doc"）も対象にする（MCP の entry_text と同じ判定）。
function hasBrokenNodeShape(raw: string, entryBody: boolean): boolean {
  const decoded = raw.replace(/\\u00([\da-f]{2})/giu, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  return (
    /"type"\s*:\s*"mention"/u.test(decoded) ||
    (entryBody && /"type"\s*:\s*"doc"/u.test(decoded))
  );
}

/**
 * `entryBody` は項目の本文の読み（MCP の entry_text と同じ判定）。文書でない JSON と、壊れた doc の
 * 形が残る値を空にする。既定の読みは詳細値やスニペットの preview と共有する。
 */
export function parseStoredBody(
  raw: string,
  entryBody = false,
): StoredNode | string {
  if (isStoredBodyHtml(raw)) return htmlText(raw);
  // ブロックの外に保存された言及も、通常の span や平文と区別する。
  if (
    raw.trimStart().startsWith("<") &&
    /<span/iu.test(raw) &&
    mayHaveMentionSpan(raw)
  ) {
    return htmlText(raw, true);
  }
  if (!/^\s*[[{]/u.test(raw)) return raw;
  try {
    const doc = JSON.parse(raw) as StoredNode;
    if (doc.type === "doc") return doc;
    return entryBody || hasDetailAtom(doc, false) ? "" : raw;
  } catch {
    return hasBrokenNodeShape(raw, entryBody) ? "" : raw;
  }
}

// ---------------------------------------------------------------------------
// HTML to text
// ---------------------------------------------------------------------------

/** An end tag that closes a block: it ends the line. */
const BLOCK_END: ReadonlySet<string> = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "blockquote",
  "div",
  "pre",
  "tr",
  "td",
  "th",
]);

/** The named references the editor and the DOM serializer write. */
const NAMED_REFERENCE: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

const LT = 60;
const GT = 62;
const AMP = 38;
const SLASH = 47;
const EQUALS = 61;
const SEMICOLON = 59;
const DOUBLE_QUOTE = 34;
const SINGLE_QUOTE = 39;
const REPLACEMENT = "�";
const MAX_CODE_POINT = 0x10ffff;

const isLetter = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/** HTML white space: tab, line feed, form feed, carriage return, space. */
const isSpace = (c: number): boolean =>
  c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/** The lower case name of the tag whose name starts at `pos` (a name over 16 characters is cut, and matches nothing). */
function tagNameAt(html: string, pos: number): string {
  const head = html.slice(pos, pos + 16);
  let end = 0;
  while (end < head.length) {
    const c = head.charCodeAt(end);
    if (isSpace(c) || c === SLASH || c === GT) break;
    end += 1;
  }
  return head.slice(0, end).toLowerCase();
}

/**
 * The index of the ">" that ends the tag whose body starts at `from`, or -1 when it is
 * never closed. A quoted attribute value (the quote follows "=") may hold a ">": the
 * ruby's `data-annotation` and a mention's label are the author's own characters.
 */
function findTagEnd(html: string, from: number): number {
  let quote = 0;
  let afterEquals = false;
  for (let j = from; j < html.length; j += 1) {
    const c = html.charCodeAt(j);
    if (quote !== 0) {
      if (c === quote) quote = 0;
      continue;
    }
    if (c === GT) return j;
    if ((c === DOUBLE_QUOTE || c === SINGLE_QUOTE) && afterEquals) {
      quote = c;
      afterEquals = false;
    } else if (c === EQUALS) {
      afterEquals = true;
    } else if (!isSpace(c)) {
      afterEquals = false;
    }
  }
  return -1;
}

/**
 * The index after the end tag `</name>` that closes a raw-text element (script, style, the
 * scene break), or the end of the body when it never closes.
 */
function skipThrough(html: string, from: number, name: string): number {
  let j = from;
  for (;;) {
    const k = html.indexOf("</", j);
    if (k < 0) return html.length;
    if (tagNameAt(html, k + 2) === name) {
      const end = findTagEnd(html, k + 2);
      return end < 0 ? html.length : end + 1;
    }
    j = k + 2;
  }
}

/**
 * Where the content of an `<rt>` or `<rp>` (a ruby's annotation) ends. The end tag of
 * either is optional in HTML: the end tag of the ruby or of a block ends it too, and that
 * tag is left for the main scan. A body that never closes it drops the rest.
 */
function skipAnnotation(html: string, from: number): number {
  let j = from;
  for (;;) {
    const k = html.indexOf("</", j);
    if (k < 0) return html.length;
    const name = tagNameAt(html, k + 2);
    if (name === "rt" || name === "rp") {
      const end = findTagEnd(html, k + 2);
      return end < 0 ? html.length : end + 1;
    }
    if (name === "ruby" || BLOCK_END.has(name)) return k;
    j = k + 2;
  }
}

/** The text of a numeric or named reference at `at` (an "&") and the index after it, or null. */
function readReference(
  html: string,
  at: number,
): { text: string; next: number } | null {
  let j = at + 1;
  if (html.charCodeAt(j) === 35) {
    j += 1;
    const hex = html[j] === "x" || html[j] === "X";
    if (hex) j += 1;
    const digitsStart = j;
    let value = 0;
    while (j < html.length && j - digitsStart < 10) {
      const digit = Number.parseInt(html[j]!, hex ? 16 : 10);
      if (Number.isNaN(digit)) break;
      value = Math.min(value * (hex ? 16 : 10) + digit, MAX_CODE_POINT + 1);
      j += 1;
    }
    if (j === digitsStart || html.charCodeAt(j) !== SEMICOLON) return null;
    const noCharacter =
      value === 0 ||
      value > MAX_CODE_POINT ||
      (value >= 0xd800 && value <= 0xdfff);
    return {
      text: noCharacter ? REPLACEMENT : String.fromCodePoint(value),
      next: j + 1,
    };
  }
  while (j < html.length && j - at <= 8 && isLetter(html.charCodeAt(j))) j += 1;
  if (html.charCodeAt(j) !== SEMICOLON) return null;
  const text = NAMED_REFERENCE.get(html.slice(at + 1, j));
  return text === undefined ? null : { text, next: j + 1 };
}

// 保存形式の引用符付き属性を順に読む。属性値の中の文字は別の属性として扱わない。
function spanAttrs(tag: string): Map<string, string> | undefined {
  const attrs = new Map<string, string>();
  const attr = /\s*([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/uy;
  const end = tag.trimEnd().length;
  attr.lastIndex = 5;
  while (attr.lastIndex < end) {
    const match = attr.exec(tag);
    if (!match) return;
    const key = match[1]!.toLowerCase();
    if (attrs.has(key)) return;
    attrs.set(key, match[2] ?? match[3]!);
  }
  return attrs;
}

/**
 * The text of a stored HTML, in one forward scan (every character is read a bounded
 * number of times, so a long run of "<" or a tag that never closes cannot make it slow).
 *
 * - The end of a block (`</p>`, `</h1>` to `</h6>`, `</li>`, `</blockquote>`, `</div>`,
 *   `</pre>`, `</tr>`, `</td>`, `</th>`, `<hr>`) ends the line, once; `<br>` is a line break.
 * - A ruby keeps its base; `<rt>` and `<rp>` go with their content. A scene break (the
 *   editor writes it as `<div class="scene-break">* * *</div>`) and the content of a
 *   `<script>` or `<style>` give nothing, as they do in the renderer's reading.
 * - Every other tag, a comment and a doctype are dropped; a "<" that opens none of them is
 *   a character. A tag that is never closed drops the rest.
 * - `&amp; &lt; &gt; &quot; &apos; &nbsp;` and `&#NNN;` `&#xHH;` give their character
 *   (once: `&amp;lt;` is the text "&lt;"); a number that is no character gives U+FFFD; any
 *   other `&` is left as it is.
 */
function htmlText(html: string, requireMention = false): StoredNode | string {
  let hasMention = false;
  const content: StoredNode[] = [];
  const out: string[] = [];
  const flush = () => {
    if (out.length) content.push({ type: "text", text: out.join("") });
    out.length = 0;
  };
  let endsWithNewline = false;
  const push = (text: string): void => {
    if (text === "") return;
    out.push(text);
    endsWithNewline = text.charCodeAt(text.length - 1) === 10;
  };
  const endBlock = (): void => {
    if (!endsWithNewline) push("\n");
  };

  const length = html.length;
  let i = 0;
  let textStart = 0;
  while (i < length) {
    const c = html.charCodeAt(i);
    if (c === AMP) {
      const reference = readReference(html, i);
      if (reference === null) {
        i += 1;
      } else {
        push(html.slice(textStart, i));
        push(reference.text);
        i = reference.next;
        textStart = i;
      }
      continue;
    }
    if (c !== LT) {
      i += 1;
      continue;
    }

    // A "<" that opens a construct: where the scan resumes, and what the construct is worth.
    const next = html.charCodeAt(i + 1);
    let resume: number;
    let worth: "nothing" | "break" | "block" = "nothing";
    if (isLetter(next)) {
      const end = findTagEnd(html, i + 1);
      if (end < 0) {
        if (requireMention) return "";
        resume = length;
      } else {
        resume = end + 1;
        const name = tagNameAt(html, i + 1);
        if (name === "span") {
          const tag = html.slice(i, end);
          if (mayHaveMentionSpan(tag)) {
            const attrs = spanAttrs(tag);
            if (!attrs) return "";
            const entry = attrs.get("data-entry-id");
            if (
              entry !== undefined ||
              attrs.get("data-type") === "mention" ||
              attrs.get("class")?.split(/\s+/u).includes("mention")
            ) {
              hasMention = true;
              const close = html.indexOf("<", resume);
              if (close < 0 || !html.startsWith("</span>", close)) return "";
              push(html.slice(textStart, i));
              flush();
              const id = attrs.get("data-id") ?? entry;
              if (id && (entry === undefined || id === entry)) {
                content.push({
                  type: "mention",
                  attrs: { id, kind: attrs.get("data-kind") ?? "codex" },
                });
                endsWithNewline = false;
              }
              i = textStart = close + 7;
              continue;
            }
          }
        } else if (name === "br") {
          worth = "break";
        } else if (name === "hr") {
          worth = "block";
        } else if (name === "rt" || name === "rp") {
          resume = skipAnnotation(html, resume);
        } else if (name === "script" || name === "style") {
          resume = skipThrough(html, resume, name);
        } else if (
          name === "div" &&
          html.slice(i, end).includes("scene-break")
        ) {
          resume = skipThrough(html, resume, "div");
          worth = "block";
        }
      }
    } else if (next === SLASH && isLetter(html.charCodeAt(i + 2))) {
      const end = findTagEnd(html, i + 2);
      if (end < 0) {
        resume = length;
      } else {
        resume = end + 1;
        if (BLOCK_END.has(tagNameAt(html, i + 2))) worth = "block";
      }
    } else if (html.startsWith("<!--", i)) {
      // "<!-->" and "<!--->" are empty comments: look for "-->" from the first dash.
      const end = html.indexOf("-->", i + 2);
      resume = end < 0 ? length : end + 3;
    } else if (next === 33 || next === 63 || next === SLASH) {
      // A doctype, "<?xml ?>", "</" with no name: skipped to the next ">".
      const end = html.indexOf(">", i + 2);
      resume = end < 0 ? length : end + 1;
    } else {
      // A "<" that opens nothing is a character.
      i += 1;
      continue;
    }

    push(html.slice(textStart, i));
    if (worth === "break") push("\n");
    else if (worth === "block") endBlock();
    i = resume;
    textStart = i;
  }
  if (requireMention && !hasMention) return html;
  push(html.slice(textStart));
  flush();
  return { type: "html", content };
}
