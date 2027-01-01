import { prosemirrorToSceneText } from "@/lib/prosemirror";

type Span = { id: string; start: number; end: number };
export type Body = { content: string };

// 画面や保存に渡す本文とは別に、本文に出した名前の位置だけを持つ。
const sources = new WeakMap<object, Span[]>();

export function copyBodySource(from: object, to: object) {
  const spans = sources.get(from);
  if (spans) sources.set(to, spans);
}

export function documentBody<T extends object>(
  fields: T,
  doc: string,
  names: ReadonlyMap<string, string>,
): T & Body {
  const spans: Span[] = [];
  const content = prosemirrorToSceneText(doc, names, (id, start) => {
    spans.push({ id, start, end: start + 1 + names.get(id)!.length });
  });
  const body = { ...fields, content };
  // 途中で読めなくなった本文は空になり、位置だけが残る。
  if (content && spans.length) sources.set(body, spans);
  return body;
}

/** 切り出した範囲に残る名前の位置を引き継ぐ。名前の途中で切れた場合も同じ。 */
export function bodyRange(
  body: Body,
  start: number,
  end: number,
  suffix = "",
): Body {
  if (!start && end === body.content.length && !suffix) return body;
  const result = { content: body.content.slice(start, end) + suffix };
  const spans = (sources.get(body) ?? [])
    .filter((span) => span.end > start && span.start < end)
    .map((span) => ({
      id: span.id,
      start: Math.max(start, span.start) - start,
      end: Math.min(end, span.end) - start,
    }));
  if (spans.length) sources.set(result, spans);
  return result;
}

export function trimmedBody(body: Body, max = Infinity) {
  const text = body.content.trim();
  const start = body.content.length - body.content.trimStart().length;
  return bodyRange(
    body,
    start,
    start + Math.min(max, text.length),
    text.length > max ? "…" : "",
  );
}

/** それぞれの本文の名前の位置を、結合後の位置に写す。 */
export function joinBodies(parts: (string | Body)[], separator = ""): Body {
  const spans: Span[] = [];
  let content = "";
  for (const [index, part] of parts.entries()) {
    if (index) content += separator;
    if (typeof part === "string") content += part;
    else {
      for (const { id, start, end } of sources.get(part) ?? [])
        spans.push({
          id,
          start: start + content.length,
          end: end + content.length,
        });
      content += part.content;
    }
  }
  const body = { content };
  if (spans.length) sources.set(body, spans);
  return body;
}

/** 本文を変換し直さず、除外した名前の範囲だけを切り抜く。ほかの文字は動かさない。 */
export function bodyWithout(body: Body, excluded: ReadonlySet<string>) {
  let content = "";
  let from = 0;
  for (const { id, start, end } of sources.get(body) ?? []) {
    if (!excluded.has(id)) continue;
    content += body.content.slice(from, start);
    from = end;
  }
  return content + body.content.slice(from);
}

export function bodyIds(body: Body) {
  return sources.get(body)?.map(({ id }) => id) ?? [];
}
