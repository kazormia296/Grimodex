import { describe, expect, it, vi } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { SceneBeatNode } from "./SceneBeatNode";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ForeshadowSetupMark } from "@/features/foreshadow/marks/ForeshadowSetupMark";
import {
  deriveSceneAiRatio,
  deriveSceneBodySnapshot,
} from "./sceneBodySnapshot";

function mark(name: string, attrs: Record<string, unknown>) {
  return { type: { name }, attrs };
}

function docWithForeshadowMarks(...marks: ReturnType<typeof mark>[]) {
  const text = {
    type: { name: "text" },
    isText: true,
    isInline: true,
    text: "abc",
    nodeSize: 3,
    marks,
  };
  return {
    descendants: (visit: (node: unknown, pos: number) => void) =>
      visit(text, 1),
    toJSON: () => ({ type: "doc" }),
    content: { size: 5 },
  } as unknown as ProseMirrorNode;
}

describe("deriveSceneBodySnapshot", () => {
  it("keeps legacy anchors without putting them in the base version table", () => {
    const doc = docWithForeshadowMarks(
      mark("foreshadowSetup", { setupId: "setup-1", foreshadowId: "fs-1" }),
      mark("foreshadowPayoff", { foreshadowId: "fs-2", baseVersion: null }),
    );

    const snapshot = deriveSceneBodySnapshot(doc, []);

    expect(snapshot.foreshadowSetups).toStrictEqual([
      { id: "setup-1", foreshadowId: "fs-1", fromPos: 1, toPos: 4 },
    ]);
    expect(snapshot.foreshadowPayoffs).toStrictEqual([
      { foreshadowId: "fs-2", fromPos: 1, toPos: 4 },
    ]);
    expect(snapshot.foreshadowBaseVersions).toEqual({});
  });

  it("joins a setup split by bold, but not by a line break", () => {
    const setup = {
      type: "foreshadowSetup",
      attrs: { setupId: "key", foreshadowId: "fs-1", baseVersion: 3 },
    };
    const doc = getSchema([StarterKit, ForeshadowSetupMark]).nodeFromJSON({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "銀", marks: [setup] },
            { type: "text", text: "の鍵", marks: [{ type: "bold" }, setup] },
            { type: "hardBreak" },
            { type: "text", text: "束", marks: [setup] },
          ],
        },
      ],
    });

    const { foreshadowSetups } = deriveSceneBodySnapshot(doc, []);

    expect(
      foreshadowSetups.map(({ fromPos, toPos }) => [fromPos, toPos]),
    ).toEqual([
      [1, 4],
      [5, 6],
    ]);
  });

  it.each(["2", -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects malformed anchor baseVersion %j",
    (baseVersion) => {
      for (const name of ["foreshadowSetup", "foreshadowPayoff"]) {
        const doc = docWithForeshadowMarks(
          mark(name, { setupId: "setup-1", foreshadowId: "fs-1", baseVersion }),
        );
        expect(() => deriveSceneBodySnapshot(doc, [])).toThrow("baseVersion");
      }
    },
  );

  it("derives all save metadata in one descendants traversal", () => {
    const sceneBeat = {
      type: { name: "sceneBeat" },
      attrs: { id: "beat-1", pov: "char-1" },
      isText: false,
      textContent: "Beat preview",
      marks: [],
    };
    const bodyText = {
      type: { name: "text" },
      attrs: {},
      isText: true,
      isInline: true,
      nodeSize: "本文".length,
      text: "本文",
      textContent: "本文",
      marks: [
        mark("authorship", {
          source: "human",
          model: null,
          timestamp: "2026-07-28T00:00:00.000Z",
        }),
        mark("foreshadowSetup", {
          setupId: "setup-1",
          foreshadowId: "fs-1",
          baseVersion: 4,
        }),
        mark("foreshadowPayoff", {
          foreshadowId: "fs-2",
          baseVersion: 9,
        }),
        mark("peAnnotation", { annotationId: "ann-1" }),
      ],
    };
    const mention = {
      type: { name: "mention" },
      attrs: { id: "char-1", role: "actor" },
      isText: false,
      textContent: "",
      marks: [],
    };
    const descendants = vi.fn(
      (
        callback: (
          node: unknown,
          pos: number,
          parent: unknown,
        ) => boolean | void,
      ) => {
        callback(sceneBeat, 0, null);
        callback(bodyText, 1, { type: { name: "paragraph" } });
        callback(mention, 4, sceneBeat);
      },
    );
    const toJSON = vi.fn(() => ({ type: "doc", content: [] }));
    const doc = {
      descendants,
      toJSON,
      content: { size: 8 },
    } as unknown as ProseMirrorNode;

    const snapshot = deriveSceneBodySnapshot(doc, []);

    expect(descendants).toHaveBeenCalledTimes(1);
    expect(toJSON).toHaveBeenCalledTimes(1);
    expect(snapshot.charCount).toBe(2);
    expect(snapshot.placedBeatPreview).toBe('["Beat preview"]');
    expect(snapshot.authorshipSpans).toEqual([
      expect.objectContaining({ fromPos: 1, toPos: 3, source: "human" }),
    ]);
    expect(snapshot.foreshadowSetups).toEqual([
      {
        id: "setup-1",
        foreshadowId: "fs-1",
        baseVersion: 4,
        fromPos: 1,
        toPos: 3,
      },
    ]);
    expect(snapshot.foreshadowPayoffs).toEqual([
      {
        foreshadowId: "fs-2",
        baseVersion: 9,
        fromPos: 1,
        toPos: 3,
      },
    ]);
    expect(snapshot.foreshadowBaseVersions).toEqual({
      "fs-1": 4,
      "fs-2": 9,
    });
    expect(snapshot.annotationAnchors).toEqual([
      {
        id: "ann-1",
        rangeStart: 1,
        rangeEnd: 3,
        textSnapshot: "本文",
      },
    ]);
    expect(snapshot.beatMentions).toEqual([
      { beatId: "beat-1", codexId: "char-1", role: "actor" },
    ]);
    expect(snapshot.beatPovOverrides).toEqual(["char-1"]);
  });

  it("keeps all authorship sources inside sceneBeat in saved spans", () => {
    const beat = { type: { name: "sceneBeat" }, attrs: {}, isText: false };
    const beatTexts = (["ai", "unknown", "human"] as const).map((source) => ({
      type: { name: "text" },
      isText: true,
      isInline: true,
      nodeSize: source.length,
      text: source,
      marks: [mark("authorship", { source })],
    }));
    const bodyText = {
      type: { name: "text" },
      isText: true,
      isInline: true,
      nodeSize: "本文".length,
      text: "本文",
      marks: [mark("authorship", { source: "ai" })],
    };
    const doc = {
      descendants: (
        callback: (node: unknown, pos: number, parent: unknown) => void,
      ) => {
        beatTexts.forEach((text, index) => callback(text, index + 1, beat));
        callback(bodyText, 10, { type: { name: "paragraph" } });
      },
      toJSON: () => ({ type: "doc" }),
      content: { size: 12 },
    } as unknown as ProseMirrorNode;

    const snapshot = deriveSceneBodySnapshot(doc, []);

    expect(snapshot.charCount).toBe(2);
    expect(snapshot.authorshipSpans).toEqual([
      expect.objectContaining({ fromPos: 1, toPos: 3, source: "ai" }),
      expect.objectContaining({ fromPos: 2, toPos: 9, source: "unknown" }),
      expect.objectContaining({ fromPos: 3, toPos: 8, source: "human" }),
      expect.objectContaining({ fromPos: 10, toPos: 12, source: "ai" }),
    ]);
  });

  it("skips sidecar extraction for file-backed scenes but keeps core metadata", () => {
    const text = {
      type: { name: "text" },
      attrs: {},
      isText: true,
      isInline: true,
      nodeSize: "abc".length,
      text: "abc",
      textContent: "abc",
      marks: [mark("authorship", { source: "ai" })],
    };
    const doc = {
      descendants: (
        callback: (
          node: unknown,
          pos: number,
          parent: unknown,
        ) => boolean | void,
      ) => callback(text, 1, { type: { name: "paragraph" } }),
      toJSON: () => ({ type: "doc" }),
      content: { size: 5 },
    } as unknown as ProseMirrorNode;

    const snapshot = deriveSceneBodySnapshot(doc, [], false);

    expect(snapshot.charCount).toBe(3);
    expect(snapshot.authorshipSpans).toEqual([]);
  });

  it("fills a legacy authorship mark's missing timestamp at save time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-28T12:34:56.000Z"));
    try {
      const text = {
        type: { name: "text" },
        attrs: {},
        isText: true,
        isInline: true,
        nodeSize: "legacy".length,
        text: "legacy",
        textContent: "legacy",
        marks: [mark("authorship", { source: "human", timestamp: null })],
      };
      const doc = {
        descendants: (
          callback: (
            node: unknown,
            pos: number,
            parent: unknown,
          ) => boolean | void,
        ) => callback(text, 1, { type: { name: "paragraph" } }),
        toJSON: () => ({ type: "doc" }),
        content: { size: 8 },
      } as unknown as ProseMirrorNode;

      expect(
        deriveSceneBodySnapshot(doc, []).authorshipSpans[0]?.timestamp,
      ).toBe("2026-07-28T12:34:56.000Z");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("deriveSceneAiRatio", () => {
  it("uses body char count as the denominator without re-reading the database", () => {
    expect(
      deriveSceneAiRatio({
        charCount: 100,
        contentJson: JSON.stringify({ type: "doc", content: [] }),
        authorshipSpans: [
          {
            fromPos: 1,
            toPos: 11,
            source: "ai",
            model: "model",
            timestamp: null,
            chatMsgId: null,
            traceId: null,
          },
        ],
      }),
    ).toBe(10);
  });

  it("keeps the ratio at or below 100 when sidecar text exceeds body char count", () => {
    expect(
      deriveSceneAiRatio({
        charCount: 100,
        contentJson: JSON.stringify({ type: "doc", content: [] }),
        authorshipSpans: [
          {
            fromPos: 1,
            toPos: 201,
            source: "ai",
            model: "model",
            timestamp: null,
            chatMsgId: null,
            traceId: null,
          },
          {
            fromPos: 201,
            toPos: 231,
            source: "unknown",
            model: null,
            timestamp: null,
            chatMsgId: null,
            traceId: null,
          },
        ],
      }),
    ).toBe(Math.round((200 / 230) * 100));
  });

  it("matches the read-after-save ratio when AI spans are inside a scene beat", () => {
    const schema = getSchema([StarterKit, SceneBeatNode]);
    const doc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, schema.text("BODY")),
      schema.nodes.sceneBeat.create(null, [schema.text("AI!")]),
    ]);
    const authorshipSpans: Array<{
      fromPos: number;
      toPos: number;
      source: "human" | "ai";
      model: string | null;
      timestamp: null;
      chatMsgId: null;
      traceId: null;
    }> = [];
    doc.descendants((node, pos, parent) => {
      if (node.isText && node.text) {
        authorshipSpans.push({
          fromPos: pos,
          toPos: pos + node.nodeSize,
          source: parent?.type.name === "sceneBeat" ? "ai" : "human",
          model: null,
          timestamp: null,
          chatMsgId: null,
          traceId: null,
        });
      }
    });

    expect(
      deriveSceneAiRatio({
        charCount: 4,
        contentJson: JSON.stringify(doc.toJSON()),
        authorshipSpans,
      }),
    ).toBe(0);
  });

  it("omits an empty scene and does not count unknown text as AI", () => {
    expect(
      deriveSceneAiRatio({
        charCount: 0,
        contentJson: JSON.stringify({ type: "doc", content: [] }),
        authorshipSpans: [],
      }),
    ).toBeUndefined();
    expect(
      deriveSceneAiRatio({
        charCount: 100,
        contentJson: JSON.stringify({ type: "doc", content: [] }),
        authorshipSpans: [
          {
            fromPos: 1,
            toPos: 51,
            source: "unknown",
            model: null,
            timestamp: null,
            chatMsgId: null,
            traceId: null,
          },
        ],
      }),
    ).toBe(0);
  });
});

