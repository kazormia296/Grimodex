interface ParsedTag {
  end: number;
  name: string;
  closing: boolean;
  attrs: Map<string, string>;
  /** 書かれた順の全部の属性。重複した名前の 2 つ目以降も持つ。 */
  written: [string, string][];
  /** 属性名や、囲みのない値が、引用符を含む。 */
  strayQuote: boolean;
  /** 引用符で囲まない値がある。 */
  unquoted: boolean;
  /** 値の無い属性か、値の引用符に空白なしで続く属性がある。 */
  loose: boolean;
}

export function readTag(html: string, at: number): ParsedTag | null {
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
  const written: [string, string][] = [];
  let strayQuote = false;
  let unquoted = false;
  let loose = false;
  let quotedEnd = -1;
  const tag = (end: number) => ({
    end,
    name,
    closing,
    attrs,
    written,
    strayQuote,
    unquoted,
    loose,
  });
  if (closing) {
    while (/\s/.test(html[i] ?? "")) i += 1;
    return html[i] === ">" ? tag(i) : null;
  }
  while (i < html.length) {
    while (/\s/.test(html[i] ?? "")) i += 1;
    if (html[i] === ">") return tag(i);
    if (html[i] === "/" && html[i + 1] === ">") return tag(i + 1);
    const keyStart = i;
    while (i < html.length && !/[\s=/<>]/.test(html[i]!)) i += 1;
    // 引用符の外の `<` で打ち切る。先まで読むと、繰り返しで二乗の時間になる。
    if (i === keyStart || html[i] === "<") return null;
    const key = html.slice(keyStart, i).toLowerCase();
    strayQuote ||= /["']/.test(key);
    loose ||= keyStart === quotedEnd;
    while (/\s/.test(html[i] ?? "")) i += 1;
    let value = "";
    if (html[i] === "=") {
      i += 1;
      while (/\s/.test(html[i] ?? "")) i += 1;
      const quote = html[i] === '"' || html[i] === "'" ? html[i++] : "";
      const valueStart = i;
      if (quote) {
        i = html.indexOf(quote, i);
        if (i < 0) return null;
        value = html.slice(valueStart, i++);
        quotedEnd = i;
        // `<` を含む値の引用符の直後が区切りでなければ、後ろのタグを飲んでいる。
        if (value.includes("<") && !/[\s/>]/.test(html[i] ?? "")) return null;
      } else {
        while (i < html.length && !/[\s<>]/.test(html[i]!)) i += 1;
        if (html[i] === "<") return null;
        value = html.slice(valueStart, i);
        strayQuote ||= /["']/.test(value);
        unquoted = true;
      }
    } else {
      loose = true;
    }
    written.push([key, value]);
    // HTML と同じく、重複した属性は先の値を使う。
    if (!attrs.has(key)) attrs.set(key, value);
  }
  return null;
}

const BLOCK_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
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

/** 引用符の外の次の span の開始まで。開始タグの終わりを決められない時の範囲。 */
function spanFragment(html: string, at: number): string {
  let quote = "";
  let previous = "";
  let end = at + 1;
  for (; end < html.length; end += 1) {
    const char = html[end]!;
    if (quote) {
      if (char !== quote) continue;
      quote = "";
    } else if (char === "<" && /^<span[\s/>]/i.test(html.slice(end, end + 6))) {
      break;
    } else if ((char === '"' || char === "'") && previous === "=") {
      quote = char;
    }
    if (!/\s/.test(char)) previous = char;
  }
  return html.slice(at, end);
}

/** 開始タグが読めない言及か。範囲に mention の字があれば言及と扱う。 */
function isBrokenMention(html: string, at: number): boolean {
  // 閉じタグは言及の開始にならない。
  return html[at + 1] !== "/" && /mention/i.test(spanFragment(html, at));
}

/** 開始タグの中の、言及の印。 */
const MENTION_MARK = /[\s/"']data-type\s*=\s*["']?mention(?![\w-])/i;

/** `data-type` の値として知っているもの。 */
const DATA_TYPES = new Set(["mention", "scene"]);

/**
 * 読めた span の開始タグのうち、言及として扱えないもの。壊れた言及にする。
 * タグの中に mention の字があれば、属性は `名前="値"` を空白で区切った形だけを認め、
 * `data-type` はちょうど mention か知っている値に限る。
 * `data-type` がちょうど mention の時は、値の無い属性と詰めて書いた属性を認める。
 */
function isRejectedSpan(html: string, at: number, tag: ParsedTag): boolean {
  if (tag.closing || tag.name !== "span") return false;
  // 引用符が混ざると、属性の外に言及の印が出ることがある。
  if (tag.strayQuote && MENTION_MARK.test(spanFragment(html, at))) return true;
  if (!/mention/i.test(html.slice(at, tag.end + 1))) return false;
  if (tag.strayQuote || tag.unquoted) return true;
  const types = tag.written
    .filter(([key]) => key === "data-type")
    .map(([, value]) => value.toLowerCase());
  if (types.some((type) => type !== "mention" && type.includes("mention")))
    return true;
  return (
    !types.includes("mention") &&
    (tag.loose || types.some((type) => !DATA_TYPES.has(type)))
  );
}

/**
 * 言及でない壊れた span として除く範囲の終わり。次の `<`・改行・段落末まで。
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

interface MentionEnd {
  close: { start: number; end: number } | null;
  cut: number;
}

/**
 * 言及の閉じタグを段落内で探す。無ければ `cut`（最初の改行か段落末）までを隠す。
 * 中に開始タグが読めない言及があれば末尾まで隠す。
 * 中で開く span の結果も同じ走査で求め、同じ範囲を読み直さない。
 */
function mentionEndFinder(html: string): (from: number) => MentionEnd {
  const found = new Map<number, MentionEnd>();
  let commentCloses = true;
  return (from) => {
    const known = found.get(from);
    if (known) return known;
    const open = [{ from, cut: -1 }];
    let brokenAt = -1;
    let i = from;
    for (; i < html.length; i += 1) {
      if (html[i] === "\n" || html[i] === "\r") {
        // 改行がまだ無い span は、後から開いた側にまとまっている。
        // 壊れた言及より前に開いた span は末尾まで隠すので、そこで遡りを止める。
        for (let k = open.length - 1; k >= 0; k -= 1) {
          const span = open[k]!;
          if (span.cut >= 0 || brokenAt >= span.from) break;
          span.cut = i;
        }
        continue;
      }
      if (html[i] !== "<") continue;
      if (commentCloses && html.startsWith("<!--", i)) {
        const end = html.indexOf("-->", i + 2);
        if (end >= 0) {
          i = end + 2;
          continue;
        }
        commentCloses = false;
      }
      const tag = readTag(html, i);
      const rejected = !!tag && isRejectedSpan(html, i, tag);
      if (!tag || rejected) {
        // 壊れた内側の span も深さに数え、外側を早く閉じない。
        if (/^<span[\s/]/i.test(html.slice(i, i + 6))) {
          if (rejected || isBrokenMention(html, i)) brokenAt = i;
          open.push({ from: i + 1, cut: -1 });
        }
        continue;
      }
      if (isBlockEnd(tag)) break;
      if (tag.name === "span") {
        if (!tag.closing) {
          open.push({ from: tag.end + 1, cut: -1 });
        } else {
          const span = open.pop()!;
          found.set(
            span.from,
            brokenAt >= span.from
              ? { close: null, cut: html.length }
              : { close: { start: i, end: tag.end }, cut: i },
          );
          if (!open.length) return found.get(from)!;
        }
      }
      i = tag.end;
    }
    const end = Math.min(i, html.length);
    for (const span of open) {
      const cut =
        span.cut >= 0 ? span.cut : brokenAt >= span.from ? html.length : end;
      found.set(span.from, { close: null, cut });
    }
    return found.get(from)!;
  };
}

/** 言及の照合に使わない、編集画面が書く属性の名前。 */
const MARKUP_ATTRS = new Set([
  "class",
  "data-type",
  "data-id",
  "data-label",
  "data-kind",
  "data-mention-suggestion-char",
]);

export function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** 読める span の開始タグに言及の印があるか。言及として扱えない書き方も含む。 */
export function hasMentionSpan(html: string): boolean {
  const spans = /<span\s/gi;
  for (let match; (match = spans.exec(html)); ) {
    const tag = readTag(html, match.index);
    if (!tag) continue;
    if (MENTION_MARK.test(html.slice(match.index, tag.end + 1))) return true;
    // 属性の中も調べ終えたので、同じ範囲を読み直さない。
    spans.lastIndex = tag.end + 1;
  }
  return false;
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
  mentionText: (id: string | null, htmlOffset: number) => string,
  options?: {
    dropSemanticLinks?: boolean;
    /** 読めない `<` を文字として残す。`before-letter` はコメントや閉じタグを文字にしない。 */
    escapeTextLt?: boolean | "before-letter";
    dropSceneMentions?: boolean;
  },
  onHidden?: (value: string) => void,
): string {
  const dropped: boolean[] = [];
  const findMentionEnd = mentionEndFinder(html);
  let output = "";
  let from = 0;
  const replace = (start: number, end: number, text: string) => {
    output += html.slice(from, start) + text;
    from = end;
  };
  for (let i = 0; i < html.length; i += 1) {
    if (html[i] !== "<") continue;
    const tag = readTag(html, i);
    const rejected = !!tag && isRejectedSpan(html, i, tag);
    if (!tag || rejected) {
      if (!isBrokenSpan(html, i)) {
        const escape = options?.escapeTextLt;
        if (escape === true || (escape && /[a-z]/i.test(html.charAt(i + 1))))
          replace(i, i + 1, "&lt;");
        continue;
      }
      if (rejected || isBrokenMention(html, i)) {
        // 言及の終わりを決められないため、ここから末尾まで隠す。
        onHidden?.(html.slice(i));
        replace(i, html.length, mentionText(null, output.length + i - from));
        break;
      }
      const end = brokenSpanEnd(html, i);
      onHidden?.(html.slice(i, end));
      replace(i, end, "");
      i = end - 1;
      continue;
    }
    if (
      tag.name !== "span" ||
      tag.closing ||
      tag.attrs.get("data-type")?.toLowerCase() !== "mention"
    ) {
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
    for (const [key, value] of tag.written) {
      if (!MARKUP_ATTRS.has(key)) onHidden?.(key);
      onHidden?.(value);
    }
    const bodyStart = tag.end + 1;
    const id = tag.attrs.get("data-id") || null;
    const kind = tag.attrs.get("data-kind") ?? "codex";
    const { close, cut } = findMentionEnd(bodyStart);
    if (close && kind === "scene" && !options?.dropSceneMentions) {
      // 場面名は伏せる対象でない。中へ進み、中の言及も同じ規則で判定する。
      dropped.push(false);
      i = tag.end;
      continue;
    }
    onHidden?.(html.slice(bodyStart, cut));
    const end = close ? close.end + 1 : cut;
    // 閉じていない言及と未知の kind は、番号を使わない。
    replace(
      i,
      end,
      mentionText(
        close && kind === "codex" ? id : null,
        output.length + i - from,
      ),
    );
    i = end - 1;
  }
  return output + html.slice(from);
}
