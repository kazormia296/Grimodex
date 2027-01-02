import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as audit from "@/features/ai-audit/api";
import { _resetPendingAiAuditExecutionsForTests } from "@/features/ai-audit/executionRegistry";
import * as usage from "@/features/ai-usage/recordAiUsage";
import * as registry from "@/features/chat/agent/registryModelCaps";
import * as routing from "@/features/chat/modelRouting";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS, type AiSettings } from "@/features/chat/types";
import { useCodexStore } from "@/features/codex/codexStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useLicenseStore } from "@/features/license/store";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import * as shell from "@/lib/shell";
import * as ipc from "@/lib/tauri";
import * as prompts from "@/prompts";
import {
  PLOT_REVIEW_PROMPT_VERSION,
  PLOT_REVIEW_RESPONSE_VERSION,
} from "@/prompts/reviewPromptVersions";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { runD4ReviewSend, type D4PlotMaterial } from "./d4ReviewSend";
const codexApi = vi.hoisted(() => ({
  update: undefined as unknown,
  createPhase: undefined as unknown,
  updatePhase: undefined as unknown,
}));
vi.mock("@/features/codex/api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const update = vi.fn(
    actual.updateCodexEntry as (...args: unknown[]) => unknown,
  );
  codexApi.update = update;
  return { ...actual, updateCodexEntry: update };
});
vi.mock("@/features/codex/phaseApi", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const createPhase = vi.fn(
    actual.createPhase as (...args: unknown[]) => unknown,
  );
  const updatePhase = vi.fn(
    actual.updatePhase as (...args: unknown[]) => unknown,
  );
  codexApi.createPhase = createPhase;
  codexApi.updatePhase = updatePhase;
  return { ...actual, createPhase, updatePhase };
});
// 使われずに残った一回分の差し替えを、次の試験へ持ち越さない。
afterEach(() => {
  for (const fn of Object.values(codexApi))
    (fn as ReturnType<typeof vi.fn> | undefined)?.mockReset();
});

const projectId = "project";
const workspace = { path: "workspace", openRevision: 1 };
const scene = {
  sceneId: "s",
  sourceRef: "S0001",
  title: "題",
  orderIndex: 1,
  bodyText: "出発した。",
};
const entry = {
  id: "entry",
  name: "項目",
  mode: "mentioned",
  summary: null,
  summaryUnreadable: false,
  content: "設定本文",
  details: [],
};
const target = {
  id: entry.id,
  name: entry.name,
  contextMode: entry.mode,
  type: "character",
  aliases: null,
  excludedAliases: null,
};
const candidate = {
  name: "旅",
  description: "旅路",
  centralConcern: "帰還",
  developments: [
    {
      advancement: "establishes",
      materiality: "major",
      centrality: "primary",
      explanation: "発端",
      citations: [{ sourceRef: scene.sourceRef, quote: scene.bodyText }],
    },
  ],
};
const reply = (candidates: unknown[] = []) =>
  JSON.stringify({ version: PLOT_REVIEW_RESPONSE_VERSION, candidates });
function request(changes: Partial<D4PlotMaterial> = {}) {
  const approved: D4PlotMaterial = {
    route: "plot",
    projectId,
    language: "ja",
    scenes: [scene],
    codexEntries: [entry],
    customInstruction: "短く",
    existingThreadNames: ["名前"],
    unreadableMark: "?",
    counts: { droppedEntries: 0, detailsExcluded: 0 },
    planDigest: "sha256:plan",
    ...changes,
  };
  return {
    projectId,
    workspace,
    approved,
    refresh: vi.fn(async () => structuredClone(approved)),
  };
}
function settings(overrides: Partial<AiSettings> = {}) {
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openai",
      model: "model",
      ...overrides,
    },
  });
}
function policy(analysis: boolean) {
  const aiPolicy = JSON.stringify({
    preset: "custom",
    toggles: {
      analysis,
      chat: true,
      knowledgeWrite: true,
      structureWrite: true,
      bodyWrite: true,
    },
  });
  useProjectStore.setState({
    projects: [
      { id: projectId, aiPolicy },
      { id: "other", aiPolicy: null },
    ] as never,
  });
}
function switchWorkspace() {
  setCurrentWorkspaceIdentity({ path: "other", openRevision: 2 });
  useWorkspaceStore.setState({ activeWorkspacePath: "other" });
}
const events: string[] = [];
const send = vi.fn((_args: Record<string, unknown>) => ({
  blocks: [{ type: "text", content: reply() }],
  stopReason: "end_turn",
  inputTokens: 12,
  outputTokens: 3,
}));
const queue = vi.fn(async () => {});
const http = vi.fn();
const failure = (reason: string) => ({
  ok: false,
  reason,
  sent: "no",
  auditRowMayExist: false,
});