describe("60 文字の境界にあるサロゲートペア", () => {
  it.each([
    ["59 字の後の補助漢字", `${"あ".repeat(59)}𠮷続き`, "あ".repeat(59)],
    ["60 字の通常の文字", "あ".repeat(60), "あ".repeat(60)],
  ])("配置済みビートの見出しを文字の境界で切る（%s）", (_, text, expected) => {
    const schema = getSchema([StarterKit, SceneBeatNode]);
    const doc = schema.nodes.doc.create(null, [
      schema.nodes.sceneBeat.create(null, [schema.text(text)]),
    ]);
    const snapshot = deriveSceneBodySnapshot(doc, []);
    const items: string[] = JSON.parse(snapshot.placedBeatPreview ?? "[]");

    expect(items).toEqual([expected]);
    expect(items[0]).not.toMatch(/[\uD800-\uDFFF]/u);
  });
});

describe("注釈の引用（段落をまたぐ）", () => {
  it("keeps the paragraph break in the saved quote of an annotation that crosses paragraphs", () => {
    const underline = [mark("peAnnotation", { annotationId: "ann-1" })];
    const para1 = {
      type: { name: "paragraph" },
      attrs: {},
      isText: false,
      textContent: "段",
      marks: [],
    };
    const para2 = {
      type: { name: "paragraph" },
      attrs: {},
      isText: false,
      textContent: "落",
      marks: [],
    };
    const first = {
      type: { name: "text" },
      attrs: {},
      isText: true,
      isInline: true,
      nodeSize: "段".length,
      text: "段",
      marks: underline,
    };
    const second = {
      type: { name: "text" },
      attrs: {},
      isText: true,
      isInline: true,
      nodeSize: "落".length,
      text: "落",
      marks: underline,
    };
    const doc = {
      descendants: (
        visit: (node: unknown, pos: number, parent: unknown) => boolean | void,
      ) => {
        visit(para1, 0, null);
        visit(first, 1, para1);
        visit(para2, 3, null);
        visit(second, 4, para2);
      },
      toJSON: () => ({ type: "doc" }),
      content: { size: 7 },
    } as unknown as ProseMirrorNode;

    const snapshot = deriveSceneBodySnapshot(doc, []);

    expect(snapshot.annotationAnchors).toEqual([
      { id: "ann-1", rangeStart: 1, rangeEnd: 5, textSnapshot: "段\n落" },
    ]);
  });
});
