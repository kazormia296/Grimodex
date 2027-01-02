// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import * as audit from "@/features/ai-audit/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { codexSettingsStamp } from "@/features/codex/context/codexExclusionCheck";
import { invoke } from "@/lib/tauri";
import { sendAgentMessage } from "./chatApi";
import { useAiSettingsStore } from "./store";
import { DEFAULT_AI_SETTINGS } from "./types";

let enqueued: () => void;
vi.mock("@/lib/tauri", async (original) => {
  const actual = await original<typeof import("@/lib/tauri")>();
  return {
    ...actual,
    invoke(...args: Parameters<typeof actual.invoke>) {
      const pending = actual.invoke(...args);
      if (args[0] === "send_agent_message") enqueued();
      return pending;
    },
  };
});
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
  useCodexStore.setState({ completionTargets: [] });
});

it.each(["非公開に変更", "変更なし"])(
  "再開の送信は監査後に IPC の列を出る時点の設定で決める（%s）",
  async (change) => {
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "gpt-5.6",
      },
    });
    const entry = {
      id: "entry",
      type: "character",
      name: "項目",
      aliases: null,
      excludedAliases: null,
      contextMode: "mentioned",
    };
    useCodexStore.setState({ completionTargets: [entry] });
    const stamp = codexSettingsStamp([entry.id]);
    expect(stamp).not.toBeNull();
    const allow = vi.fn(() => codexSettingsStamp([entry.id]) === stamp);
    let release!: () => void;
    const busy = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent = vi.fn();
    vi.stubGlobal("grimodex", {
      shell: "electron",
      async invoke(cmd: string) {
        if (cmd === "send_agent_message") sent();
        await busy;
        return { ok: true, value: { blocks: [], stopReason: "end_turn" } };
      },
    });
    const pending = Array.from({ length: 4 }, () => invoke("busy_mutation"));
    const queued = new Promise<void>((resolve) => {
      enqueued = resolve;
    });
    const result = sendAgentMessage(
      [{ role: "user", content: "再開" }],
      [],
      {
        projectId: "project",
        pathId: "chat_agent_main",
        operationId: `resume-${change}`,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new AbortController().signal,
      allow,
    );
    try {
      await queued;
      expect(audit.markAiAuditDispatched).toHaveBeenCalledOnce();
      expect(allow).not.toHaveBeenCalled();
      if (change === "非公開に変更") {
        useCodexStore.setState({
          completionTargets: [{ ...entry, contextMode: "hidden" }],
        });
      }
    } finally {
      release();
      await Promise.all(pending);
    }
    if (change === "非公開に変更") {
      await expect(result).rejects.toMatchObject({
        name: "AiVisibilityUnconfirmedError",
      });
      expect(sent).not.toHaveBeenCalled();
      expect(audit.cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ operationId: `resume-${change}` }),
        expect.objectContaining({ reason: "send-authority-lost" }),
      );
      expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(sent).toHaveBeenCalledOnce();
      expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
      expect(audit.completeAiAuditExecution).toHaveBeenCalledOnce();
    }
    expect(audit.failAiAuditExecution).not.toHaveBeenCalled();
    // 見せ方の控えが先に止めた時は、呼び手の allow は呼ばれない。
    if (change === "非公開に変更") expect(allow).not.toHaveBeenCalled();
    else expect(allow).toHaveBeenCalledOnce();
  },
);
