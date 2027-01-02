import { describe, expect, it, vi } from "vitest";
import { RESEARCH_SUBAGENT_TOOL } from "../../shared/researchToolDefinitions.js";
import {
  missingCodexExposure,
  restoreDurableMastraHistory,
  type SavedMastraStep,
} from "./durableMemoryHistory.js";

const scope = {
  projectId: "novel",
  chatSessionId: "chapter-chat",
  runId: "run",
  turnId: "turn",
};

const read = {
  toolCallId: "call-1",
  toolName: "get_scene",
  args: { second: 2, first: 1 },
  result: "The blue cup is on the table.",
  sourceBasis: [{ sourceKind: "tree_node", sourceId: "scene", version: "7" }],
} satisfies SavedMastraStep["calls"][number];

type Evaluate = Parameters<typeof restoreDurableMastraHistory>[0]["evaluate"];

const step = (
  stepNumber: number,
  calls: SavedMastraStep["calls"] = [read],
): SavedMastraStep => ({
  ...scope,
  stepNumber,
  sdkMessageId: "sdk-assistant",
  calls,
});

function restore(
  overrides: Partial<Parameters<typeof restoreDurableMastraHistory>[0]> = {},
) {
  return restoreDurableMastraHistory({
    scope,
    lastCompletedStep: 1,
    steps: [step(1)],
    toolNames: new Set(["get_scene", "create_snippet"]),
    signal: new AbortController().signal,
    evaluate: async () => "current",
    ...overrides,
  });
}

