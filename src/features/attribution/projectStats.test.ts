// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const { dbSelectMock } = vi.hoisted(() => ({ dbSelectMock: vi.fn() }));

vi.mock("@/db/client", () => ({
  db: {
    select: dbSelectMock,
  },
}));

import { getSchema, Node } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { RubyNode } from "@/features/editor/RubyNode";
import { SceneBeatNode } from "@/features/editor/SceneBeatNode";
import { SceneBreakNode } from "@/features/editor/SceneBreakNode";
import { StoredImage } from "@/features/editor/storedNodeClipboard";
import { loadProjectAttributionStats } from "./projectStats";
import { sceneBeatRanges } from "./sceneBeatRanges";

type SpanRow = {
  nodeId: string | null;
  fromPos: number;
  toPos: number;
  source: string;
  model?: string | null;
};

type NodeCharRow = { id: string; charCount: number; content?: string };

function setupDb(spanRows: SpanRow[], nodeRows: NodeCharRow[]): void {
  dbSelectMock.mockImplementation((fields?: unknown) => {
    const isCharCountQuery = fields != null && typeof fields === "object";
    return {
      from: () => ({
        where: () => Promise.resolve(isCharCountQuery ? nodeRows : spanRows),
      }),
    };
  });
}

function span(
  nodeId: string,
  fromPos: number,
  toPos: number,
  source: string,
  model?: string,
): SpanRow {
  return { nodeId, fromPos, toPos, source, model };
}

