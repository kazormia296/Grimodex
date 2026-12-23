// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, it, expect, vi } from "vitest";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import * as phaseApi from "@/features/codex/phaseApi";
import { useCodexStore } from "@/features/codex/codexStore";
import type { CodexEntry } from "@/features/codex/api";
import * as mapApi from "@/features/map/mapApi";
import * as mapExport from "@/features/map/mapExport";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { buildMapJSON, buildMapSVG } from "@/features/map/mapExport";
import { buildMapNodesFromData } from "@/features/map/boardToReactFlow";
import { DEFAULT_SHOW } from "@/features/map/types";
import { assignBoardSlugs, serializeMapBoard } from "./mapSerializer";

describe("地図 JSON の本文", () => {
  beforeAll(installSnippetBodyReader);
  afterEach(() => vi.restoreAllMocks());

  const first = "長い本文".repeat(12);
  const position = { x: 1, y: 2 };
  const previewText = "先頭だけ…";

  function markedDoc() {
    const schema = centralSchema();
    const mark = schema.mark("authorship", {
      source: "ai",
      model: "MARK_MODEL",
      chatMessageId: "MARK_CHAT",
      traceId: "MARK_TRACE",
      timestamp: "MARK_TS",
    });
    return schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text(first, [mark])]),
      schema.node("paragraph", null, [schema.text("末尾", [mark])]),
    ]);
  }

  function stickyText(body: string) {
    const node = { id: "a", type: "sticky", position, data: { body } };
    return JSON.parse(buildMapJSON([node], [])).nodes[0].data.body;
  }

  it("mark の境で区切らず、段落・空行・hardBreak と字下げを残す", () => {
    const body = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph" },
        {
          type: "paragraph",
          attrs: { content: [{ type: "text", text: "属性" }] },
          content: [
            { type: "text", text: "　彼は" },
            {
              type: "text",
              marks: [{ type: "bold" }, { type: "authorship", text: "出典" }],
              text: "走った",
            },
            { type: "text", text: "。" },
            { type: "hardBreak" },
            { type: "text", text: "一  二" },
          ],
        },
        { type: "paragraph" },
        { type: "heading", content: [{ type: "text", text: "三　" }] },
        { type: "paragraph" },
      ],
    });
    expect(stickyText(body)).toBe("　彼は走った。\n一  二\n\n三　");
  });

  it("言及は @名前、ルビは親文字だけを出し、空の名前や親文字を id や読みで補わない", () => {
    const body = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "mention", attrs: { id: "cx-1", label: "花" } },
            { type: "text", text: "は" },
            { type: "ruby", attrs: { base: "海", annotation: "うみ" } },
            { type: "ruby", attrs: { annotation: "読み" } },
            { type: "mention", attrs: { id: "cx-2", label: "" } },
            { type: "mention", attrs: { id: "cx-3" } },
            { type: "mention", attrs: { id: "cx-4", label: "cx-4" } },
            { type: "text", text: "へ。" },
          ],
        },
      ],
    });
    expect(stickyText(body)).toBe("@花は海へ。");
  });

  it("doc と保存 HTML の言及は画面の現在名を使い、名前のない id を出さない", () => {
    const schema = centralSchema();
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.node("mention", { id: "cx-1", label: "旧名" }),
        schema.node("mention", { id: "cx-2" }),
        schema.node("ruby", { base: "月", annotation: "つき" }),
      ]),
    ]);
    const state = useCodexStore.getState();
    vi.spyOn(useCodexStore, "getState").mockReturnValue({
      ...state,
      entries: [{ id: "cx-1", name: "新名" } as CodexEntry],
    });
    expect(stickyText(JSON.stringify(doc))).toBe("@新名月");
    expect(stickyText(serializeSnippet(doc))).toBe("@新名月");
  });

  it("sceneBeat、入れ子の表の各セル、引用の段落を順に残す", () => {
    const text = (text: string) => ({ type: "text", text });
    const paragraph = (s: string) => ({
      type: "paragraph",
      content: [text(s)],
    });
    const body = JSON.stringify({
      type: "doc",
      content: [
        { type: "sceneBeat", content: [text("指"), text("示")] },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [paragraph("見出し")] },
                {
                  type: "tableCell",
                  content: [
                    paragraph("上"),
                    { type: "blockquote", content: [paragraph("下")] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(stickyText(body)).toBe("指示\n見出し\n上\n下");
  });

  it("深く入れ子になった未知の block からも文字を取り出す", () => {
    const body =
      '{"type":"doc","content":[' +
      '{"type":"futureBlock","content":['.repeat(20000) +
      '{"type":"text","text":"奥"}' +
      "]}".repeat(20001);
    expect(stickyText(body)).toBe("奥");
  });

  it.each([
    ["{}", ""],
    ['{"type":"doc","content":{}}', '{"type":"doc","content":{}}'],
    [
      '{"type":"doc","content":[{"type":"paragraph","text":"残す"}]}',
      '{"type":"doc","content":[{"type":"paragraph","text":"残す"}]}',
    ],
  ])("断片・付箋の既定値は空、壊れた doc は原文を出す: %s", (raw, expected) => {
    const nodes = [
      { id: "a", type: "snippet", position, data: { content: raw } },
      { id: "b", type: "sticky", position, data: { body: raw } },
    ];
    const output = JSON.parse(buildMapJSON(nodes, [])).nodes;
    expect([output[0].data.content, output[1].data.body]).toEqual([
      expected,
      expected,
    ]);
  });

  it("平文は改行・字下げごとそのまま出す", () => {
    expect(stickyText("\r\n　先頭　\r\n")).toBe("\r\n　先頭　\r\n");
  });

  it("断片と付箋は全文を出し、HTML と doc の段落の改行を残す", () => {
    const doc = markedDoc();
    const html = serializeSnippet(doc);
    expect(html).toContain('data-authorship="ai"');
    const body = JSON.stringify(doc);
    const nodes = [
      { id: "a", type: "snippet", position, data: { content: html } },
      { id: "b", type: "snippet", position, data: { content: body } },
      { id: "c", type: "sticky", position, data: { body, previewText } },
    ];
    const output = JSON.parse(buildMapJSON(nodes, [])).nodes;
    expect(output.map((n: { data: object }) => n.data)).toEqual([
      { content: `${first}\n末尾` },
      { content: `${first}\n末尾` },
      { body: `${first}\n末尾`, previewText },
    ]);
    expect(nodes[0].data.content).toBe(html);
    expect(nodes[2].data.body).toBe(body);
  });

  it("node と data の鍵、平文の断片、ノート、付箋の previewText は変えない", () => {
    const body = JSON.stringify(markedDoc());
    const nodes = [
      { id: "a", type: "snippet", position, data: { content: "hello" } },
      { id: "b", type: "note", position, data: { content: "<p>メモ</p>" } },
      { id: "c", type: "sticky", position, data: { body, previewText } },
    ];
    const keys = nodes.map((n) => Object.keys(n.data).sort());
    const output = JSON.parse(buildMapJSON(nodes, [])).nodes;
    for (const [index, node] of output.entries()) {
      expect(Object.keys(node).sort()).toEqual([
        "data",
        "height",
        "id",
        "type",
        "width",
        "x",
        "y",
      ]);
      expect(Object.keys(node.data).sort()).toEqual(keys[index]);
    }
    expect(output[0].data.content).toBe("hello");
    expect(output[1].data.content).toBe("<p>メモ</p>");
    expect(output[2].data.previewText).toBe(previewText);
    expect(output[2].data.body).toBe(`${first}\n末尾`);
  });

  it("ZIP の json も buildMapJSON と同じ付箋の本文になる", async () => {
    const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
    const stickies = [
      {
        id: "s",
        boardId: "b",
        title: null,
        body: JSON.stringify(markedDoc()),
        previewText,
        paletteId: "p",
        colorSlot: 0,
        aiBranchId: null,
        aiDerived: 0,
        sourceChatMessageId: null,
        ...dates,
      },
    ];
    vi.spyOn(mapApi, "listNodePositions").mockResolvedValue([]);
    vi.spyOn(mapApi, "listUserEdges").mockResolvedValue([]);
    vi.spyOn(mapApi, "listFrames").mockResolvedValue([]);
    vi.spyOn(mapApi, "listStickies").mockResolvedValue(stickies);
    vi.spyOn(mapApi, "listAiBranches").mockResolvedValue([]);
    vi.spyOn(phaseApi, "listPhasesByEntryIds").mockResolvedValue([]);
    vi.spyOn(mapExport, "svgToPngBlob").mockRejectedValue(
      new Error("no canvas"),
    );
    const input = { treeNodes: [], codexEntries: [], snippets: [] };
    const { json } = await serializeMapBoard({
      ...input,
      board: {
        id: "b",
        projectId: "p1",
        title: "地図",
        sortOrder: 0,
        mode: "free",
        viewportX: 0,
        viewportY: 0,
        viewportZoom: 1,
        showConfig: "{}",
        colorBy: "none",
        ...dates,
      },
    });
    const nodes = buildMapNodesFromData({
      ...input,
      positions: [],
      userEdges: [],
      frames: [],
      stickies,
      aiBranches: [],
      phasesByEntry: {},
      show: DEFAULT_SHOW,
    });
    expect(json).toBe(buildMapJSON(nodes, []));
    expect(JSON.parse(json).nodes[0].data.body).toBe(`${first}\n末尾`);
  });
});

describe("mapSerializer (pure export path)", () => {
  it("Codex ノードの概要を Map JSON に平文で出力する", () => {
    const nodes = buildMapNodesFromData({
      positions: [
        {
          id: "pos-1",
          boardId: "b1",
          nodeRefType: "codex",
          treeNodeId: null,
          codexEntryId: "entry-1",
          snippetId: null,
          stickyId: null,
          aiBranchId: null,
          x: 0,
          y: 0,
          pinned: 0,
          zIndex: 0,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      userEdges: [],
      treeNodes: [],
      codexEntries: [
        {
          id: "entry-1",
          name: "テスト項目",
          type: "character",
          summary: summaryDocFromPlain("テストの概要"),
        },
      ],
      snippets: [],
      stickies: [],
      aiBranches: [],
      frames: [],
      phasesByEntry: {},
      show: DEFAULT_SHOW,
    });

    expect(JSON.parse(buildMapJSON(nodes, [])).nodes).toMatchObject([
      { id: "codex:entry-1", data: { summary: "テストの概要" } },
    ]);
  });

  it("generates JSON and SVG from board nodes", () => {
    const nodes = buildMapNodesFromData({
      positions: [
        {
          id: "pos-1",
          boardId: "b1",
          nodeRefType: "scene",
          treeNodeId: "scene-1",
          codexEntryId: null,
          snippetId: null,
          stickyId: null,
          aiBranchId: null,
          x: 50,
          y: 80,
          pinned: 0,
          zIndex: 0,
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-01T00:00:00Z",
        },
      ],
      userEdges: [],
      treeNodes: [
        {
          id: "scene-1",
          nodeType: "scene",
          title: "Test Scene",
          synopsis: null,
          status: "draft",
        },
      ],
      codexEntries: [],
      snippets: [],
      stickies: [],
      aiBranches: [],
      frames: [],
      phasesByEntry: {},
      show: DEFAULT_SHOW,
    });

    const json = buildMapJSON(nodes, []);
    const parsed = JSON.parse(json);
    expect(parsed.nodes).toHaveLength(1);
    expect(parsed.nodes[0].id).toBe("scene:scene-1");

    const svg = buildMapSVG(nodes, []);
    expect(svg).toContain("<svg");
    expect(svg).toContain("Test Scene");
  });
});

describe("assignBoardSlugs", () => {
  it("disambiguates duplicate titles so archive paths do not collide", () => {
    // Regression: each serializeMapBoard call previously held its own
    // `used` Set, so two boards titled "Plot" both resolved to maps/Plot
    // and the second silently overwrote the first when the zip was keyed
    // by path.
    const result = assignBoardSlugs([
      { id: "a", title: "Plot" },
      { id: "b", title: "Plot" },
      { id: "c", title: "Other" },
      { id: "d", title: "Plot" },
    ]);
    expect(result.map((r) => r.slug)).toEqual([
      "Plot",
      "Plot-2",
      "Other",
      "Plot-3",
    ]);
    expect(result.map((r) => r.board.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("uses a fallback slug for empty/null titles and dedupes those too", () => {
    const result = assignBoardSlugs([
      { id: "a", title: null },
      { id: "b", title: "" },
      { id: "c", title: null },
    ]);
    expect(result.map((r) => r.slug)).toEqual(["board", "board-2", "board-3"]);
  });

  it("returns an empty list for empty input", () => {
    expect(assignBoardSlugs([])).toEqual([]);
  });
});
