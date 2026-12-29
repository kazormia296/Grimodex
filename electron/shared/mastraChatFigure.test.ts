import { expect, it, vi } from "vitest";
import { CHAT_FIGURE_FIXES } from "./chatFigure.js";
import {
  parseMastraAgentTurnAnswerRequest,
  parseMastraAgentTurnQuestionPayload,
} from "./mastraAgentTurnWire.js";

vi.mock("./chatFigureAvailability.js", () => ({ CHAT_FIGURES_OPEN: true }));
const requestId = "0f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a";
const nodes = Array.from({ length: 40 }, (_, n) => ({
  key: String(n),
  name: "人".repeat(100),
  id: `entry-${n}`,
}));
const edges = Array.from({ length: 60 }, (_, n) => ({
  from: "0",
  to: "1",
  label: String(n),
  direction: "none",
}));
const args = { title: "図", nodes, edges };
const question = (
  overrides: object,
  toolName = "show_figure",
  timeout = 10000,
) =>
  parseMastraAgentTurnQuestionPayload({
    turnId: "8f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a",
    requestId,
    toolName,
    toolCallId: "call",
    args: overrides,
    deadlineAt: Date.now() + timeout,
  });

it("図だけ配列 40/60 と長い ID・合計を許し、10 秒のまま", () => {
  const long = (size: number) => ({
    ...args,
    nodes: nodes.map((node, n) => ({
      ...node,
      id: n < 3 ? "x".repeat(size) : node.id,
    })),
  });
  expect(question(long(6000)).ok).toBe(true);
  expect(question(long(8193)).ok).toBe(false);
  expect(
    question({
      ...args,
      nodes: nodes.map((node) => ({ ...node, id: "x".repeat(2000) })),
    }).ok,
  ).toBe(false);
  expect(question({ ...args, nodes: [...nodes, nodes[0]] }).ok).toBe(false);
  expect(question({ ...args, edges: [...edges, edges[0]] }).ok).toBe(false);
  expect(question(args, "show_figure", 11000).ok).toBe(false);
  expect(
    question(
      { questions: Array(21).fill({ kind: "text", question: "?" }) },
      "ask_user",
    ).ok,
  ).toBe(false);
  expect(
    question(
      { questions: [{ kind: "text", question: "x".repeat(4001) }] },
      "ask_user",
    ).ok,
  ).toBe(false);
  expect(
    question(
      {
        questions: Array(5).fill({ kind: "text", question: "x".repeat(4000) }),
      },
      "ask_user",
    ).ok,
  ).toBe(false);
});

it("検査済みの図だけを成功した show_figure の欄に通す", () => {
  const figure = {
    ...args,
    version: 1,
    kind: "relation",
    note: null,
    nodes: nodes.map(({ id, ...node }) => ({ ...node, codexId: id })),
  };
  const answer = (fields: object) =>
    parseMastraAgentTurnAnswerRequest({
      requestId,
      result: {
        toolCallId: "call",
        name: "show_figure",
        content: { shown: true, fixes: [] },
        summary: "shown",
        tokensUsed: 1,
        figure,
        ...fields,
      },
    });
  expect(answer({}).ok).toBe(true);
  expect(
    answer({ figure: { ...figure, edges: [edges[0], edges[0]] } }).ok,
  ).toBe(false);
  expect(answer({ name: "get_ui_state" }).ok).toBe(false);
  expect(answer({ content: { shown: true, fixes: [], figure } }).ok).toBe(
    false,
  );
  const { noteLineBreaks: note, duplicateEdges: edge } = CHAT_FIGURE_FIXES;
  const accepts = (fixes: unknown[]) =>
    answer({ content: { shown: true, fixes } }).ok;
  expect(accepts([edge])).toBe(true);
  expect(accepts([edge, note])).toBe(true);
  expect(accepts(["登録名"])).toBe(false);
  expect(accepts([note, "登録名"])).toBe(false);
  expect(accepts([note, note])).toBe(false);
  expect(accepts([edge, edge])).toBe(false);
  expect(answer({ error: "bad" }).ok).toBe(false);
  expect(answer({ figure: { ...figure, extra: "other" } }).ok).toBe(false);
});
