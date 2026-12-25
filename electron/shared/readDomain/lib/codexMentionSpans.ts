interface ParsedTag {
  end: number;
  name: string;
  closing: boolean;
  attrs: Map<string, string>;
}

function readTag(html: string, at: number): ParsedTag | null {
  if (html[at] !== "<") return null;
  let i = at + 1;
  const closing = html[i] === "/";
  if (closing) i += 1;
  const start = i;
  while (/[a-zA-Z0-9:-]/.test(html[i] ?? "")) i += 1;
  if (
    i === start ||
    (html[i] !== ">" && html[i] !== "/" && !/\s/.test(html[i] ?? ""))
  )
    return null;
  const name = html.slice(start, i).toLowerCase();
  const attrs = new Map<string, string>();
  if (closing) {
    while (/\s/.test(html[i] ?? "")) i += 1;
    return html[i] === ">" ? { end: i, name, closing, attrs } : null;
  }
  while (i < html.length) {
    while (/\s/.test(html[i] ?? "")) i += 1;
    if (html[i] === ">") return { end: i, name, closing, attrs };
    if (html[i] === "/" && html[i + 1] === ">")
      return { end: i + 1, name, closing, attrs };
    const keyStart = i;
    if (html[i] === "<") return null;
    while (i < html.length && !/[\s=/>]/.test(html[i]!)) i += 1;
    if (i === keyStart) return null;
    const key = html.slice(keyStart, i).toLowerCase();
    while (/\s/.test(html[i] ?? "")) i += 1;
    let value = "";
    if (html[i] === "=") {
      i += 1;
      while (/\s/.test(html[i] ?? "")) i += 1;
      const quote = html[i] === '"' || html[i] === "'" ? html[i++] : "";
      const valueStart = i;
      if (quote) {
        while (i < html.length && html[i] !== quote) {
          if (
            html.slice(i, i + 5).toLowerCase() === "<span" &&
            /[\s/>]/.test(html[i + 5] ?? "")
          )
            return null;
          i += 1;
        }
        if (i >= html.length) return null;
        value = html.slice(valueStart, i++);
      } else {
        while (i < html.length && !/[\s>]/.test(html[i]!)) i += 1;
        value = html.slice(valueStart, i);
      }
    }
    attrs.set(key, value);
  }
  return null;
}

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "blockquote",
  "pre",
  "td",
  "th",
  "tr",
]);

function isBlockEnd(tag: ParsedTag | null): boolean {
  return !!tag?.closing && BLOCK_TAGS.has(tag.name);
}

/** 読めない `<` のうち、切れた・壊れた span と判断するもの。 */
function isBrokenSpan(html: string, at: number): boolean {
  const head = html.slice(at, at + 7);
  if (/^<\/?span[\s/]/i.test(head)) return true;
  const rest = html.length - at;
  return (
    rest >= 2 &&
    rest <= 6 &&
    ("<span".startsWith(head) || "</span".startsWith(head))
  );
}

/**
 * 壊れた span として隠す範囲の終わり。次の `<`・改行・段落末まで。
 * 属性値の引用符の中の `<` は名前の一部であり得るので、span の開始と段落末だけで止める。
 */
function brokenSpanEnd(html: string, at: number): number {
  let quote = "";
  let previous = "";
  for (let i = at + 1; i < html.length; i += 1) {
    const char = html[i]!;
    if (char === "\n" || char === "\r") return i;
    if (
      char === "<" &&
      (!quote ||
        /^<span[\s/>]/i.test(html.slice(i, i + 6)) ||
        isBlockEnd(readTag(html, i)))
    )
      return i;
    if (quote) {
      if (char === quote) quote = "";
    } else if ((char === '"' || char === "'") && previous === "=") {
      quote = char;
    }
    if (!/\s/.test(char)) previous = char;
  }
  return html.length;
}

/**
 * 言及の閉じタグを段落内で探す。無ければ `cut`（最初の改行か段落末）までを隠す。
 */
