import { expect, it, vi } from "vitest";
import { createMastraAgentTools } from "./agentToolAdapter.js";
import { createDurableMemorySteps } from "./durableMemorySteps.js";
import type { ScopedMemoryBackend } from "./napiMemoryBackend.js";

it.each([
  ["get_session_plan", false, true],
  ["ask_user", false, true],
  ["show_figure", false, true],
  ["show_page", false, true],
  ["get_ui_state", true, true],
  ["get_app_help_index", true, true],
  ["get_app_help", true, true],
  ["run_app_command", false, false],
  ["apply_layout_preset", false, false],
  ["propose_setting_change", false, false],
  ["update_session_plan", false, false],
  ["unknown_tool", false, false],
  ["unknown_read", true, false],
] as const)(
  "版の欠けの後は列挙した道具だけを実行する: %s (readOnly=%s)",
  async (name, readOnly, allowed) => {
    const signal = new AbortController().signal;
    const receipt = JSON.stringify({
      runId: "run",
      stepNumber: 1,
      sdkMessageId: "assistant",
    });
    const memoryStepFill = vi
      .fn<ScopedMemoryBackend["memoryStepFill"]>()
      .mockResolvedValue(receipt);
    const steps = createDurableMemorySteps(
      {
        memoryStepOpen: async () => receipt,
        memoryStepFill,
      } as unknown as ScopedMemoryBackend,
      {
        runId: "run",
        turnId: "turn",
        projectId: "project",
        chatSessionId: "chat",
      },
      "assistant",
      signal,
      new Map(),
    );
    await steps.open([
      { type: "tool_use", id: "read", name: "get_codex_entry", input: {} },
      { type: "tool_use", id: "next", name, input: {} },
    ]);
    await steps.fill("read", "get_codex_entry", "entry");
    const execute = vi.fn(async () => ({
      text: "ok",
      summary: "",
      tokensUsed: 1,
    }));
    const tools = createMastraAgentTools({
      names: [name],
      bindings: [{ name, description: name, readOnly, execute }],
      steps,
      signal,
      tokenBudget: 1000,
      countTokens: (text) => text.length,
    });
    const result = tools[name]!.execute!({}, {
      agent: { toolCallId: "next" },
    } as never);
    const message = `Tool not available this turn: ${name}`;
    if (allowed) await expect(result).resolves.toBe("ok");
    else await expect(result).rejects.toThrow(message);
    expect(execute).toHaveBeenCalledTimes(Number(allowed));
    expect(memoryStepFill.mock.calls[1]![0]).toMatchObject({
      toolCallId: "next",
      result: allowed ? "ok" : { type: "error-text", value: message },
    });
  },
);