describe("Mastra completed-batch history", () => {
  it("preserves batch order, the keys of arguments, and failed tool results", async () => {
    const result = await restore({
      lastCompletedStep: 2,
      steps: [
        step(1),
        {
          ...step(2),
          calls: [
            {
              toolCallId: "call-2",
              toolName: "create_snippet",
              args: {},
              result: { type: "error-text", value: "missing scene" },
            },
          ],
        },
      ],
    });
    expect(result.priorToolUses.map(({ id }) => id)).toEqual([
      "call-1",
      "call-2",
    ]);
    expect(Object.keys(result.priorToolUses[0]!.input)).toEqual([
      "second",
      "first",
    ]);
    expect(result.messages[3]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-2",
          toolName: "create_snippet",
          output: { type: "error-text", value: "missing scene" },
        },
      ],
    });
  });

  it.each(["changed", "missing-basis"] as const)(
    "retains the pair and removes the old body (%s)",
    async (state) => {
      const { messages } = await restore({
        steps: [
          step(1, [
            state === "missing-basis" ? { ...read, sourceBasis: [] } : read,
          ]),
        ],
        evaluate: async () => (state === "changed" ? "changed" : "current"),
      });
      expect(messages[0]).toMatchObject({
        role: "assistant",
        content: [{ toolCallId: "call-1" }],
      });
      expect(messages[1]).toMatchObject({
        role: "tool",
        content: [
          {
            toolCallId: "call-1",
            output: { value: expect.stringContaining("source changed") },
          },
        ],
      });
      expect(JSON.stringify(messages)).not.toContain(read.result);
    },
  );

  it("版を返せない Codex の読みが一段でもあれば再開用の履歴を送らない", async () => {
    const send = vi.fn();
    const codex = { ...read, toolName: "get_codex_entry" };
    const replay = (call: SavedMastraStep["calls"][number]) =>
      restore({
        toolNames: new Set([read.toolName, codex.toolName]),
        lastCompletedStep: 3,
        steps: [step(1), step(2, [call]), step(3)],
      }).then(send);
    await expect(replay(codex)).rejects.toThrow(
      "MASTRA_MEMORY_REENTRY_UNVERIFIABLE",
    );
    await expect(replay({ ...codex, args: null })).rejects.toThrow(
      "MASTRA_MEMORY_REENTRY_HISTORY_INVALID",
    );
    expect(send).not.toHaveBeenCalled();
    // 露出なしとは違い、対象がないと分かった読みや失敗は再開を妨げない。
    await replay({ ...codex, exposure: [] });
    await replay({ ...codex, result: { type: "error-text", value: "error" } });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("調べ役の失敗は露出の欄が無ければ版が分からないとし、読みの失敗は数えない", () => {
    const failed = { type: "error-text", value: "failed" };
    expect(
      missingCodexExposure(RESEARCH_SUBAGENT_TOOL, failed, undefined),
    ).toBe(true);
    expect(missingCodexExposure(RESEARCH_SUBAGENT_TOOL, failed, [])).toBe(
      false,
    );
    expect(missingCodexExposure("search_codex", failed, undefined)).toBe(false);
  });

  it("版が分からない調べ役の結果が一つでもあれば再開用の履歴を送らない", async () => {
    const send = vi.fn();
    const research = {
      ...read,
      toolCallId: "research",
      toolName: RESEARCH_SUBAGENT_TOOL,
      args: { task: "lookup" },
      result: '{"findings":[],"toolCalls":0}',
    };
    const replay = (call: SavedMastraStep["calls"][number]) =>
      restore({
        toolNames: new Set([RESEARCH_SUBAGENT_TOOL]),
        lastCompletedStep: 1,
        steps: [step(1, [call])],
      }).then(send);
    // 露出の欄が無いのは、子の読みの版が一つでも分からない時。
    await expect(replay(research)).rejects.toThrow(
      "MASTRA_MEMORY_REENTRY_UNVERIFIABLE",
    );
    expect(send).not.toHaveBeenCalled();
    // 版が全部分かる時（空配列を含む）は再開できる。
    await replay({
      ...research,
      exposure: [
        {
          entryId: "entry",
          entryVersion: 7,
          released: false,
          appliedPhases: [],
        },
      ],
    });
    await replay({ ...research, exposure: [] });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("refuses the whole prefix when a source has become hidden", async () => {
    const evaluate = vi
      .fn<Evaluate>()
      .mockResolvedValueOnce("current")
      .mockResolvedValueOnce("hidden");
    await expect(
      restore({
        evaluate,
        lastCompletedStep: 2,
        steps: [step(1), step(2, [{ ...read, toolCallId: "call-2" }])],
      }),
    ).rejects.toThrow("MASTRA_MEMORY_REENTRY_HIDDEN_SOURCE");
  });

  it.each([
    ["different key order", { args: { first: 1, second: 2 } }],
    ["different input", { args: { first: 3 } }],
    ["identical input", {}],
    ["different tool", { toolName: "create_snippet" }],
  ] as const)("keeps a reused ID across steps: %s", async (_, changes) => {
    const second = { ...read, ...changes, result: "R2" };
    const history = await restore({
      lastCompletedStep: 2,
      steps: [step(1), step(2, [second])],
    });
    expect(JSON.stringify(history.priorToolUses)).toBe(
      JSON.stringify(
        [read, second].map(({ toolCallId, toolName, args }) => ({
          id: toolCallId,
          name: toolName,
          input: args,
        })),
      ),
    );
    expect(history.messages[3]).toMatchObject({
      content: [{ toolCallId: read.toolCallId, output: { value: "R2" } }],
    });
  });

  it.each([
    { steps: [step(2)] },
    { steps: [{ ...step(1), chatSessionId: "other" }] },
    { steps: [step(1, [read, read])] },
    { steps: [step(1, [{ ...read, toolCallId: "" }])] },
    { steps: [step(1, [{ ...read, toolCallId: " call-1 " }])] },
  ])(
    "blocks mismatched scope, missing steps, and ambiguous call IDs %#",
    async (overrides) => {
      await expect(restore(overrides)).rejects.toThrow(
        "MASTRA_MEMORY_REENTRY_HISTORY_INVALID",
      );
    },
  );

  it("replaces a saved get_session_plan result even when no source basis was saved (D16)", async () => {
    const { messages } = await restore({
      toolNames: new Set(["get_session_plan"]),
      steps: [
        step(1, [
          { ...read, toolName: "get_session_plan", args: {}, sourceBasis: [] },
        ]),
      ],
    });
    expect(messages[1]).toMatchObject({
      role: "tool",
      content: [
        {
          toolCallId: "call-1",
          toolName: "get_session_plan",
          output: { value: expect.stringContaining("source changed") },
        },
      ],
    });
    expect(JSON.stringify(messages)).not.toContain(read.result);
  });

  it("does not return a request prefix after cancellation during source resolution", async () => {
    const controller = new AbortController();
    await expect(
      restore({
        signal: controller.signal,
        evaluate: async () => {
          controller.abort(new Error("turn stopped"));
          return "current";
        },
      }),
    ).rejects.toThrow("turn stopped");
  });
});