function findMentionEnd(
  html: string,
  from: number,
): { close: { start: number; end: number } | null; cut: number } {
  let depth = 1;
  let cut = -1;
  let i = from;
  for (; i < html.length; i += 1) {
    if (html[i] === "\n" || html[i] === "\r") {
      if (cut < 0) cut = i;
      continue;
    }
    if (html[i] !== "<") continue;
    const tag = readTag(html, i);
    if (!tag) {
      // 壊れた内側の span も深さに数え、外側を早く閉じない。
      if (/^<span[\s/]/i.test(html.slice(i, i + 6))) depth += 1;
      continue;
    }
    if (isBlockEnd(tag)) break;
    if (tag.name === "span") {
      depth += tag.closing ? -1 : 1;
      if (depth === 0) return { close: { start: i, end: tag.end }, cut: i };
    }
    i = tag.end;
  }
  return { close: null, cut: cut < 0 ? Math.min(i, html.length) : cut };
}

export function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function mentionIdsInHtml(html: string): string[] {
  const ids = new Set<string>();
  replaceMentionSpansInHtml(html, (id) => {
    if (id) ids.add(id);
    return "";
  });
  return [...ids];
}

export function mentionSearchSecrets(html: string): string[] {
  const values: string[] = [];
  replaceMentionSpansInHtml(
    html,
    () => "",
    undefined,
    (value) => {
      if (value) values.push(value);
    },
  );
  return values;
}

export function replaceMentionSpansInHtml(
  html: string,
  mentionText: (id: string | null) => string,
  options?: { dropSemanticLinks?: boolean; escapeTextLt?: boolean },
  onHidden?: (value: string) => void,
): string {
  const dropped: boolean[] = [];
  let output = "";
  let from = 0;
  const replace = (start: number, end: number, text: string) => {
    output += html.slice(from, start) + text;
    from = end;
  };
  for (let i = 0; i < html.length; i += 1) {
    if (html[i] !== "<") continue;
    const tag = readTag(html, i);
    let bodyStart: number;
    let id: string | null = null;
    let codex = true;
    if (!tag) {
      if (!isBrokenSpan(html, i)) {
        if (options?.escapeTextLt) replace(i, i + 1, "&lt;");
        continue;
      }
      const end = brokenSpanEnd(html, i);
      const fragment = html.slice(i, end);
      onHidden?.(fragment);
      const mention =
        /^<span[\s\S]*?[\s/"']data-type\s*=\s*["']?mention(?![\w-])/i.test(
          fragment,
        );
      const nested = mention ? readTag(html, end) : null;
      if (nested?.name !== "span" || nested.closing) {
        replace(i, end, mention ? mentionText(null) : "");
        i = end - 1;
        continue;
      }
      for (const value of nested.attrs.values()) onHidden?.(value);
      bodyStart = nested.end + 1;
    } else if (
      tag.name === "span" &&
      !tag.closing &&
      tag.attrs.get("data-type") === "mention"
    ) {
      for (const value of tag.attrs.values()) onHidden?.(value);
      bodyStart = tag.end + 1;
      id = tag.attrs.get("data-id") || null;
      codex = (tag.attrs.get("data-kind") ?? "codex") === "codex";
    } else {
      if (tag.name === "span" && !tag.closing) {
        const drop =
          !!options?.dropSemanticLinks &&
          tag.attrs.has("data-codex-semantic-link");
        dropped.push(drop);
        if (drop) replace(i, tag.end + 1, "");
      } else if (tag.name === "span" && dropped.pop()) {
        replace(i, tag.end + 1, "");
      }
      i = tag.end;
      continue;
    }
    const { close, cut } = findMentionEnd(html, bodyStart);
    onHidden?.(html.slice(bodyStart, cut));
    const end = close ? close.end + 1 : cut;
    if (!close) replace(i, end, mentionText(null));
    else if (codex) replace(i, end, mentionText(id));
    i = end - 1;
  }
  return output + html.slice(from);
}