beforeEach(() => {
  events.length = 0;
  vi.clearAllMocks();
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity(workspace);
  useWorkspaceStore.setState({ activeWorkspacePath: workspace.path });
  policy(true);
  settings();
  useCodexStore.setState({ completionTargets: [target] });
  vi.spyOn(shell, "isElectron").mockReturnValue(true);
  vi.spyOn(usage, "recordAiUsage").mockResolvedValue();
  vi.spyOn(registry, "startRegistryModelCapsLoad").mockResolvedValue(true);
  vi.spyOn(registry, "getRegistryModelCaps").mockReturnValue(null);
  vi.spyOn(routing, "resolveRoleSendOverride").mockReturnValue({
    model: null,
    provider: null,
    apiVariant: null,
    endpointId: null,
  });
  vi.spyOn(ipc, "invoke").mockImplementation(async (command, args, guard) => {
    if (command === "ai_audit_append_batch") {
      if (
        args?.expectedWorkspacePath !==
        useWorkspaceStore.getState().activeWorkspacePath
      )
        throw new Error();
      for (const row of args?.events as { eventType: string }[])
        events.push(row.eventType);
      return {};
    }
    if (command !== "send_chat_message" || !args || !guard)
      throw new Error(command);
    await queue();
    if (!guard.allow()) return guard.cancelledValue;
    events.push("ipc");
    const response = send(args);
    http();
    return response;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  _resetPendingAiAuditExecutionsForTests();
  useGlobalHistoryStore.getState().clear();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  usePhaseStore.setState(usePhaseStore.getInitialState());
  useCodexStore.setState(useCodexStore.getInitialState());
  useProjectStore.setState(useProjectStore.getInitialState());
  useAiSettingsStore.setState(useAiSettingsStore.getInitialState());
  useLicenseStore.setState(useLicenseStore.getInitialState());
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
});

it("確認した場面と設定だけを監査後に一度送り、引用と使用量を保つ", async () => {
  const begin = vi.spyOn(audit, "beginAiAuditExecution");
  const ensure = vi.spyOn(prompts, "ensurePromptsForLanguage");
  const req = request({
    language: "en",
    scenes: [
      scene,
      { ...scene, sceneId: "blank", title: "空の題", bodyText: " \n" },
    ],
  });
  Object.assign(req.approved, { foreshadows: [{ title: "伏線専用" }] });
  send.mockReturnValueOnce({
    blocks: [{ type: "text", content: reply([candidate]) }],
    stopReason: "end_turn",
    inputTokens: 12,
    outputTokens: 3,
  });
  expect(await runD4ReviewSend(req)).toMatchObject({
    ok: true,
    outcome: "accepted",
    sentSceneIds: ["s"],
    sentEntries: [{ id: entry.id }],
    candidates: [
      { developments: [{ citations: candidate.developments[0].citations }] },
    ],
  });
  expect(ensure).toHaveBeenCalledExactlyOnceWith("en");
  expect(ensure).toHaveBeenCalledBefore(req.refresh);
  expect(req.refresh).toHaveBeenCalledBefore(begin);
  expect(routing.resolveRoleSendOverride).toHaveBeenCalledExactlyOnceWith(
    "plot_thread_propose",
  );
  expect(begin).toHaveBeenCalledWith(
    expect.objectContaining({
      projectId,
      expectedWorkspacePath: workspace.path,
      pathId: "narrative_plot_review_extract",
      request: expect.objectContaining({
        options: expect.objectContaining({ disableRetry429: true }),
      }),
    }),
  );
  expect(events.slice(0, 4)).toEqual([
    "execution.started",
    "request.prepared",
    "request.dispatched",
    "ipc",
  ]);
  expect(send).toHaveBeenCalledTimes(1);
  const args = send.mock.calls[0][0];
  expect(args.disableRetry429).toBe(true);
  const messages = JSON.stringify(args.messages);
  expect(messages).toContain(scene.bodyText);
  expect(messages).toContain(entry.content);
  expect(messages).not.toMatch(/空の題|伏線専用/);
  expect(usage.recordAiUsage).toHaveBeenCalledWith(
    expect.objectContaining({
      projectId,
      provider: "openai",
      model: "model",
      surface: "plot_thread_extract",
      tokensIn: 12,
      tokensOut: 3,
    }),
  );
});

it.each([
  ["no-scenes", { scenes: [] }],
  ["no-scenes", { scenes: [{ ...scene, bodyText: "　" }] }],
  ["over-estimate", { scenes: Array(61).fill(scene) }],
  [
    "over-estimate",
    {
      customInstruction: "a".repeat(
        100_001 - scene.bodyText.length - entry.content.length - 2,
      ),
    },
  ],
  ["invalid-input", { codexEntries: Array(21).fill(entry) }],
  [
    "invalid-input",
    { codexEntries: [{ ...entry, content: "a".repeat(2001) }] },
  ],
  ["invalid-input", { codexEntries: [{ ...entry, mode: "hidden" }] }],
  ["invalid-input", { customInstruction: "\ud800" }],
  ["changed", { projectId: "other" }],
] as const)("材料を監査の前に断る（%s）", async (reason, changes) => {
  const result = await runD4ReviewSend(request(changes));
  expect(result).toMatchObject(failure(reason));
  if (reason === "over-estimate")
    expect(result).toHaveProperty(
      "estimate",
      expect.objectContaining(
        "scenes" in changes ? { scenes: 61 } : { totalChars: 100_001 },
      ),
    );
  expect(events).toEqual([]);
});

it("作品未指定・未読込・別の作品を選択中の拒否・許可切れ・ブラウザーでは送らない", async () => {
  expect(await runD4ReviewSend({ ...request(), projectId: " " })).toMatchObject(
    failure("no-project"),
  );
  publishCurrentProjectId("other");
  policy(false);
  expect(await runD4ReviewSend(request())).toMatchObject(
    failure("blocked-gate"),
  );
  useProjectStore.setState({ projects: [] });
  expect(await runD4ReviewSend(request())).toMatchObject(
    failure("blocked-gate"),
  );
  policy(true);
  useLicenseStore.setState({ licensingEnabled: true, status: "revoked" });
  expect(await runD4ReviewSend(request())).toMatchObject(
    failure("blocked-gate"),
  );
  vi.mocked(shell.isElectron).mockReturnValue(false);
  expect(await runD4ReviewSend(request())).toMatchObject(
    failure("blocked-route"),
  );
  expect(events).toEqual([]);
});

it("読み直した設定にも公開範囲の検査を掛ける", async () => {
  const req = request();
  req.refresh.mockResolvedValue({
    ...req.approved,
    codexEntries: [{ ...entry, mode: "hidden" }],
  });
  expect(await runD4ReviewSend(req)).toMatchObject(failure("invalid-input"));
  expect(events).toEqual([]);
});

it.each(["取得失敗", "読めない文字", "作品", "本文", "作業場", "方針"])(
  "読み直しで止める（%s）",
  async (change) => {
    const req = request();
    req.refresh.mockImplementation(async () => {
      if (change === "取得失敗") throw new Error();
      if (change === "作業場") switchWorkspace();
      if (change === "方針") policy(false);
      return {
        ...req.approved,
        projectId: change === "作品" ? "other" : projectId,
        customInstruction:
          change === "読めない文字"
            ? "\ud800"
            : change === "本文"
              ? "変更"
              : req.approved.customInstruction,
      };
    });
    expect(await runD4ReviewSend(req)).toMatchObject(
      failure(
        ["取得失敗", "読めない文字"].includes(change)
          ? "recheck-failed"
          : change === "方針"
            ? "blocked-gate"
            : "changed",
      ),
    );
    expect(events).toEqual([]);
  },
);

function saveMode(contextMode: string, wait = Promise.resolve()) {
  (codexApi.update as ReturnType<typeof vi.fn>).mockImplementationOnce(
    async () => {
      await wait;
      return {
        ...target,
        projectId,
        contextMode,
        version: 2,
      } as never;
    },
  );
  return useCodexStore
    .getState()
    .update(entry.id, { contextMode }, { baseVersion: 1 });
}
it.each(["hidden", "always"])(
  "再取得中の項目の変更は狭めるときだけ止める（%s）",
  async (mode) => {
    const req = request();
    req.refresh.mockImplementation(async () => {
      await saveMode(mode);
      return req.approved;
    });
    const result = await runD4ReviewSend(req);
    if (mode === "hidden") {
      expect(result).toMatchObject(failure("changed"));
      expect(events).toEqual([]);
    } else expect(send).toHaveBeenCalledTimes(1);
  },
);
it.each(["項目", "時期の作成", "時期の変更"])(
  "除外の保存中は読み直しにも進まない（%s）",
  async (kind) => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const phase = {
      id: "phase",
      entryId: entry.id,
      label: "時期",
      anchorNodeId: "s",
      contextModeOverride: null,
      contentOverride: null,
      summaryOverride: null,
      version: 1,
      createdAt: "",
      updatedAt: "",
    };
    const savePhase = async () => {
      await pending;
      return { ...phase, version: 2, contextModeOverride: "hidden" };
    };
    (codexApi.createPhase as ReturnType<typeof vi.fn>).mockImplementationOnce(
      savePhase,
    );
    (codexApi.updatePhase as ReturnType<typeof vi.fn>).mockImplementationOnce(
      savePhase,
    );
    if (kind === "時期の変更")
      usePhaseStore.setState({ phasesByEntry: { entry: [phase] } });
    const save =
      kind === "項目"
        ? saveMode("hidden", pending)
        : kind === "時期の変更"
          ? usePhaseStore
              .getState()
              .updatePhase(phase.id, { contextModeOverride: "hidden" })
          : usePhaseStore.getState().createPhase({
              entryId: entry.id,
              label: "時期",
              contextModeOverride: "hidden",
            });
    const req = request();
    try {
      expect(await runD4ReviewSend(req)).toMatchObject(failure("changed"));
      expect(req.refresh).not.toHaveBeenCalled();
    } finally {
      finish();
      await save;
    }
    req.refresh.mockResolvedValue({ ...req.approved, codexEntries: [] });
    expect(await runD4ReviewSend(req)).toMatchObject(failure("changed"));
    expect(events).toEqual([]);
  },
);
it.each(["項目", "作業場", "方針", "許可"])(
  "待ち行列での変更は取消の成否にかかわらず未送信（%s）",
  async (change) => {
    queue.mockImplementationOnce(async () => {
      if (change === "項目") await saveMode("hidden");
      if (change === "作業場") switchWorkspace();
      if (change === "方針") policy(false);
      if (change === "許可")
        useLicenseStore.setState({ licensingEnabled: true, status: "revoked" });
    });
    expect(await runD4ReviewSend(request())).toMatchObject({
      ...failure("changed"),
      auditRowMayExist: true,
    });
    expect(events.at(-1)).toBe(
      change === "作業場" ? "request.dispatched" : "execution.cancelled",
    );
    expect(send).not.toHaveBeenCalled();
  },
);
it.each(["開始前の切替", "開始失敗", "追記失敗", "通信の拒否", "返事後の切替"])(
  "監査記録と送信の有無を分ける（%s）",
  async (stage) => {
    const begin = audit.beginAiAuditExecution;
    if (stage === "開始前の切替")
      vi.spyOn(audit, "beginAiAuditExecution").mockImplementationOnce(
        (input) => {
          switchWorkspace();
          return begin(input);
        },
      );
    if (stage === "開始失敗")
      vi.spyOn(audit, "beginAiAuditExecution").mockRejectedValueOnce(
        new Error(),
      );
    if (stage === "追記失敗")
      vi.spyOn(audit, "markAiAuditDispatched").mockRejectedValueOnce(
        new Error(),
      );
    if (stage === "通信の拒否")
      send.mockImplementationOnce(() => {
        throw new Error();
      });
    if (stage === "返事後の切替")
      send.mockImplementationOnce(() => {
        switchWorkspace();
        return {
          blocks: [],
          stopReason: "end_turn",
          inputTokens: 0,
          outputTokens: 0,
        };
      });
    const dispatched = stage === "通信の拒否" || stage === "返事後の切替";
    expect(await runD4ReviewSend(request())).toMatchObject({
      reason: stage.endsWith("切替") ? "changed" : "send-failed",
      auditRowMayExist: true,
      sent: dispatched ? "maybe" : "no",
    });
    expect(http).toHaveBeenCalledTimes(stage === "返事後の切替" ? 1 : 0);
    expect(usage.recordAiUsage).not.toHaveBeenCalled();
  },
);

it.each([
  ["openai", "model", 128_000, 96_000, 20],
  ["anthropic", "model", 64_000, 64_000, 14],
  ["openrouter", "vendor/model", 100_000, 64_000, 14],
  ["openai", "gpt-6", 32_768, 32_000, 14],
  ["sakana", "model", 16_384, 4_096, 14],
  ["openai", "gpt-6-chat", 16_384, 4_096, 14],
  ["ai-novelist", "spiko", undefined, undefined, 14],
  ["openai", "unknown", undefined, undefined, 14],
] as const)(
  "出力と候補の上限を接続別に固定する（%s、%s、%s）",
  async (provider, model, maxOutputTokens, cap, maxCandidates) => {
    settings({ provider, model });
    vi.mocked(registry.getRegistryModelCaps).mockReturnValue(
      provider === "ai-novelist"
        ? null
        : { maxOutputTokens, contextWindow: 128_000 },
    );
    expect(await runD4ReviewSend(request())).toMatchObject({
      ok: true,
      maxCandidates,
    });
    expect(registry.getRegistryModelCaps).toHaveBeenCalledWith(provider, model);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ provider, model });
    if (cap === undefined)
      expect(send.mock.calls[0][0]).not.toHaveProperty(
        "requestMaxOutputTokens",
      );
    else expect(send.mock.calls[0][0].requestMaxOutputTokens).toBe(cap);
  },
);
it.each([
  ["cli", "model"],
  ["openrouter", "openrouter/fusion"],
  ["openrouter", "openrouter/openrouter/fusion"],
  ["openai-compatible", "model"],
  ["openai", ""],
  ["openai", " "],
  [" ", "model"],
] as const)(
  "固定できない接続と単発非対応の接続には何も渡さない（%s、%s）",
  async (provider, model) => {
    settings({
      provider: provider as AiSettings["provider"],
      model,
      openaiCompatible: { baseUrl: "" },
    });
    const req = request();
    expect(await runD4ReviewSend(req)).toMatchObject(failure("blocked-route"));
    expect(req.refresh).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  },
);
it("小さな窓では範囲を狭めた依頼だけ送れる", async () => {
  vi.mocked(registry.getRegistryModelCaps).mockReturnValue({
    contextWindow: 8192,
    maxOutputTokens: 4096,
  });
  expect(
    await runD4ReviewSend(
      request({ scenes: [{ ...scene, bodyText: "字".repeat(8192) }] }),
    ),
  ).toMatchObject(failure("over-estimate"));
  expect(events).toEqual([]);
  expect(await runD4ReviewSend(request())).toMatchObject({ ok: true });
});
it("互換接続は ID と URL を固定し、待機中に同じ ID の URL が変われば取り消す", async () => {
  const endpoint = {
    id: "e",
    baseUrl: "https://example.invalid/api",
    label: "接続",
    apiVariant: "responses" as const,
  };
  settings({
    provider: "openai-compatible",
    openaiCompatibleEndpoints: [endpoint],
  });
  expect(await runD4ReviewSend(request())).toMatchObject({ ok: true });
  expect(send.mock.calls[0][0]).toMatchObject({
    endpointId: endpoint.id,
    expectedOpenaiCompatibleBaseUrl: endpoint.baseUrl,
    apiVariant: "responses",
  });
  queue.mockImplementationOnce(async () =>
    settings({
      provider: "openai-compatible",
      openaiCompatibleEndpoints: [
        { ...endpoint, baseUrl: "https://other.invalid" },
      ],
    }),
  );
  expect(await runD4ReviewSend(request())).toMatchObject({
    reason: "changed",
    sent: "no",
  });
  expect(send).toHaveBeenCalledTimes(1);
});
it.each([true, false])(
  "能力の読込中に設定が変わっても既定と明示の方式を区別する（%s）",
  async (explicit) => {
    settings({ modelApiVariant: "responses" });
    if (explicit)
      vi.mocked(routing.resolveRoleSendOverride).mockReturnValue({
        provider: "openai",
        model: "model",
        apiVariant: null,
        endpointId: null,
      });
    vi.mocked(registry.startRegistryModelCapsLoad).mockImplementationOnce(
      async () => {
        settings({ provider: "anthropic", model: "other" });
        return true;
      },
    );
    expect(await runD4ReviewSend(request())).toMatchObject({ ok: true });
    expect(send.mock.calls[0][0]).toMatchObject({
      provider: "openai",
      model: "model",
      apiVariant: explicit ? null : "responses",
    });
    expect(usage.recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", model: "model" }),
    );
  },
);
it("上流の指定が変わった OpenRouter には送らない", async () => {
  settings({ provider: "openrouter", openrouterProviderPin: "a" });
  queue.mockImplementationOnce(async () =>
    settings({ provider: "openrouter", openrouterProviderPin: "b" }),
  );
  expect(await runD4ReviewSend(request())).toMatchObject({
    reason: "changed",
    sent: "no",
  });
  expect(send).not.toHaveBeenCalled();
});
it("能力の読込前の Ollama 接続先を照合用に渡し、不一致の拒否を再送しない", async () => {
  const ollamaEndpoint = "http://localhost:1111";
  settings({ provider: "ollama", ollamaEndpoint });
  vi.mocked(registry.startRegistryModelCapsLoad).mockImplementationOnce(
    async () => {
      settings({ provider: "ollama", ollamaEndpoint: "http://localhost:2222" });
      return true;
    },
  );
  send.mockImplementationOnce(() => {
    throw new Error();
  });
  expect(await runD4ReviewSend(request())).toMatchObject({
    reason: "send-failed",
    sent: "maybe",
  });
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ expectedOllamaEndpoint: ollamaEndpoint }),
  );
  expect(http).not.toHaveBeenCalled();
});

