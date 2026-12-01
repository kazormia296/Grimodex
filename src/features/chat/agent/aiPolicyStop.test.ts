// @vitest-environment happy-dom
// 利用方針が壊れた作品で、実物の門と書き込みの処理を通ると、会話の画面の行には
// 確認済みの文が、モデルには固定の英語が返る。
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import i18next, { ensureLocale } from "@/lib/i18n";
import { createGuardedExecuteTool } from "@/application/chat/chatAgentToolHandlers";
import { DEFAULT_AI_POLICY } from "@/features/ai-policy/types";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useProjectStore } from "@/features/project/projectStore";
import { executeTool } from "./toolExecutors";

const damaged = "AI ポリシーが壊れているため、書き込みを停止しました";

beforeAll(async () => {
  await ensureLocale("ja");
  await i18next.changeLanguage("ja");
});

beforeEach(() => {
  invoke.mockReset();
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
      expect(invoke).not.toHaveBeenCalled();
    },
  );
});

describe("protected writes refused before reservation", () => {
  const disabled = "knowledgeWrite policy is off";
  const unauthorized = "Tool execution requires authorization.";
  it.each([
    ["not-json", damaged, disabled],
    [
      undefined,
      "作品を読み込めていないため、AI の書き込みを止めました",
      disabled,
    ],
    [
      JSON.stringify({
        ...DEFAULT_AI_POLICY,
        toggles: { ...DEFAULT_AI_POLICY.toggles, knowledgeWrite: false },
      }),
      disabled,
      disabled,
    ],
    [JSON.stringify(DEFAULT_AI_POLICY), `Error: ${unauthorized}`, unauthorized],
  ])(
    "uses the cached policy and performs no I/O for %s",
    async (raw, summary, error) => {
      const refresh = vi.spyOn(useProjectStore.getState(), "refreshProjects");
      const previousWorkspace = useWorkspaceStore.getState().activeWorkspaceId;
      useWorkspaceStore.setState({ activeWorkspaceId: "w1" });
      try {
        useProjectStore.setState({
          projects:
            raw === undefined ? [] : [{ id: "p1", aiPolicy: raw } as never],
        });
        const beforeExecute = vi.fn();
        const writer = vi.fn();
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
