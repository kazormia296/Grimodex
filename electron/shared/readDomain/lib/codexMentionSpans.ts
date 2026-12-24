import { findTagEnd } from "./storedBodyText.js";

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

/** TipTap の属性を値ごと読み、引用符内の文字を別の属性として扱わない。 */
function spanAttributes(tag: string) {
  const attrs = new Map<string, string>();
  for (const [, key, value] of tag.matchAll(
    /\s([^\s=/>]+)(?:\s*=\s*"([^"]*)")?/g,
  )) {
    attrs.set(key!, value ?? "");
  }
  return attrs;
}

export function replaceMentionSpansInHtml(
  html: string,
  mentionText: (id: string | null) => string,
  options?: { dropSemanticLinks?: boolean; escapeTextLt?: boolean },
): string {
  const dropped: boolean[] = [];
  let mention:
    | { start: number; depth: number; id: string | null; codex: boolean }
    | undefined;
  let text = "";
  let from = 0;
  for (let i = 0; i < html.length; i++) {
    if (html[i] !== "<" || !/[a-zA-Z/]/.test(html[i + 1] ?? "")) continue;
    // 手書きの a<b が、後続の言及の > まで取り込まないようにする。
    const end = findTagEnd(html, i + 1, true);
    if (end < 0) {
      // A stray open quote must not swallow the next mention span.
      const nextMention = html.slice(i + 1).search(/<span[\s/>]/i);
      if (nextMention >= 0) {
        i += nextMention;
        continue;
      }
      const tail = html.slice(i);
      if (
        "<span".startsWith(tail) ||
        "</span".startsWith(tail) ||
        /^<\/?span[\s/]/.test(tail)
      ) {
        return text + html.slice(from, mention?.start ?? i);
      }
      // 次の文字化で HP<MAX や A</B が後続のタグまで巻き込まないようにする。
      if (options?.escapeTextLt && !mention && /^<[^<=>]*(?:<|$)/.test(tail)) {
        text += html.slice(from, i) + "&lt;";
        from = i + 1;
      }
      continue;
    }
    const tag = html.slice(i, end + 1);
    if (/^<span[\s/>]/.test(tag)) {
      if (mention) {
        mention.depth++;
      } else {
        const attrs = spanAttributes(tag);
        if (attrs.get("data-type") === "mention") {
          mention = {
            start: i,
            depth: 1,
            id: attrs.get("data-id") || null,
            codex: (attrs.get("data-kind") ?? "codex") === "codex",
          };
        } else {
          const drop =
            !!options?.dropSemanticLinks &&
            attrs.has("data-codex-semantic-link");
          dropped.push(drop);
          if (drop) {
            text += html.slice(from, i);
            from = end + 1;
          }
        }
      }
    } else if (/^<\/span\s*>/i.test(tag)) {
      if (mention) {
        if (--mention.depth === 0) {
          if (mention.codex) {
            text += html.slice(from, mention.start) + mentionText(mention.id);
            from = end + 1;
          }
          mention = undefined;
        }
      } else if (dropped.pop()) {
        text += html.slice(from, i);
        from = end + 1;
      }
    }
    i = end;
  }
  // 先頭 200 字だけの intent では、言及の途中で文が終わり得る。
  return text + html.slice(from, mention?.start);
}
