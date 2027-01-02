// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as audit from "@/features/ai-audit/api";
import { createSendVisibilityGuard } from "@/features/ai-context/sendVisibilityGuard";
import { useCodexStore } from "@/features/codex/codexStore";
import {
  listDefinitionsByType,
  updateDefinition,
} from "@/features/codex/detailApi";
import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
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
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  useCodexStore.setState({
    entries: [],
    completionTargets: [],
    completionTargetsProjectId: null,
  } as never);
});

function detailTurn(includeInContext: number, onWrite?: () => void) {
  publishCurrentProjectId("project");
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "gpt-5.6",
    },
  });
  const row = {
    id: "definition",
    projectId: "project",
    typeSlug: "character",
    name: "身長",
    fieldType: "text",
    fieldConfig: null,
    sortOrder: 0,
    includeInContext,
    version: 1,
    createdAt: "",
    updatedAt: "",
  };
  const sent = vi.fn();
  vi.stubGlobal("grimodex", {
    shell: "electron",
    async invoke(cmd: string, args: { payload: Partial<typeof row> }) {
      if (cmd === "db_execute")
        return { ok: true, value: { rows: [{ ...row }] } };
      if (cmd === "codex_mutate") {
        const { name, sortOrder, includeInContext } = args.payload;
        row.name = name ?? row.name;
        row.sortOrder = sortOrder ?? row.sortOrder;
        row.includeInContext = includeInContext ?? row.includeInContext;
        row.version++;
        onWrite?.();
      }
      if (cmd === "send_agent_message") sent();
      return { ok: true, value: { blocks: [], stopReason: "end_turn" } };
    },
  });
  const visibilityGuard = createSendVisibilityGuard();
  const send = () =>
    sendAgentMessage([{ role: "user", content: "質問" }], [], {
      projectId: row.projectId,
      pathId: "chat_agent_main",
      operationId: "turn-detail",
      visibilityGuard,
    });
  const load = () => listDefinitionsByType(row.projectId, row.typeSlug);
  const update = (data: Parameters<typeof updateDefinition>[1]) =>
    updateDefinition(row.id, data, { baseVersion: row.version });
  return { send, sent, load, update, visibilityGuard, row };
}

it.each([0, 1])(
  "最初の送信後に詳細の「AI に含める」を %i に変えたら次の IPC に出ない",
  async (value) => {
    const turn = detailTurn(1 - value);
    await turn.load();
    await turn.send();
    await turn.update({ includeInContext: value });
    await expect(turn.send()).rejects.toBeInstanceOf(
      AiVisibilityUnconfirmedError,
    );
    expect(turn.sent).toHaveBeenCalledOnce();
  },
);

it("切り替えを保存して応答が戻るまでの間も、次の送信を許さない", async () => {
  const check = vi.fn(() => turn.visibilityGuard.unchanged());
  const turn = detailTurn(1, check);
  await turn.load();
  await turn.send();
  await turn.update({ includeInContext: 0 });
  expect(check).toHaveReturnedWith(false);
});

it("初回の送信前なら詳細の指定を変えた後の控えで送れる", async () => {
  const turn = detailTurn(1);
  await turn.load();
  turn.visibilityGuard.begin();
  await turn.update({ includeInContext: 0 });
  expect(turn.visibilityGuard.unchanged()).toBe(false);
  await turn.send();
  expect(turn.sent).toHaveBeenCalledOnce();
});

it("送信後に初めて定義を読んでも止めず、その後の切り替えは見落とさない", async () => {
  const turn = detailTurn(1);
  await turn.send();
  await turn.load();
  await turn.send();
  await turn.update({ includeInContext: 0 });
  await expect(turn.send()).rejects.toBeInstanceOf(
    AiVisibilityUnconfirmedError,
  );
  expect(turn.sent).toHaveBeenCalledTimes(2);
});

it("定義の名前と表示順だけの保存・再読み込みでは止めない", async () => {
  const turn = detailTurn(1);
  await turn.load();
  await turn.send();
  await turn.update({ name: "高さ", sortOrder: 2, includeInContext: 1 });
  await turn.load();
  await turn.send();
  expect(turn.sent).toHaveBeenCalledTimes(2);
});

it("一覧で指定の変更を読み直した後、遅れて届いた古い版では元に戻さない", async () => {
  const turn = detailTurn(1);
  await turn.load();
  await turn.send();
  const old = { ...turn.row };
  turn.row.includeInContext = 0;
  turn.row.version++;
  await turn.load();
  Object.assign(turn.row, old);
  await turn.load();
  await expect(turn.send()).rejects.toBeInstanceOf(
    AiVisibilityUnconfirmedError,
  );
  expect(turn.sent).toHaveBeenCalledOnce();
});

it("送信時と同じ指定に戻した場合は版が進んでも送れる", async () => {
  const turn = detailTurn(0);
  await turn.load();
  await turn.send();
  await turn.update({ includeInContext: 1 });
  await turn.update({ includeInContext: 0 });
  await turn.send();
  expect(turn.sent).toHaveBeenCalledTimes(2);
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
