import { describe, expect, it, vi } from "vitest";
import {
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
  toolName: "get_codex_entry",
  args: { second: 2, first: 1 },
  result: "The blue cup is on the table.",
  sourceBasis: [{ sourceKind: "codex_entry", sourceId: "e", version: "1" }],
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
    toolNames: new Set(["get_codex_entry", "get_scene", "create_snippet"]),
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

  it("場面の題を含む項目は同じ版でも再読する", async () => {
    const scene = { sourceKind: "tree_node", sourceId: "scene", version: "7" };
    const { messages } = await restore({
      steps: [
        step(1, [
          { ...read, sourceBasis: [...read.sourceBasis, scene] },
          { ...read, toolCallId: "call-2" },
          {
            ...read,
            toolCallId: "call-3",
            toolName: "get_scene",
            sourceBasis: [scene],
          },
        ]),
      ],
    });
    expect(messages[1]).toMatchObject({
      content: [
        { output: { value: expect.stringContaining("source changed") } },
        { output: { value: read.result } },
        { output: { value: expect.stringContaining("source changed") } },
      ],
    });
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
