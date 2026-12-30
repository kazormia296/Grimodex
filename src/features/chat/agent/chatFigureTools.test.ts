import { beforeEach, expect, it, vi } from "vitest";
import { createFigureTurn } from "@/../electron/shared/chatDisplayTurn";
import { FIGURE_SHOWN } from "@/../electron/shared/chatFigureTool";
import { showFigureTool, showPageTool } from "./chatFigureTools";
import { AGENT_TOOLS, getResearchSubagentTools } from "./toolDefinitions";
import { createMastraUiToolDefinitions } from "@/../electron/shared/mastraUiToolDefinitions";
import { HERMES_ALLOWED_TOOL_NAMES } from "./toolManifest";

const mocks = vi.hoisted(() => ({
  closed: vi.fn(),
  hidden: vi.fn(),
  where: vi.fn(),
  revision: vi.fn(),
}));
vi.mock("@/../electron/shared/chatPageAvailability", () => ({
  CHAT_PAGES_OPEN: true,
}));
vi.mock("@/../electron/shared/chatFigureAvailability", () => ({
  CHAT_FIGURES_OPEN: true,
}));
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: mocks.where }) }) },
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getLoadedProjectId: () => "work",
  getProjectRevision: mocks.revision,
}));
vi.mock("@/features/codex/context/codexHiddenAnyPhase", () => ({
  listCodexIdsClosedForAiWithoutScene: mocks.closed,
}));
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  listCodexIdsHiddenFromAi: mocks.hidden,
}));
vi.mock("../contextBuilder", () => ({ countTokens: (s: string) => s.length }));

const edge = { from: "a", to: "b", direction: "forward", label: "師" };
const args = {
  title: "図",
  nodes: [
    { key: "a", name: "仮名", id: "a" },
    { key: "b", name: "案" },
  ],
  edges: [edge, edge],
};
const scope = { projectId: "work", currentSceneId: "scene" };
beforeEach(() => {
  mocks.closed.mockResolvedValue(new Set());
  mocks.hidden.mockResolvedValue(new Set());
  mocks.revision.mockReturnValue(1);
  mocks.where.mockReset().mockResolvedValue([{ id: "a", name: "作品の名前" }]);
});

it("ページの定義は両経路で同じ。Hermes と子には渡さない", () => {
  const tool = AGENT_TOOLS.find((t) => t.name === "show_page");
  expect(tool?.inputSchema).toMatchObject({
    required: ["title", "summary", "html", "refs"],
    properties: { html: { maxLength: 60000 }, summary: { maxLength: 200 } },
  });
  expect(createMastraUiToolDefinitions()).toContainEqual(tool);
  expect(HERMES_ALLOWED_TOOL_NAMES).not.toContain("show_page");
  expect(getResearchSubagentTools().map((t) => t.name)).not.toContain(
    "show_page",
  );
});

it("ページは項目と場面の順序を保ち、参照不可の理由や値を返さない", async () => {
  const input = {
    title: "題",
    html: '<p data-gdx-ref="scene:2">文</p>',
    summary: "概要",
    refs: [
      { kind: "codex", id: "a" },
      { kind: "scene", id: "s" },
    ],
  };
  const show = () => showPageTool(input, scope);
  mocks.where
    .mockResolvedValueOnce([{ id: "a" }])
    .mockResolvedValueOnce([{ id: "s" }]);
  const { page, content } = await show();
  expect(page).toEqual({ ...input, version: 1, kind: "html" });
  expect(content).toEqual({ shown: true, fixes: [] });
  expect(mocks.hidden).toHaveBeenCalledWith({
    projectId: "work",
    sceneId: "scene",
    entryIds: ["a"],
  });
  mocks.where.mockResolvedValue([]);
  const missing = await show();
  expect(missing.error).toBeTruthy();
  expect(missing.page).toBeUndefined();
  expect(await showPageTool(input, { ...scope, projectId: "other" })).toEqual(
    missing,
  );
  mocks.where.mockResolvedValue([{ id: "a" }]);
  expect(await show()).toEqual(missing);
  mocks.where
    .mockResolvedValueOnce([{ id: "a" }])
    .mockResolvedValueOnce([{ id: "s" }]);
  mocks.revision.mockReturnValueOnce(0);
  expect(await show()).toEqual(missing);
  for (const check of [mocks.closed, mocks.hidden]) {
    mocks.where
      .mockResolvedValueOnce([{ id: "a" }])
      .mockResolvedValueOnce([{ id: "s" }]);
    check.mockResolvedValueOnce(new Set(["a"]));
    expect(await show()).toEqual(missing);
  }
  mocks.where.mockRejectedValueOnce(new Error("private"));
  expect(await show()).toEqual(missing);
});

