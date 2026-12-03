// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useCodexStore } from "@/features/codex/codexStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { inferMentionRoles } from "./inferMentionRoles";

const audit = vi.hoisted(() => ({
  beginAiAuditExecution: vi.fn(async (input: Record<string, unknown>) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    operationId: "operation",
    executionId: "execution",
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(async () => {}),
  completeAiAuditExecution: vi.fn(async () => {}),
  failAiAuditExecution: vi.fn(async () => {}),
  cancelAiAuditExecution: vi.fn(async () => {}),
}));
vi.mock("@/features/ai-audit/api", () => audit);
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(async () => ({ language: "ja" })),
}));
vi.mock("@/lib/tauri", { spy: true });

const PHASE = { kind: "codex", id: "entry", phaseId: "phase" } as const;
const INPUT = {
  beatInstructions: "花子が扉を開ける",
  generatedProse: "花子は扉を開けた。",
  mentions: [
    { codexId: "c1", name: "花子", currentRole: "mentioned" as const },
  ],
};
const CHAT_RESPONSE = {
  ok: true,
  value: {
    blocks: [
      {
        type: "text",
        content:
          '{"results":[{"codexId":"c1","role":"actor","confidence":0.9}]}',
      },
    ],
    stopReason: "end_turn",
    inputTokens: 1,
    outputTokens: 1,
  },
};

function setPhaseMode(contextModeOverride: "mentioned" | "hidden") {
  usePhaseStore.setState({
    phasesByEntry: {
      entry: [{ id: PHASE.phaseId, contextModeOverride } as CodexEntryPhase],
    },
  });
}

describe("beat role IPC dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useTreeStore.setState({ projectId: "project" });
    useWorkspaceStore.setState({
      activeWorkspacePath: "/test.gdx",
      workspaceSwitchInProgress: false,
    });
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "gpt-5.6",
      },
    });
    useCodexStore.setState({
      completionTargets: [
        {
          id: PHASE.id,
          name: "項目",
          type: "character",
          aliases: null,
          excludedAliases: null,
          contextMode: "always",
        },
      ],
    });
    setPhaseMode("mentioned");
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each(["becomes hidden", "is replaced by another Phase"] as const)(
    "cancels the audit when the source Phase %s while IPC is queued",
    async (change) => {
      let releaseQueue!: () => void;
      const occupied = new Promise<typeof CHAT_RESPONSE>((resolve) => {
        releaseQueue = () => resolve(CHAT_RESPONSE);
      });
      const bridgeInvoke = vi.fn((command: string) =>
        command === "busy_mutation" ? occupied : Promise.resolve(CHAT_RESPONSE),
      );
      vi.stubGlobal("grimodex", { shell: "electron", invoke: bridgeInvoke });
      const busy = Array.from({ length: 4 }, () => invoke("busy_mutation"));
      let currentPhaseId: string = PHASE.phaseId;
      const input = {
        ...INPUT,
        documentKey: PHASE,
        isDocumentCurrent: () => currentPhaseId === PHASE.phaseId,
      };
      const suggestions = inferMentionRoles(input);
      try {
        await vi.waitFor(() =>
          expect(
            vi
              .mocked(invoke)
              .mock.calls.some(([command]) => command === "send_chat_message"),
          ).toBe(true),
        );
        expect(audit.beginAiAuditExecution).toHaveBeenCalledOnce();
        expect(audit.markAiAuditDispatched).toHaveBeenCalledOnce();
        expect(bridgeInvoke).not.toHaveBeenCalledWith(
          "send_chat_message",
          expect.anything(),
        );
        if (change === "becomes hidden") setPhaseMode("hidden");
        else currentPhaseId = "other-phase";
      } finally {
        releaseQueue();
        await Promise.all([...busy, suggestions]);
      }
      expect(bridgeInvoke).not.toHaveBeenCalledWith(
        "send_chat_message",
        expect.anything(),
      );
      expect(await suggestions).toEqual([]);
      expect(audit.cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ executionId: "execution" }),
        {
          reason: "inline-ai-phase-body-blocked",
          metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
        },
      );
      expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
      expect(audit.failAiAuditExecution).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "待機中に基本設定が非公開になると本文を送らない", hidden: true },
    { name: "基本設定が公開のままなら待機後に本文を送る", hidden: false },
  ])("役割推論は$name", async ({ hidden }) => {
    let releaseQueue!: () => void;
    const occupied = new Promise<typeof CHAT_RESPONSE>((resolve) => {
      releaseQueue = () => resolve(CHAT_RESPONSE);
    });
    const bridgeInvoke = vi.fn((command: string) =>
      command === "busy_mutation" ? occupied : Promise.resolve(CHAT_RESPONSE),
    );
    vi.stubGlobal("grimodex", { shell: "electron", invoke: bridgeInvoke });
    const busy = Array.from({ length: 4 }, () => invoke("busy_mutation"));
    const suggestions = inferMentionRoles({
      ...INPUT,
      documentKey: { ...PHASE, phaseId: null },
    });
    try {
      await vi.waitFor(() =>
        expect(
          vi.mocked(invoke).mock.calls.map(([command]) => command),
        ).toContain("send_chat_message"),
      );
      expect(audit.markAiAuditDispatched).toHaveBeenCalledOnce();
      expect(bridgeInvoke).not.toHaveBeenCalledWith(
        "send_chat_message",
        expect.anything(),
      );
      if (hidden) {
        useCodexStore.setState(({ completionTargets }) => ({
          completionTargets: completionTargets.map((target) => ({
            ...target,
            contextMode: "hidden",
          })),
        }));
      }
    } finally {
      releaseQueue();
      await Promise.all([...busy, suggestions]);
    }
    if (hidden) {
      expect(bridgeInvoke).not.toHaveBeenCalledWith(
        "send_chat_message",
        expect.anything(),
      );
      expect(await suggestions).toEqual([]);
      expect(audit.cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ executionId: "execution" }),
        {
          reason: "inline-ai-phase-body-blocked",
          metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
        },
      );
      expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
    } else {
      expect(bridgeInvoke).toHaveBeenCalledWith(
        "send_chat_message",
        expect.anything(),
      );
      expect(await suggestions).toEqual([
        { codexId: "c1", role: "actor", confidence: 0.9 },
      ]);
      expect(audit.completeAiAuditExecution).toHaveBeenCalledOnce();
      expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
    }
  });

  it("dispatches role inference and completes its audit for a scene", async () => {
    const bridgeInvoke = vi.fn(async () => CHAT_RESPONSE);
    vi.stubGlobal("grimodex", { shell: "electron", invoke: bridgeInvoke });
    const result = await inferMentionRoles({
      ...INPUT,
      documentKey: { kind: "tree", storage: "database", id: "scene" },
    });
    expect(result).toEqual([{ codexId: "c1", role: "actor", confidence: 0.9 }]);
    expect(bridgeInvoke).toHaveBeenCalledWith(
      "send_chat_message",
      expect.anything(),
    );
    expect(audit.completeAiAuditExecution).toHaveBeenCalledOnce();
    expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
  });
});
