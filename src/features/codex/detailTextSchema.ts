import { getSchema } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipCodeBlock } from "@/features/attribution/AuthorshipCodeBlock";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";

/** 詳細（独自項目）の文字欄の編集器が持つ拡張。 */
export const detailTextExtensions = () => [
  StarterKit.configure({ codeBlock: false }),
  AuthorshipCodeBlock,
  AuthorshipMark,
];

let schema: Schema | null = null;

export function getDetailTextSchema(): Schema {
  return (schema ??= getSchema(detailTextExtensions()));
}
