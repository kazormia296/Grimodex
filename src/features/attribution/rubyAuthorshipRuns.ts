import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { readRubyAuthorship } from "@/../electron/shared/rubyAuthorship";
import type { AuthorshipAttributes } from "./AuthorshipMark";

export interface AuthorshipRun {
  length: number;
  attrs: AuthorshipAttributes | null;
}

/**
 * ルビの親文字の、文字ごとの印（同じ印が続く区間の並び）。控えが使えない時は、ルビ自身の
 * 1 つの印を親文字の全部に使う。親文字が空なら空の並び。
 */
export function rubyAuthorshipRuns(node: ProseMirrorNode): AuthorshipRun[] {
  const base = String(node.attrs.base ?? "");
  if (!base) return [];
  const mark = node.marks.find((m) => m.type.name === "authorship");
  const attrs = mark ? (mark.attrs as AuthorshipAttributes) : null;
  const kept = readRubyAuthorship(
    base,
    node.attrs.baseAuthorship,
    attrs ? { ...attrs } : null,
  );
  return (kept as AuthorshipRun[] | null) ?? [{ length: base.length, attrs }];
}
