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
  if (i === start || (html[i] !== ">" && html[i] !== "/" && !/\s/.test(html[i] ?? ""))) return null;
  const name = html.slice(start, i).toLowerCase();
  const attrs = new Map<string, string>();
  if (closing) {
    while (/\s/.test(html[i] ?? "")) i += 1;
    return html[i] === ">" ? { end: i, name, closing, attrs } : null;
  }
  while (i < html.length) {
    while (/\s/.test(html[i] ?? "")) i += 1;
    if (html[i] === ">") return { end: i, name, closing, attrs };
    if (html[i] === "/" && html[i + 1] === ">") return { end: i + 1, name, closing, attrs };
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
          if (html.slice(i, i + 5).toLowerCase() === "<span" && /[\s/>]/.test(html[i + 5] ?? "")) return null;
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

function startsMentionIntent(html: string, at: number): boolean {
  const head = html.slice(at, at + 5).toLowerCase();
  if (head !== "<span" || !/[\s/>]/.test(html[at + 5] ?? "")) return false;
  let i = at + 5;
  while (i < html.length && html[i] !== "<" && html[i] !== "\n" && html[i] !== "\r") {
    const keyStart = i;
    while (i < html.length && !/[\s=/>]/.test(html[i]!)) i += 1;
    if (i === keyStart) {
      i += 1;
      continue;
    }
    const key = html.slice(keyStart, i).toLowerCase();
    while (/\s/.test(html[i] ?? "")) i += 1;
    if (html[i] !== "=") continue;
    i += 1;
    while (/\s/.test(html[i] ?? "")) i += 1;
    const quote = html[i] === '"' || html[i] === "'" ? html[i++] : "";
    const valueStart = i;
    if (quote) {
      while (i < html.length && html[i] !== quote && html[i] !== "<" && html[i] !== "\n" && html[i] !== "\r") i += 1;
    } else {
      while (i < html.length && !/[\s>]/.test(html[i]!)) i += 1;
    }
    if (key === "data-type" && html.slice(valueStart, i).toLowerCase() === "mention") return true;
    if (quote && html[i] === quote) i += 1;
  }
  return false;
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
  for (let i = 0; i < html.length; i += 1) {
    if (html[i] !== "<") continue;
    const tag = readTag(html, i);
    let bodyStart: number;
    if (!tag) {
      if (!startsMentionIntent(html, i)) continue;
      const boundary = html.slice(i).search(/[<\r\n]/u);
      const start = boundary < 0 ? html.length : i + boundary;
      values.push(html.slice(i, start));
      const nested = readTag(html, start);
      if (nested?.name !== "span" || nested.closing) continue;
      for (const value of nested.attrs.values()) if (value) values.push(value);
      bodyStart = nested.end + 1;
      i = nested.end;
    } else {
      if (tag.closing || tag.name !== "span" || tag.attrs.get("data-type") !== "mention") continue;
      for (const value of tag.attrs.values()) if (value) values.push(value);
      bodyStart = tag.end + 1;
      i = tag.end;
    }
    let depth = 1;
    let closed = false;
    for (let j = bodyStart; j < html.length; j += 1) {
      if (html[j] !== "<") continue;
      const nested = readTag(html, j);
      if (!nested || nested.name !== "span") continue;
      depth += nested.closing ? -1 : 1;
      if (depth === 0) {
        values.push(html.slice(bodyStart, j));
        i = nested.end;
        closed = true;
        break;
      }
      j = nested.end;
    }
    if (!closed) values.push(html.slice(bodyStart).split(/[<\r\n]/u, 1)[0] ?? "");
  }
  return values;
}

export function replaceMentionSpansInHtml(
  html: string,
  mentionText: (id: string | null) => string,
  options?: { dropSemanticLinks?: boolean; escapeTextLt?: boolean },
): string {
  const dropped: boolean[] = [];
  let mention: { start: number; depth: number; id: string | null; codex: boolean } | undefined;
  let output = "";
  let from = 0;
  for (let i = 0; i < html.length; i += 1) {
    if (mention && (html[i] === "\n" || html[i] === "\r")) {
      output += html.slice(from, mention.start) + mentionText(mention.id);
      from = i;
      mention = undefined;
    }
    if (html[i] !== "<") continue;
    const tag = readTag(html, i);
    if (mention && tag?.closing && ["p", "div", "li", "blockquote", "pre", "td", "th", "tr"].includes(tag.name)) {
      output += html.slice(from, mention.start) + mentionText(mention.id);
      from = i;
      mention = undefined;
    }
    if (!tag) {
      if (!mention && startsMentionIntent(html, i)) {
        const rest = html.slice(i);
        const boundary = rest.search(/[<\r\n]/u);
        let end = boundary < 0 ? html.length : i + boundary;
        const nested = readTag(html, end);
        if (nested?.name === "span" && !nested.closing) {
          let depth = 1;
          for (let j = nested.end + 1; j < html.length; j += 1) {
            if (html[j] !== "<") continue;
            const next = readTag(html, j);
            if (!next || next.name !== "span") continue;
            depth += next.closing ? -1 : 1;
            if (depth === 0) {
              end = next.end + 1;
              break;
            }
            j = next.end;
          }
        }
        output += html.slice(from, i) + mentionText(null);
        from = end;
        i = end - 1;
      } else if (options?.escapeTextLt && !mention) {
        output += html.slice(from, i) + "&lt;";
        from = i + 1;
      }
      continue;
    }
    if (tag.name === "span" && !tag.closing) {
      if (mention) {
        mention.depth += 1;
      } else if (tag.attrs.get("data-type") === "mention") {
        mention = {
          start: i,
          depth: 1,
          id: tag.attrs.get("data-id") || null,
          codex: (tag.attrs.get("data-kind") ?? "codex") === "codex",
        };
      } else {
        const drop = !!options?.dropSemanticLinks && tag.attrs.has("data-codex-semantic-link");
        dropped.push(drop);
        if (drop) {
          output += html.slice(from, i);
          from = tag.end + 1;
        }
      }
    } else if (tag.name === "span" && tag.closing) {
      if (mention) {
        mention.depth -= 1;
        if (!mention.depth) {
          if (mention.codex) output += html.slice(from, mention.start) + mentionText(mention.id);
          from = tag.end + 1;
          mention = undefined;
        }
      } else if (dropped.pop()) {
        output += html.slice(from, i);
        from = tag.end + 1;
      }
    }
    i = tag.end;
  }
  if (mention) {
    output += html.slice(from, mention.start) + mentionText(mention.id);
    from = html.length;
  }
  return output + html.slice(from);
}
