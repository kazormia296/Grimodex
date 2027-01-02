import type { ContextDecision } from "@/features/ai-context/types";
import type { getChatSystemPrompts } from "@/prompts";
import type { BuildSystemPromptInput } from "../contextBuilder";
import {
  bodyRange,
  copyBodySource,
  joinBodies,
  type Body,
} from "./chatBodySources";

const authorship = /<span\b[^>]*\bdata-authorship\b[^>]*>([\s\S]*?)<\/span>/g;

/** 著者情報の span だけを除く。ルビ・傍点等の HTML タグは保持する。 */
export function sanitizeSceneContent(html: string): string {
  return html.replace(authorship, "$1");
}

// 切れ目が span の中にあっても、閉じタグや範囲外の文字を復活させない。
function sceneText(body: Body): Body {
  const text = body.content;
  if (!text) return { content: "" };
  if (!text.includes("data-authorship")) return body;
  const parts: Body[] = [];
  let from = 0;
  for (const match of text.matchAll(authorship)) {
    const end = match.index + match[0].length;
    const close = end - "</span>".length;
    parts.push(
      bodyRange(body, from, match.index),
      bodyRange(body, close - match[1].length, close),
    );
    from = end;
  }
  parts.push(bodyRange(body, from, text.length));
  return joinBodies(parts);
}

export const renderedSceneBodies = new WeakMap<
  object,
  { current: Body; mentioned: Body }
>();
export const renderedThreads = new WeakMap<object, Body>();
export const rebuiltSceneBodies = new WeakMap<object, string>();

/** L3 は先頭を、糸の主題は末尾を切る。送信時は見出しも含めて同じ範囲を使う。 */
export function sceneBodySections(
  input: BuildSystemPromptInput,
  s: ReturnType<typeof getChatSystemPrompts>,
) {
  const rebuilt = rebuiltSceneBodies.get(input.scene);
  if (rebuilt !== undefined) return { text: rebuilt };
  const header = input.scene.content ? `${s.headers.sceneBody}\n` : "";
  const current = sceneText(input.scene);
  const parts: (string | Body)[] = [];
  for (const scene of input.mentionedScenes ?? []) {
    if (scene.id === input.scene.id) continue;
    if (!parts.length) parts.push(s.headers.mentionedScenes);
    parts.push(
      `\n\n${s.headers.mentionedSceneHeader}${scene.title}${s.headers.mentionedSceneBody}`,
      sceneText(scene),
    );
  }
  const mentioned = joinBodies(parts);
  const text = header + current.content + mentioned.content;
  /** 今の場面の本文を切った時だけ、画面に出す記録を返す。挙げた場面とタブの量は入れない。 */
  const trimmed = (
    l3: string,
    tabLength: number,
    kept: string,
    countTokens: (text: string) => number,
  ): ContextDecision[] => {
    const before = current.content;
    const start =
      l3.length - tabLength - mentioned.content.length - before.length;
    const headOf = (value: string) =>
      value.match(s.trimMarkers.l3.bodyHeaderRegex)?.[1].length ?? 0;
    // 切る範囲は、見出しの後ろから、残した末尾の前まで。見出しが無ければ全部を切っている。
    const from = kept ? headOf(l3) : 0;
    const to = l3.length - (kept.length - headOf(kept));
    const after =
      kept === l3
        ? before
        : before.slice(0, Math.max(0, from - start)) +
          before.slice(Math.max(0, to - start));
    if (after === before) return [];
    return [
      {
        key: `scene:${input.scene.title.trim() || input.scene.id}`,
        status: "trimmed",
        reason: "budget-priority",
        tokensBefore: countTokens(before),
        tokensAfter: countTokens(after),
      },
    ];
  };
  if (input.tokenCountingMode !== "exact") return { text, trimmed };
  return {
    text,
    trimmed,
    capture(l3: string, tabLength: number, kept: string, threadEnd?: number) {
      const total = current.content.length + mentioned.content.length;
      let cut = 0;
      if (kept !== l3) {
        const { bodyHeaderRegex } = s.trimMarkers.l3;
        const prefix = kept.match(bodyHeaderRegex)?.[1];
        const tail = prefix ? kept.length - prefix.length : 0;
        cut = Math.max(0, total + tabLength - tail);
        // 見出しと同じ行が本文の中にあると、その行までの本文も残る。
        // 残った範囲を 1 か所に決められないので、本文の全部を照合の対象にする。
        const head = l3.match(bodyHeaderRegex)?.[1].length ?? 0;
        if (prefix && head > l3.length - tabLength - total) cut = 0;
      }
      const tailOf = (body: Body, start: number) =>
        start > 0 ? bodyRange(body, start, body.content.length) : body;
      renderedSceneBodies.set(input.scene, {
        current: joinBodies([kept ? header : "", tailOf(current, cut)]),
        mentioned: tailOf(mentioned, cut - current.content.length),
      });
      const subject = input.focusSubject;
      if (subject?.kind === "thread") {
        const body = { content: subject.body };
        copyBodySource(subject, body);
        renderedThreads.set(
          subject,
          threadEnd === undefined
            ? body
            : bodyRange(body, 0, threadEnd, threadEnd ? "…" : ""),
        );
      }
    },
  };
}
