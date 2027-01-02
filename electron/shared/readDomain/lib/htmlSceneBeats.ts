import { readTag } from "./codexMentionSpans.js";
import { isHtmlBody } from "./prosemirror.js";
import { findTagEnd, skipThrough } from "./storedHtmlText.js";

/** ビートの開きタグの形。属性値やコメントの中にある物も数える。 */
const BEAT_TAG = /<div\s[^<>]*data-type\s*=\s*["']?scene-beat/gi;

interface OpenDiv {
  beat: boolean;
  /** この div の中にビートがあった。 */
  holdsBeat: boolean;
}

/**
 * 旧形式の HTML の本文から `<div data-type="scene-beat">` を中身ごと外す。
 * div の対応が壊れていて、ビートの終わりを決められない時は null。
 * HTML として読まない本文（平文、`{` で始まる本文）はそのまま返す。
 */
export function htmlWithoutSceneBeats(html: string): string | null {
  if (!html.includes("scene-beat") || !isHtmlBody(html)) return html;
  const open: OpenDiv[] = [];
  const kept: string[] = [];
  let depth = 0;
  let read = 0;
  let removed = false;
  let keptFrom = 0;
  let i = 0;
  while ((i = html.indexOf("<", i)) >= 0) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 2);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const [, slash, name] = /^<(\/?)([a-z][^\s/>]*)/i.exec(
      html.slice(i, i + 18),
    ) ?? [undefined, "", ""];
    if (!name) {
      // 宣言と名前の無い閉じタグは次の ">" まで。ほかの "<" は文字。
      if (!/^<[!?/]/.test(html.slice(i, i + 2))) {
        i += 1;
        continue;
      }
      const end = html.indexOf(">", i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    const end = findTagEnd(html, i + 1 + slash.length);
    const tagName = name.toLowerCase();
    if (tagName !== "div") {
      if (end < 0) break;
      i = end + 1;
      if (!slash && (tagName === "script" || tagName === "style")) {
        i = skipThrough(html, i, tagName);
      }
      continue;
    }
    const tag = readTag(html, i);
    if (!tag || tag.end !== end) return null;
    if (!tag.closing) {
      const beat = tag.attrs.get("data-type") === "scene-beat";
      if (beat) {
        read += 1;
        if (depth++ === 0) kept.push(html.slice(keptFrom, i));
      }
      open.push({ beat, holdsBeat: false });
    } else {
      const div = open.pop();
      if (!div) {
        // ビートの後に余った閉じがあれば、ビートを早く閉じ過ぎている。
        if (removed) return null;
      } else {
        if (div.beat && --depth === 0) {
          removed = true;
          keptFrom = end + 1;
        }
        const parent = open.at(-1);
        if (parent) parent.holdsBeat ||= div.beat || div.holdsBeat;
      }
    }
    i = end + 1;
  }
  if (open.some(({ beat, holdsBeat }) => beat || holdsBeat)) return null;
  // 壊れた引用符などに飲まれて、タグとして読めなかったビートがある。
  if ((html.match(BEAT_TAG)?.length ?? 0) > read) return null;
  if (!removed) return html;
  kept.push(html.slice(keptFrom));
  const rest = kept.join("").trim();
  // 先頭のビートを外した残りも HTML として読まれる形に保つ。
  return rest === "" || isHtmlBody(rest) ? rest : `<div>${rest}</div>`;
}
