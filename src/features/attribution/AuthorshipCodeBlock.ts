import { CodeBlock } from "@tiptap/extension-code-block";

// marks: "" のままではコード内の AI の出典が失われる（docs/plans/authorship-single-source.md §3・§12）。
export const AuthorshipCodeBlock = CodeBlock.extend({ marks: "authorship" });
