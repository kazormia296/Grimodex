// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";

vi.mock(
  "@/features/editor/document/readStoredBody",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/editor/document/readStoredBody")
    >()),
    readStoredBody: () => {
      throw new Error("読めない本文");
    },
  }),
);

import { installSnippetBodyReader, snippetBodyText } from "./snippetBodyText";
import {
  readSnippetBodyForAi,
  readSnippetMentionIdsForAi,
} from "./snippetBodyReader";

it("読み手の例外時は AI には保存文を渡さない", () => {
  installSnippetBodyReader();
  expect(readSnippetBodyForAi("<p>本文</p>", new Map())).toBe("");
  expect(readSnippetMentionIdsForAi("<p>本文</p>")).toEqual([]);
});

describe("snippetBodyText", () => {
  it("読み手が例外を出しても、生の本文を返して退避を落とさない", () => {
    expect(snippetBodyText("<p>本文</p>")).toBe("<p>本文</p>");
    expect(snippetBodyText("   ")).toBe("");
  });
});
