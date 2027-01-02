import type { JSONContent } from "@tiptap/core";
import { tiptapContentFromDb } from "@/lib/tiptapContent";

export function hasSceneDeleteContent(
  charCount: number,
  synopsis: string | null | undefined,
  placedBeatPreview: string | null | undefined,
): boolean {
  const placed = placedBeatPreview?.trim();
  return charCount > 0 || !!synopsis || (!!placed && placed !== "[]");
}

function hasTextOrRuby(node: JSONContent): boolean {
  if (!node?.type) return true;
  if (node.type === "text") return node.text !== "";
  if (node.type === "ruby") return node.attrs?.base !== "";
  return (
    node.content !== undefined &&
    (!Array.isArray(node.content) || node.content.some(hasTextOrRuby))
  );
}

/** 削除時だけ親文字も見る。行の欠落や、読めない本文は空とみなさない。 */
export function hasStoredDeleteContent(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  const doc = tiptapContentFromDb(raw);
  if (typeof doc === "string") return doc !== "";
  return doc.type !== "doc" || hasTextOrRuby(doc);
}
