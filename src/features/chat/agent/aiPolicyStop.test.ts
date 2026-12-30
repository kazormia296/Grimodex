// @vitest-environment happy-dom
// 利用方針が壊れた作品で、実物の門と書き込みの処理を通ると、会話の画面の行には
// 確認済みの文が、モデルには固定の英語が返る。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadToolCatalog } from "./toolCatalog";

// 道具の一覧は送信の前に読み込まれる。この試験は読み込み後の状態で、送信と同じ道具を使う。
beforeAll(async () => {
  await loadToolCatalog();
});

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { toast } from "sonner";
import i18next, { ensureLocale } from "@/lib/i18n";
import { createGuardedExecuteTool } from "@/application/chat/chatAgentToolHandlers";
import { DEFAULT_AI_POLICY } from "@/features/ai-policy/types";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useProjectStore } from "@/features/project/projectStore";
import { runAgentLoop, type AgentLoopOptions } from "./agentLoop";
import { TOOL_MAP } from "./toolDefinitions";
import { executeTool } from "./toolExecutors";

const damaged = "AI ポリシーが壊れているため、書き込みを停止しました";

beforeAll(async () => {
  await ensureLocale("ja");
  await i18next.changeLanguage("ja");
});

beforeEach(() => {
  invoke.mockReset();
  vi.mocked(toast.error).mockClear();
  useProjectStore.setState({
    currentProjectId: "p1",
    projects: [{ id: "p1", aiPolicy: "not-json" } as never],
  });
});

describe("agent write tools on a damaged AI policy", () => {
  it.each([
    ["apply_ai_tree_plan", {}, "structureWrite"],
    ["create_snippet", { title: "覚え書き" }, "knowledgeWrite"],
    ["create_foreshadow", { title: "伏線" }, "knowledgeWrite"],
    ["propose_scene_body", { sceneId: "s1", text: "本文" }, "bodyWrite"],
    [
      "create_event",
      {
        title: "出来事",
        startTime: 0,
        startGranularity: "day",
        precision: "exact",
      },
      "knowledgeWrite",
    ],
  ])(
    "%s shows the stop reason on its row and writes nothing",
    async (name, params, feature) => {
      const result = await executeTool(name, "call-1", params);
      expect(result.summary).toBe(damaged);
      expect(result.error).toBe(`${feature} policy is off`);
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(damaged);
      expect(invoke).not.toHaveBeenCalled();
    },
  );
});

describe("protected writes refused before reservation", () => {
  const disabled = "knowledgeWrite policy is off";
  const unauthorized = "Tool execution requires authorization.";
  it.each([
    ["not-json", damaged, disabled, damaged],
    [
      undefined,
      "作品を読み込めていないため、AI の書き込みを止めました",
      disabled,
      "作品を読み込めていないため、AI の書き込みを止めました",
    ],
    [
      JSON.stringify({
        ...DEFAULT_AI_POLICY,
        toggles: { ...DEFAULT_AI_POLICY.toggles, knowledgeWrite: false },
      }),
      disabled,
      disabled,
      "AIポリシーにより無効",
    ],
    [
      JSON.stringify(DEFAULT_AI_POLICY),
      "このツールの実行には許可が必要です。",
      unauthorized,
      null,
    ],
  ])(
    "uses the cached policy and performs no I/O for %s",
    async (raw, summary, error, notification) => {
      const refresh = vi.spyOn(useProjectStore.getState(), "refreshProjects");
      const previousWorkspace = useWorkspaceStore.getState().activeWorkspaceId;
      useWorkspaceStore.setState({ activeWorkspaceId: "w1" });
      try {
        useProjectStore.setState({
          projects:
            raw === undefined ? [] : [{ id: "p1", aiPolicy: raw } as never],
        });
        const beforeExecute = vi.fn();
        const writer = vi.fn(executeTool);
        const run = createGuardedExecuteTool({
          executeTool: writer,
          assertTurnAuthority: () => {},
          handleAskUserTool: () => null,
          runResearchSubagent: () => null,
          beforeExecute,
          fullyInjectedIds: new Set(),
          chatMessageId: "message-1",
        });
        const result = await run("create_snippet", "call-1", {
          title: "覚え書き",
        });
        expect(result.summary).toBe(summary);
        expect(result.error).toBe(error);
        if (notification === null) {
          expect(toast.error).not.toHaveBeenCalled();
        } else {
          expect(toast.error).toHaveBeenCalledExactlyOnceWith(notification);
        }
        expect(refresh).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalled();
        expect(beforeExecute).not.toHaveBeenCalled();
        expect(writer).not.toHaveBeenCalled();
      } finally {
        useWorkspaceStore.setState({ activeWorkspaceId: previousWorkspace });
        refresh.mockRestore();
      }
    },
  );
});