it("開いた定義は両経路で同一で Hermes と子には渡さない", () => {
  const figure = AGENT_TOOLS.find((t) => t.name === "show_figure");
  expect(figure).toMatchObject({
    inputSchema: {
      properties: {
        title: { maxLength: 60 },
        nodes: { maxItems: 40 },
        edges: { maxItems: 60 },
        note: { maxLength: 200 },
      },
    },
  });
  expect(createMastraUiToolDefinitions()).toContainEqual(figure);
  expect(HERMES_ALLOWED_TOOL_NAMES).not.toContain("show_figure");
  expect(getResearchSubagentTools().map((tool) => tool.name)).not.toContain(
    "show_figure",
  );
});

it("作品内の名前と修正後の線を記録し、モデルには成否と修正だけを返す", async () => {
  const { figure, ...reply } = await showFigureTool(args, scope);
  expect(figure?.nodes[0]).toEqual({
    key: "a",
    name: "作品の名前",
    codexId: "a",
  });
  expect(figure?.edges).toEqual([edge]);
  expect(reply.content).toEqual({
    shown: true,
    fixes: ["重複した線をまとめました。"],
  });
  expect(JSON.stringify(reply)).not.toContain("作品の名前");
  expect(mocks.closed).toHaveBeenCalledWith({
    projectId: "work",
    entryIds: ["a"],
  });
  expect(mocks.hidden).toHaveBeenCalledWith({
    projectId: "work",
    sceneId: "scene",
    entryIds: ["a"],
  });
});

it("成功後は同じ返事と再開後に二枚目を解決しない", async () => {
  const run = createFigureTurn();
  const execute = vi.fn(() => showFigureTool(args, scope));
  const first = await run("1", execute);
  expect(first).toHaveProperty("figure");
  if (!("figure" in first)) throw new Error("図がありません");
  const resumed = createFigureTurn([
    { name: first.name, resultSummary: first.summary, figure: first.figure },
  ]);
  for (const attempt of [run, resumed]) {
    expect(await attempt("2", execute)).toMatchObject({
      error: expect.stringContaining("Only one"),
    });
  }
  expect(execute).toHaveBeenCalledOnce();
});

it.each([undefined, {}])(
  "再開時に表示できる図がなければ作り直せる: %j",
  async (figure) => {
    const name = "show_figure";
    const resumed = createFigureTurn([
      { name, resultSummary: "invalid" },
      { name, resultSummary: FIGURE_SHOWN, figure },
    ]);
    const execute = vi.fn(() => showFigureTool(args, scope));
    expect(await resumed("3", execute)).toHaveProperty("figure");
    expect(await resumed("4", execute)).toMatchObject({
      error: expect.stringContaining("Only one"),
    });
    expect(execute).toHaveBeenCalledOnce();
  },
);

it("不在、別作品、除外、判定不能、切替の答えが同じ", async () => {
  mocks.where.mockResolvedValueOnce([]);
  const missing = await showFigureTool(args, scope);
  expect(missing.error).toBeTruthy();
  expect(missing.figure).toBeUndefined();
  expect(await showFigureTool(args, { ...scope, projectId: "other" })).toEqual(
    missing,
  );
  for (const check of [mocks.closed, mocks.hidden]) {
    check.mockResolvedValueOnce(new Set(["a"]));
    expect(await showFigureTool(args, scope)).toEqual(missing);
  }
  mocks.closed.mockRejectedValueOnce(new Error("private"));
  expect(await showFigureTool(args, scope)).toEqual(missing);
  mocks.revision.mockReturnValueOnce(0);
  expect(await showFigureTool(args, scope)).toEqual(missing);
});