it("旧版の返事にも実際の版を返す", async () => {
  const content = JSON.stringify({
    version: "plot-review-response@1",
    candidates: [],
  });
  send.mockReturnValueOnce({
    blocks: [{ type: "text", content }],
    stopReason: "end_turn",
    inputTokens: 1,
    outputTokens: 1,
  });
  expect(await runD4ReviewSend(request())).toMatchObject({
    ok: true,
    responseVersion: "plot-review-response@1",
  });
});

it.each([
  "PlotStructureAnalysis.tsx",
  "extraction-ui/PlotThreadExtractionDialog.tsx",
  "extractThreadsApi.ts",
])("既存の入口は送信部品を読み込まない（%s）", (file) => {
  const source = readFileSync(`src/features/plot-threads/${file}`, "utf8");
  expect(source).not.toMatch(/import\s*\{[^}]*\brunD4ReviewSend\b/);
});

it.each([0, 13, 14, 15])(
  "候補数と版を実際の返事で確認する（%i）",
  async (n) => {
    send.mockReturnValueOnce({
      blocks: [{ type: "text", content: reply(Array(n).fill(null)) }],
      stopReason: "end_turn",
      inputTokens: 1,
      outputTokens: 1,
    });
    expect(await runD4ReviewSend(request())).toMatchObject({
      ok: true,
      outcome: n ? "all-dropped" : "no-candidates",
      promptVersion: PLOT_REVIEW_PROMPT_VERSION,
      responseVersion: PLOT_REVIEW_RESPONSE_VERSION,
      atCandidateLimit: n === 14,
    });
  },
);
it.each([
  ["{", "end_turn", "truncated"],
  [reply(), "length", "truncated"],
  [reply(), "max_tokens", "truncated"],
  ["{}", "end_turn", "invalid-response"],
])(
  "途中で切れた返事と不正な形を候補なしにしない（%s、%s）",
  async (content, stopReason, reason) => {
    send.mockReturnValueOnce({
      blocks: [{ type: "text", content }],
      stopReason,
      inputTokens: 1,
      outputTokens: 1,
    });
    expect(await runD4ReviewSend(request())).toMatchObject({
      ok: false,
      sent: "yes",
      reason,
    });
    expect(send).toHaveBeenCalledTimes(1);
  },
);
