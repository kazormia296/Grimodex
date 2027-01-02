import { getSchema } from "@tiptap/core";
import { Node } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import { countJsonHtmlOrPlain } from "@/../electron/shared/authorshipCountHtml";
import { countSceneBodyCharsFromJson } from "@/features/editor/charCountForBody";
import { AuthorshipMark } from "./AuthorshipMark";
import { computeAttributionStats } from "./attributionStats";
import { countStoredAuthorship } from "./authorshipMarkCount";
import { RubyNode } from "../editor/RubyNode";

const t1 = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "前" },
        { type: "ruby", attrs: { base: "漢", annotation: "かん" } },
        {
          type: "text",
          text: "後",
          marks: [{ type: "authorship", attrs: { source: "ai", model: "m1" } }],
        },
      ],
    },
  ],
};
const t2 = {
  type: "doc",
  content: [
    { type: "paragraph" },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "a" },
        { type: "hardBreak" },
        { type: "text", text: "bc" },
      ],
    },
  ],
};
const t4 = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        {
          type: "text",
          text: "h",
          marks: [{ type: "authorship", attrs: { source: "human" } }],
        },
        { type: "text", text: "n", marks: [{ type: "authorship" }] },
        {
          type: "text",
          text: "u",
          marks: [{ type: "authorship", attrs: { source: "unknown" } }],
        },
        {
          type: "text",
          text: "x",
          marks: [{ type: "authorship", attrs: { source: "bogus" } }],
        },
        {
          type: "text",
          text: "a",
          marks: [{ type: "authorship", attrs: { source: "ai", model: "" } }],
        },
        {
          type: "text",
          text: "b",
          marks: [{ type: "authorship", attrs: { source: "ai" } }],
        },
      ],
    },
  ],
};
const json = (doc: unknown) => JSON.stringify(doc);
const count = (value: string | null | undefined, allowHtml = false) =>
  countStoredAuthorship(value, { allowHtml });

describe("countStoredAuthorship", () => {
  it("T1 counts the ruby base and matches body length", () => {
    expect(count(json(t1))).toMatchObject({
      total: 3,
      unmarked: 2,
      ai: 1,
      aiByModel: { m1: 1 },
    });
    expect(countSceneBodyCharsFromJson(t1)).toBe(3);
  });
  it("T2 ignores empty paragraphs and hardBreak", () => {
    expect(count(json(t2))).toMatchObject({ total: 3, unmarked: 3 });
  });
  it("T3 takes the first authorship mark", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "abc",
              marks: [
                { type: "authorship", attrs: { source: "ai", model: "m1" } },
                { type: "authorship", attrs: { source: "human" } },
              ],
            },
          ],
        },
      ],
    };
    expect(count(json(doc))).toMatchObject({
      total: 3,
      ai: 3,
      human: 0,
      aiByModel: { m1: 3 },
    });
  });
  it("T4 classifies sources and missing models", () => {
    expect(count(json(t4))).toMatchObject({
      total: 6,
      human: 2,
      unknown: 1,
      unmarked: 1,
      ai: 2,
      aiByModel: { __unknown_model__: 2 },
    });
  });
  it("T5 excludes sceneBeat descendants", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          content: [
            {
              type: "text",
              text: "予告",
              marks: [
                { type: "authorship", attrs: { source: "ai", model: "m1" } },
              ],
            },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "本文" }] },
      ],
    };
    expect(count(json(doc))).toMatchObject({ total: 2, ai: 0, unmarked: 2 });
  });
  it("T6 counts generated prose and code block text", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "generatedProseBlock",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: "生成",
                  marks: [
                    {
                      type: "authorship",
                      attrs: { source: "ai", model: "m2" },
                    },
                  ],
                },
              ],
            },
          ],
        },
        { type: "codeBlock", content: [{ type: "text", text: "code" }] },
      ],
    };
    expect(count(json(doc))).toMatchObject({
      total: 6,
      ai: 2,
      aiByModel: { m2: 2 },
      unmarked: 4,
    });
  });
  it("T7 parses HTML only when allowed", () => {
    const html = '<span data-authorship="ai" model="m1">文</span>';
    expect(count(html)).toMatchObject({
      total: html.length,
      unmarked: html.length,
      ai: 0,
    });
    expect(count(html, true)).toEqual({
      ...countJsonHtmlOrPlain(html),
      total: 1,
      humanRatio: 0,
      aiRatio: 1,
    });
  });
  it("T8 handles absent and malformed values", () => {
    for (const value of [null, undefined])
      expect(count(value)).toEqual({
        human: 0,
        ai: 0,
        unknown: 0,
        unmarked: 0,
        aiByModel: {},
        total: 0,
        humanRatio: 0,
        aiRatio: 0,
      });
    expect(count('{"type":"doc"')).toMatchObject({ total: 13, unmarked: 13 });
  });
  it("T9 calculates ratios and zero totals", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "a",
              marks: [{ type: "authorship", attrs: { source: "human" } }],
            },
            { type: "text", text: "bb" },
            {
              type: "text",
              text: "cccc",
              marks: [
                { type: "authorship", attrs: { source: "ai", model: "m" } },
              ],
            },
            {
              type: "text",
              text: "d",
              marks: [{ type: "authorship", attrs: { source: "unknown" } }],
            },
          ],
        },
      ],
    };
    expect(count(json(doc))).toMatchObject({
      total: 8,
      humanRatio: 0.375,
      aiRatio: 0.5,
    });
    expect(count('{"type":"doc","content":[]}')).toMatchObject({
      total: 0,
      humanRatio: 0,
      aiRatio: 0,
    });
  });
  it("T10 matches ProseMirror attribution stats", () => {
    const schema = getSchema([StarterKit, AuthorshipMark, RubyNode]);
    for (const doc of [t1, t2, t4]) {
      const pmDoc = Node.fromJSON(schema, doc);
      const expected = computeAttributionStats(pmDoc);
      const actual = count(json(doc));
      expect(actual).toMatchObject({
        human: expected.human,
        ai: expected.ai,
        unknown: expected.unknown,
        unmarked: expected.unmarked,
        total: expected.total,
      });
      expect(actual.aiByModel).toEqual(expected.modelBreakdown);
    }
  });
});