describe("chat feedback for a denied write", () => {
  function currentPolicy(toggles = DEFAULT_AI_POLICY.toggles) {
    useProjectStore.setState({
      projects: [
        {
          id: "p1",
          aiPolicy: JSON.stringify({ ...DEFAULT_AI_POLICY, toggles }),
        } as never,
      ],
    });
  }

  it("uses the English catalog for notifications and write feedback", async () => {
    await ensureLocale("en");
    await i18next.changeLanguage("en");
    try {
      const params = { title: "Note" };
      currentPolicy();
      await expect(
        executeTool("create_snippet", "auth", params),
      ).resolves.toMatchObject({
        summary: "Tool execution requires authorization.",
        error: "Tool execution requires authorization.",
      });
      await expect(
        executeTool("create_snippet", "shape", { ...params, extra: true }),
      ).resolves.toMatchObject({
        summary: "The tool input format or fields are unsupported.",
      });
      expect(toast.error).not.toHaveBeenCalled();

      currentPolicy({ ...DEFAULT_AI_POLICY.toggles, knowledgeWrite: false });
      await executeTool("create_snippet", "policy", params);
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        "Disabled by AI policy",
      );
    } finally {
      await i18next.changeLanguage("ja");
    }
  });

  it("notifies once when the tree writer would stop a synopsis on the body policy", async () => {
    currentPolicy({
      ...DEFAULT_AI_POLICY.toggles,
      bodyWrite: false,
      structureWrite: true,
    });
    const result = await executeTool("apply_ai_tree_plan", "tree", {
      kind: "scaffold",
      ops: [{ op: "create", title: "Scene", synopsis: "A door opens." }],
    });
    expect(result.error).toBe("bodyWrite policy is off");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("AIポリシーにより無効");
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    [
      "create_event",
      { secret: true },
      "secret is no longer supported: events cannot be hidden from the AI. Omit it.",
    ],
    [
      "update_foreshadow",
      { id: "foreshadow", secret: false },
      "secret is no longer supported: foreshadows cannot be hidden from the AI. Omit it.",
    ],
    [
      "create_snippet",
      { title: "Note", extra: "private-fixture" },
      "The tool input contains unsupported fields. Remove fields not listed in the tool schema and try again.",
    ],
  ])(
    "explains how to correct input refused for %s",
    async (name, params, error) => {
      currentPolicy();
      const result = await executeTool(name, "fix", params);
      expect(result).toMatchObject({
        summary: "ツールの入力形式または項目に問題があります。",
        error,
      });
      expect(toast.error).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      { title: "Event", secret: true },
      "secret is no longer supported: events cannot be hidden from the AI. Omit it.",
    ],
    [
      null,
      "The tool input must be an object. Send a JSON object with fields from the tool schema.",
    ],
    [
      ["synthetic"],
      "The tool input must be an object. Send a JSON object with fields from the tool schema.",
    ],
  ])(
    "keeps a localized chat row separate from the correction for %j",
    async (input, correction) => {
      currentPolicy();
      const tool = TOOL_MAP.get("create_event")!;
      const sendToLLM = vi
        .fn<AgentLoopOptions["sendToLLM"]>()
        .mockResolvedValueOnce({
          blocks: [
            {
              type: "tool_use",
              id: "event",
              name: tool.name,
              input: input as Record<string, unknown>,
            },
          ],
          stopReason: "tool_use",
        })
        .mockResolvedValueOnce({ blocks: [], stopReason: "end_turn" });
      const beforeExecute = vi.fn();
      const writer = vi.fn(executeTool);
      const onToolComplete = vi.fn();
      await runAgentLoop({
        messages: [{ role: "user", content: "Create an event" }],
        tools: [tool],
        tokenBudget: 4000,
        sendToLLM,
        executeTool: createGuardedExecuteTool({
          executeTool: writer,
          assertTurnAuthority: () => {},
          handleAskUserTool: () => null,
          runResearchSubagent: () => null,
          beforeExecute,
          fullyInjectedIds: new Set(),
          chatMessageId: "message",
        }),
        onProgress: vi.fn(),
        onTextChunk: vi.fn(),
        onToolComplete,
        callLimitMessage: "Call limit reached",
        tokenBudgetMessage: "Token limit reached",
      });
      expect(onToolComplete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          params: input,
          resultSummary: "ツールの入力形式または項目に問題があります。",
        }),
      );
      expect(sendToLLM.mock.calls[1]?.[0]).toContainEqual({
        role: "tool_result",
        toolUseId: "event",
        content: `Error: ${correction}`,
        isError: true,
      });
      expect(toast.error).not.toHaveBeenCalled();
      expect(beforeExecute).not.toHaveBeenCalled();
      expect(writer).not.toHaveBeenCalled();
    },
  );

  it("keeps the authorization requirement for supported legacy secret=false inputs", async () => {
    currentPolicy();
    for (const name of ["create_event", "update_event", "create_foreshadow"]) {
      const result = await executeTool(name, "legacy", { secret: false });
      expect(result.error).toBe("Tool execution requires authorization.");
    }
    expect(toast.error).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});
