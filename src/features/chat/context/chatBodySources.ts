import { prosemirrorToSceneText } from "@/lib/prosemirror";

type Span = { id: string; start: number; end: number };
export type Body = { content: string };
type Source = {
  spans: Span[];
  without: (excluded: ReadonlySet<string>) => string;
};

// 画面や保存に渡す本文とは別に、準備した doc と名前、描画時の位置だけを持つ。
const sources = new WeakMap<object, Source>();

export function copyBodySource(from: object, to: object) {
  const source = sources.get(from);
  if (source) sources.set(to, source);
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
  if (content && spans.length) {
    sources.set(body, {
      spans,
      without(excluded) {
        const kept = new Map(names);
        for (const id of excluded) kept.delete(id);
        return prosemirrorToSceneText(doc, kept);
      },
    });
  }
  return body;
}

/** 元の切れ目を、除外した言及の長さだけずらす。言及の途中で切れた場合も同じ。 */
export function bodyRange(
  body: Body,
  start: number,
  end: number,
  suffix = "",
): Body {
  if (!start && end === body.content.length && !suffix) return body;
  const result = { content: body.content.slice(start, end) + suffix };
  const source = sources.get(body);
  if (!source || end <= start) return result;
  const spans = source.spans
    .filter((span) => span.end > start && span.start < end)
    .map((span) => ({
      id: span.id,
      start: Math.max(start, span.start) - start,
      end: Math.min(end, span.end) - start,
    }));
  if (spans.length)
    sources.set(result, {
      spans,
      without(excluded) {
        const offset = (at: number) =>
          source.spans.reduce(
            (pos, span) =>
              excluded.has(span.id)
                ? pos - Math.max(0, Math.min(at, span.end) - span.start)
                : pos,
            at,
          );
        return (
          source.without(excluded).slice(offset(start), offset(end)) + suffix
        );
      },
    });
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

/** 集約の見出しと並び順を固定し、それぞれの doc の位置を結合後の位置に写す。 */
export function joinBodies(parts: (string | Body)[], separator = ""): Body {
  const spans: Span[] = [];
  let content = "";
  for (const [index, part] of parts.entries()) {
    if (index) content += separator;
    if (typeof part === "string") content += part;
    else {
      for (const { id, start, end } of sources.get(part)?.spans ?? [])
        spans.push({
          id,
          start: start + content.length,
          end: end + content.length,
        });
      content += part.content;
    }
  }
  const body = { content };
  if (spans.length)
    sources.set(body, {
      spans,
      without: (excluded) =>
        parts
          .map((part) =>
            typeof part === "string" ? part : bodyWithout(part, excluded),
          )
          .join(separator),
    });
  return body;
}

export function bodyWithout(body: Body, excluded: ReadonlySet<string>) {
  const source = sources.get(body);
  return source?.spans.some(({ id }) => excluded.has(id))
    ? source.without(excluded)
    : body.content;
}

export function bodyIds(body: Body) {
  return sources.get(body)?.spans.map(({ id }) => id) ?? [];
}