describe("loadProjectAttributionStats", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses char_count as total when there are no spans", async () => {
    setupDb([], [{ id: "s1", charCount: 1000 }]);

    const result = await loadProjectAttributionStats(["s1"]);

    expect(result.s1).toEqual({
      human: 1000,
      ai: 0,
      unknown: 0,
      unmarked: 0,
      total: 1000,
      modelBreakdown: {},
    });
  });

  it("derives human from total minus ai and unknown spans", async () => {
    setupDb(
      [span("s1", 0, 200, "ai", "gpt-4"), span("s1", 200, 250, "unknown")],
      [{ id: "s1", charCount: 1000 }],
    );

    const result = await loadProjectAttributionStats(["s1"]);

    expect(result.s1).toEqual({
      human: 750,
      ai: 200,
      unknown: 50,
      unmarked: 0,
      total: 1000,
      modelBreakdown: { "gpt-4": 200 },
    });
  });

  it("excludes saved authorship spans inside sceneBeat from every bucket", async () => {
    const content = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "BODY" }] },
        { type: "sceneBeat", content: [{ type: "text", text: "AIU" }] },
      ],
    });
    setupDb(
      [
        span("s1", 1, 5, "ai", "gpt-4"),
        span("s1", 7, 8, "ai", "gpt-4"),
        span("s1", 8, 9, "unknown"),
        span("s1", 9, 10, "human"),
      ],
      [{ id: "s1", charCount: 4, content }],
    );

    const result = await loadProjectAttributionStats(["s1"]);

    expect(result.s1).toEqual({
      human: 0,
      ai: 4,
      unknown: 0,
      unmarked: 0,
      total: 4,
      modelBreakdown: { "gpt-4": 4 },
    });
  });

  it("leaves total untouched when ai+unknown fit within char_count", async () => {
    setupDb([span("s1", 0, 200, "ai")], [{ id: "s1", charCount: 1000 }]);

    const result = await loadProjectAttributionStats(["s1"]);

    expect(result.s1?.total).toBe(1000);
    expect(result.s1?.ai).toBe(200);
    expect(result.s1?.human).toBe(800);
  });

  it("returns separate stats per scene", async () => {
    setupDb(
      [span("s1", 0, 100, "ai"), span("s2", 0, 50, "unknown")],
      [
        { id: "s1", charCount: 500 },
        { id: "s2", charCount: 300 },
      ],
    );

    const result = await loadProjectAttributionStats(["s1", "s2"]);

    expect(result.s1).toMatchObject({
      total: 500,
      ai: 100,
      unknown: 0,
      human: 400,
    });
    expect(result.s2).toMatchObject({
      total: 300,
      ai: 0,
      unknown: 50,
      human: 250,
    });
  });

  it("uses real ProseMirror positions to exclude beats after atoms and empty beats", async () => {
    const Mention = Node.create({
      name: "mention",
      inline: true,
      group: "inline",
      atom: true,
      addAttributes: () => ({ id: { default: null } }),
      parseHTML: () => [],
      renderHTML: () => ["span", 0],
    });
    const schema = getSchema([
      StarterKit,
      RubyNode,
      SceneBeatNode,
      SceneBreakNode,
      Mention,
    ]);
    const text = (value: string) => schema.text(value);
    const paragraph = (...children: ReturnType<typeof text>[]) =>
      schema.nodes.paragraph.create(null, children);
    const document = schema.nodes.doc.create(null, [
      paragraph(
        text("a"),
        schema.nodes.ruby.create({ base: "漢", annotation: "かん" }),
        text("b"),
      ),
      schema.nodes.sceneBeat.create(null, [
        schema.nodes.mention.create({ id: "entry" }),
        text("AI"),
      ]),
      schema.nodes.sceneBreak.create(),
      schema.nodes.sceneBeat.create(null, [text("X")]),
      schema.nodes.sceneBeat.create(),
      paragraph(text("z")),
    ]);
    const beatRanges: Array<[number, number]> = [];
    const aiSpans: SpanRow[] = [];
    document.descendants((node, pos, parent) => {
      if (node.type.name === "sceneBeat") {
        beatRanges.push([pos + 1, pos + node.nodeSize - 1]);
      }
      if (node.isText && parent?.type.name === "sceneBeat") {
        aiSpans.push(span("s1", pos, pos + node.nodeSize, "ai"));
      }
    });
    const content = JSON.stringify(document.toJSON());
    const counted = 3;
    setupDb(aiSpans, [{ id: "s1", charCount: counted, content }]);

    const result = await loadProjectAttributionStats(["s1"]);

    expect(beatRanges).toHaveLength(3);
    expect(sceneBeatRanges(content)).toEqual(beatRanges);
    expect(result.s1?.ai).toBe(0);
    expect(result.s1?.total).toBe(counted);
  });

  it("matches ProseMirror positions around empty beats and inline images", () => {
    const schema = getSchema([
      StarterKit,
      SceneBeatNode,
      SceneBreakNode,
      StoredImage,
    ]);
    const text = (value: string) => schema.text(value);
    const paragraph = (value: string) =>
      schema.nodes.paragraph.create(null, text(value));
    const emptyBeat = () => schema.nodes.sceneBeat.create();
    const aiBeat = () => schema.nodes.sceneBeat.create(null, text("AI"));
    const cases = [
      [emptyBeat(), paragraph("AI"), aiBeat()],
      [emptyBeat(), emptyBeat(), paragraph("AI"), aiBeat()],
      [
        schema.nodes.paragraph.create(null, [
          schema.nodes.image.create({ src: "stored" }),
        ]),
        aiBeat(),
      ],
    ];

    for (const contentNodes of cases) {
      const document = schema.nodes.doc.create(null, contentNodes);
      const expected: Array<[number, number]> = [];
      document.descendants((node, pos) => {
        if (node.type.name === "sceneBeat") {
          expected.push([pos + 1, pos + node.nodeSize - 1]);
        }
      });
      const content = JSON.stringify(document.toJSON());
      expect(sceneBeatRanges(content)).toEqual(expected);
    }
  });

  it("returns empty map for empty scene id list", async () => {
    const result = await loadProjectAttributionStats([]);
    expect(result).toEqual({});
    expect(dbSelectMock).not.toHaveBeenCalled();
  });
});
