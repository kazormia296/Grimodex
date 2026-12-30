import { expect, it, vi } from "vitest";
import { parseChatPageInput, parseStoredChatPage } from "./chatPage.js";
import { chatPageRef } from "./chatPageBridge.js";
import {
  parseMastraAgentTurnAnswerRequest,
  parseMastraAgentTurnQuestionPayload,
} from "./mastraAgentTurnWire.js";
import { chatToolRecordParams, createPageTurn } from "./chatDisplayTurn.js";
import { toolsForChatRoute } from "./chatFigureTool.js";
import { PAGE_SHOWN } from "./chatPageTool.js";

vi.mock("./chatPageAvailability.js", () => ({ CHAT_PAGES_OPEN: true }));
const args = {
  title: "頁",
  summary: "📝".repeat(200),
  html: "🌸".repeat(60000),
  refs: [
    { kind: "scene", id: "s" },
    { kind: "codex", id: "c" },
  ],
};
const page = { version: 1, kind: "html", ...args };
const requestId = "0f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a";
const question = (input: object, timeout = 10000, toolName = "show_page") =>
  parseMastraAgentTurnQuestionPayload({
    turnId: "8f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a",
    requestId,
    toolName,
    toolCallId: "call",
    args: input,
    deadlineAt: Date.now() + timeout,
  });

it("図と独立に native の対象提供元だけでページを宣言する", () => {
  const tools = [{ name: "show_page" }, { name: "show_figure" }];
  for (const provider of ["openai", "anthropic", "openrouter"]) {
    expect(
      toolsForChatRoute(tools, { provider, toolProtocol: "native" }),
    ).toEqual([tools[0]]);
    expect(
      toolsForChatRoute(tools, { provider, toolProtocol: "hermes" }),
    ).toEqual([]);
  }
  expect(
    toolsForChatRoute(tools, { provider: "ollama", toolProtocol: "native" }),
  ).toEqual([]);
});

it("参照は全種類を通した 1 始まりで、位置と種類を両方照合する", () => {
  const stored = parseStoredChatPage(page)!;
  expect(stored).toEqual(page);
  expect(chatPageRef(stored, "scene:1")).toEqual(args.refs[0]);
  expect(chatPageRef(stored, "codex:2")).toEqual(args.refs[1]);
  for (const ref of ["scene:0", "scene:01", "scene:2", "codex:3", "codex:c"]) {
    expect(chatPageRef(stored, ref)).toBeNull();
  }
});

it("入力・保存値・wire の上限は文字単位で、HTML 以外の枠と期限は変えない", () => {
  expect(parseChatPageInput(args)).toEqual({ ok: true, page, fixes: [] });
  expect(question(args).ok).toBe(true);
  expect(question(args, 11000).ok).toBe(false);
  expect(question({ query: args.html }, 10000, "get_app_help_index").ok).toBe(
    false,
  );
  for (const change of [
    { title: "\u202e" },
    { summary: args.summary + "a" },
    { html: args.html + "a" },
    { refs: [{ kind: "note", id: "a" }] },
    { refs: new Array(1) },
    { refs: [{ kind: "scene", id: "" }] },
    { refs: Array(41).fill(args.refs[0]) },
    { extra: "x" },
  ]) {
    expect(parseChatPageInput({ ...args, ...change }).ok).toBe(false);
    expect(parseStoredChatPage({ ...page, ...change })).toBeNull();
    expect(question({ ...args, ...change }).ok).toBe(false);
  }
  expect(parseStoredChatPage({ ...page, version: 2 })).toBeNull();
  const get = vi.fn(() => {
    throw new Error();
  });
  expect(
    parseStoredChatPage(Object.defineProperty({ ...page }, "html", { get })),
  ).toBeNull();
  expect(get).not.toHaveBeenCalled();
  expect(parseChatPageInput(new Proxy({}, { ownKeys: get })).ok).toBe(false);
});

it("改行は概要だけ直し、無効な題を記録に持ち込まない", () => {
  const html = "<p>一\n二</p>";
  expect(
    parseChatPageInput({ ...args, html, summary: "一\r\n二" }),
  ).toMatchObject({
    ok: true,
    page: { html, summary: "一 二" },
    fixes: ["Replaced summary line breaks with spaces."],
  });
  expect(parseStoredChatPage({ ...page, summary: "一\n二" })).toBeNull();
  expect(
    chatToolRecordParams("show_page", { ...args, title: "\u202e" }),
  ).toEqual({ kind: "html", title: "" });
});

it("再開時は成功したページと失敗回数を別々に確かめる", async () => {
  const name = "show_page";
  const failed = { name, resultSummary: "error", page };
  const execute = vi.fn(async () => ({ content: null, tokensUsed: 0 }));
  expect(await createPageTurn([failed])("a", execute)).toMatchObject({
    error: expect.stringContaining("answer in text"),
  });
  expect(await createPageTurn([failed, failed])("b", execute)).toMatchObject({
    error: expect.stringContaining("answer in text"),
  });
  expect(
    await createPageTurn([{ name, resultSummary: PAGE_SHOWN, page }])(
      "c",
      execute,
    ),
  ).toMatchObject({ error: expect.stringContaining("Only one") });
  expect(execute).toHaveBeenCalledOnce();
});

it("成功のページだけを記録欄に通し、モデル向けの答えを限定する", () => {
  const answer = (patch: object) =>
    parseMastraAgentTurnAnswerRequest({
      requestId,
      result: {
        toolCallId: "call",
        name: "show_page",
        content: { shown: true, fixes: [] },
        summary: "Page shown.",
        tokensUsed: 1,
        page,
        ...patch,
      },
    });
  expect(answer({}).ok).toBe(true);
  for (const patch of [
    { name: "get_ui_state" },
    { error: "error" },
    { page: { ...page, extra: 1 } },
    { content: { shown: true, fixes: ["private"] } },
    { content: { shown: true, fixes: [], page } },
  ])
    expect(answer(patch).ok).toBe(false);
});
