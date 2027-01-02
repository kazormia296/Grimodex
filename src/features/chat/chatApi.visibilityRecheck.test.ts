// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import * as audit from "@/features/ai-audit/api";
import { createSendVisibilityGuard } from "@/features/ai-context/sendVisibilityGuard";
import { useCodexStore } from "@/features/codex/codexStore";
import { sendAgentMessage } from "./chatApi";
import { useAiSettingsStore } from "./store";
import { DEFAULT_AI_SETTINGS } from "./types";

vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input) => ({
    ...input,
    expectedWorkspacePath: "/workspace",
    executionId: "execution",
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  useCodexStore.setState({
    entries: [],
    completionTargets: [],
    completionTargetsProjectId: null,
  } as never);
});

const entry = {
  id: "entry",
  type: "character",
  name: "項目",
  aliases: null,
  excludedAliases: null,
  contextMode: "mentioned",
};

it("1 回目の送信の後に見せ方が変わった 2 回目の送信は、IPC に出ない", async () => {
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "gpt-5.6",
    },
  });
  useCodexStore.setState({ entries: [entry] } as never);
  const sent = vi.fn();
  vi.stubGlobal("grimodex", {
    shell: "electron",
    async invoke(cmd: string) {
      if (cmd === "send_agent_message") sent();
      return { ok: true, value: { blocks: [], stopReason: "end_turn" } };
    },
  });
  const visibilityGuard = createSendVisibilityGuard();
  const context = {
    projectId: "project",
    pathId: "chat_agent_main",
    operationId: "turn-visible",
    visibilityGuard,
  };
  await sendAgentMessage([{ role: "user", content: "一" }], [], context);
  expect(sent).toHaveBeenCalledOnce();

  useCodexStore.setState({
    entries: [{ ...entry, contextMode: "hidden" }],
  } as never);
  await expect(
    sendAgentMessage([{ role: "user", content: "二" }], [], context),
  ).rejects.toMatchObject({ name: "AiVisibilityUnconfirmedError" });
  expect(sent).toHaveBeenCalledOnce();
  expect(audit.cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ operationId: "turn-visible" }),
    expect.objectContaining({ reason: "send-authority-lost" }),
  );
});

it("絞り込みの一覧に無い行が、作品全体の行で隠されたら次の送信を止める", async () => {
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "gpt-5.6",
    },
  });
  const sent = vi.fn();
  vi.stubGlobal("grimodex", {
    shell: "electron",
    async invoke(cmd: string) {
      if (cmd === "send_agent_message") sent();
      return { ok: true, value: { blocks: [], stopReason: "end_turn" } };
    },
  });
  useCodexStore.setState({
    entries: [],
    completionTargets: [{ ...entry, contextMode: "normal" }],
    completionTargetsProjectId: "project",
  } as never);
  const visibilityGuard = createSendVisibilityGuard();
  const context = {
    projectId: "project",
    pathId: "chat_agent_main",
    operationId: "turn-full-list",
    visibilityGuard,
  };
  await sendAgentMessage([{ role: "user", content: "一" }], [], context);

  useCodexStore.setState({
    completionTargets: [{ ...entry, contextMode: "hidden" }],
  } as never);
  await expect(
    sendAgentMessage([{ role: "user", content: "二" }], [], context),
  ).rejects.toMatchObject({ name: "AiVisibilityUnconfirmedError" });
  expect(sent).toHaveBeenCalledOnce();
});
