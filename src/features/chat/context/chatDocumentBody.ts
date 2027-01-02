import { prosemirrorToSceneText } from "@/lib/prosemirror";
import { bodyWithSpans, type Body, type Span } from "./chatBodySources";

// 位置の操作（chatBodySources）は起動時に読むため、平文化だけを分ける。
export function documentBody<T extends object>(
  fields: T,
  doc: string,
  names: ReadonlyMap<string, string>,
): T & Body {
  const spans: Span[] = [];
  const content = prosemirrorToSceneText(doc, names, (id, start) => {
    spans.push({ id, start, end: start + 1 + names.get(id)!.length });
  });
  return bodyWithSpans(fields, content, spans);
}
