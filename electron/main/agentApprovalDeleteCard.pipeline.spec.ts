import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
} from "../shared/agentApprovalChannel.js";
import { deleteAuthorityRefusalText } from "../shared/agentDeleteRefusalText.js";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import {
  bindCanonicalAuthorityContext,
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import type { AgentApprovalPendingInfo } from "./agentApprovalExchange.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { createAgentApprovalResume } from "./agentApprovalResume.js";
import { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import { createAgentApprovalIpcWiring } from "./agentApprovalWiring.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import type {
  AgentRunLedgerEntry,
  PendingApproval,
} from "./agentRunRecorderPort.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import { agentAuthorityRequestId, registerIpcRouter } from "./ipc.js";
import { createProfileEgressGate } from "./profileEgress.js";

const ipc = vi.hoisted(() => ({
  handle: vi.fn(),
  getWindow: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: ipc.getWindow },
  dialog: {},
  ipcMain: { handle: ipc.handle, on: vi.fn() },
}));
vi.mock("./windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows.js")>()),
  getWindow: ipc.getWindow,
}));

type NativeBackend = NapiBackendLike &
  Parameters<typeof createAgentRunRecorder>[0]["backend"] &
  Required<
    Pick<
      NapiBackendLike,
      | "seedSampleWorkspace"
      | "shutdownWorkspaceLifecycle"
      | "eventUpdate"
      | "agentRunGetPendingApproval"
    >
  > & {
    agentEventDeleteCheckMain(payload: unknown): Promise<string>;
  };
const ADDON = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(ADDON) as {
  Backend: new (appData: string) => NativeBackend;
};
const aiPolicy =
  '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}';
const toolName = "delete_event";
const eventId = "deletion-target";
const interactionId = "delete-approval";

async function unopenedBackend() {
  const root = await mkdtemp(path.join(os.tmpdir(), "grimodex-delete-card-"));
  const appData = path.join(root, "app-data");
  await mkdir(appData);
  const backend = new Backend(appData);
  const controller = new AbortController();
  onTestFinished(async () => {
    controller.abort();
    try {
      await backend.shutdownWorkspaceLifecycle();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  return { backend, controller };
}

async function fixture() {
  const { backend, controller } = await unopenedBackend();
  const { path: workspace, projectId } = JSON.parse(
    await backend.seedSampleWorkspace("ja", aiPolicy),
  ) as { path: string; projectId: string };
  const profile = await createProfileEgressGate(backend);
  profile.observeWorkspaceOpenResult?.(
    await backend.openWorkspace(workspace),
    workspace,
  );
  const sender = Object.assign(new EventEmitter(), {
    id: 7,
    isDestroyed: () => false,
  });
  const senderId = sender.id;
  const identity = profile.issueCallerIdentity(senderId);
  ipc.getWindow.mockReturnValue({
    id: 1,
    isDestroyed: () => false,
    webContents: sender,
  });
  const runs = createAgentApprovalRuns({ onChanged: () => {} });
  const waits = createAgentApprovalWaits();
  const wiring = createAgentApprovalIpcWiring({
    runs,
    waits,
    legacyApprovalEnabled: true,
  });
  ipc.handle.mockClear();
  registerIpcRouter(
    backend,
    {},
    undefined,
    undefined,
    undefined,
    profile,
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
    wiring,
  );
  const handler = ipc.handle.mock.calls.find(
    ([channel]) => channel === IPC.invoke,
  )?.[1];
  if (!handler) throw new Error("IPC invoke");
  const invoke = (command: string, args: unknown): Promise<Envelope> =>
    handler({ sender }, command, args);
  const recorder = createAgentRunRecorder({
    backend,
    isEnabled: () => true,
    toolInputDigest: agentToolInputDigest,
    newRunId: randomUUID,
  });
  const turn = {
    senderId,
    projectId,
    chatSessionId: "chat",
    operationId: "turn",
    route: "legacy",
    userMessageId: "user-message",
    assistantMessageId: "assistant-message",
    providerId: "fixture-provider",
    modelId: "fixture-model",
    endpointHash: "fixture-endpoint-hash",
  } as const;
  await backend.dbExecute(
    "INSERT INTO chat_sessions (id, project_id, title) VALUES (?, ?, ?)",
    [turn.chatSessionId, projectId, "Chat"],
    "run",
  );
  expect((await recorder.start(turn)).kind).toBe("recorded");
  const call = {
    projectId,
    senderId,
    toolName,
    toolCallId: "delete-call",
    executionId: "delete-execution",
    modelInput: { eventId },
    chatMessageId: turn.assistantMessageId,
    model: turn.modelId,
  };
  expect(
    await recorder.recordResponse({
      ...turn,
      executionId: call.executionId,
      chatMessageId: call.chatMessageId,
      model: call.model,
      toolUses: [
        { id: call.toolCallId, name: toolName, input: call.modelInput },
      ],
    }),
  ).toBe("recorded");
  const resolved = recorder.resolveRun({
    senderId,
    projectId,
    executionId: call.executionId,
  });
  if (resolved.kind !== "recorded") throw new Error("recordResponse");
  const run = resolved;
  const { runId } = run;
  const agentContext = (requestId: string) =>
    bindCanonicalAuthorityContext(
      {
        projectId,
        requestId,
        sessionId: "seed-session",
        executionId: "seed-execution",
        mainOwnedProvenanceId: "seed-provenance",
      },
      "interactive-agent-command",
    );
  const created = JSON.parse(
    await backend.agentEventCreate({
      ...agentContext("create"),
      eventId,
      title: "Event",
      startTime: 0,
    }),
  );
  let version: number = created.version;
  async function rows<T>(sql: string, params: string[]) {
    return (
      JSON.parse(await backend.dbExecute(sql, params, "all")) as { rows: T[] }
    ).rows;
  }
  const events = () =>
    rows<{ version: number }>(
      "SELECT version FROM events WHERE project_id = ? AND id = ?",
      [projectId, eventId],
    );
  async function edit(step: "set" | "clear" | "title") {
    const fields =
      step === "title"
        ? { title: "Edited" }
        : {
            authorRevealSceneId:
              step === "clear"
                ? ""
                : (
                    await rows<{ id: string }>(
                      "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' ORDER BY id LIMIT 1",
                      [projectId],
                    )
                  )[0]!.id,
          };
    const updated = JSON.parse(
      await backend.eventUpdate({
        ...bindCanonicalAuthorityContext(
          {
            projectId,
            requestId: step,
            eventUid: `${step}:event`,
            sessionId: "author-session",
            origin: "human",
            surface: "manual",
            originalTransactionId: null,
            undoJournalId: null,
          },
          "human-direct",
        ),
        eventId,
        baseVersion: version,
        ...fields,
      }),
    );
    version = updated.version;
  }
  const write = vi.spyOn(backend, "agentEventDelete");
  const check = vi.spyOn(backend, "agentEventDeleteCheckMain");
  let notify!: (info: AgentApprovalPendingInfo) => void;
  const pending = new Promise<AgentApprovalPendingInfo>((resolve) => {
    notify = resolve;
  });
  const onPending = vi.fn(notify);
  const owner = { backend, profile, identity, projectId, sender };
  const exchange = createMainAgentApprovalExchange(owner, {
    port: recorder,
    onPending,
    buildCard: buildAgentApprovalCard,
    newId: () => interactionId,
    setTimer: () => () => {},
  });
  const query = { projectId, senderId, interactionId };
  async function expectRefused(repeat = false) {
    check.mockClear();
    const open = await exchange.observeResponse(
      repeat
        ? { ...call, executionId: "next-execution", toolCallId: "next-call" }
        : call,
    );
    expect(open).toBeNull();
    expect(check).toHaveBeenCalledOnce();
    expect(await check.mock.results[0]!.value).toBe("refused");
    expect(onPending).toHaveBeenCalledTimes(repeat ? 1 : 0);
    expect(write).toHaveBeenCalledTimes(repeat ? 1 : 0);
    expect(await events()).toEqual([{ version }]);
  }
  async function show() {
    const open = await exchange.observeResponse(call);
    if (!open) throw new Error("カードを開けません");
    const outcome = open(run, controller.signal);
    expect(await Promise.race([pending, outcome])).toMatchObject({
      interactionId,
      toolName,
    });
    expect(onPending).toHaveBeenCalledOnce();
    expect(exchange.getAwaiting(query)?.card).toMatchObject({
      layout: "delete",
      toolName,
    });
    return { outcome };
  }
  const answer = () => exchange.resolve({ ...query, decision: "approved" });
  async function approveAndWrite(editAfter = false) {
    const { outcome } = await show();
    expect(answer()).toBe("accepted");
    const approval = await outcome;
    if (approval.kind !== "approved") throw new Error(approval.kind);
    if (editAfter) await edit("title");
    const { grant } = approval;
    const requestId = agentAuthorityRequestId({
      toolName,
      projectId,
      executionId: grant.executionId,
      toolCallId: call.toolCallId,
    });
    const result = await invoke("agent_event_delete", {
      payload: {
        eventId,
        projectId,
        requestId,
        sessionId: "writer-session",
        eventUid: `${requestId}:event`,
        origin: "ai-apply",
        originalTransactionId: null,
        undoJournalId: null,
        toolCallId: call.toolCallId,
        executionId: grant.executionId,
        chatMessageId: grant.chatMessageId,
        mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
        agentAuthorityCapability: grant.capability,
      },
    });
    expect(write).toHaveBeenCalledOnce();
    if (editAfter) {
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringMatching(/version conflict/),
      });
      expect(await events()).toEqual([{ version }]);
    } else {
      expect(result.ok).toBe(true);
      expect(await events()).toEqual([]);
    }
  }
  async function reopen() {
    const saved = async () =>
      JSON.parse(
        await backend.agentRunGetPendingApproval({ runId }),
      ) as PendingApproval & { interactionVersion: number };
    const ledger = async () => {
      const [row] = await rows<{ tool_call_ledger: string }>(
        "SELECT tool_call_ledger FROM agent_runs WHERE run_id = ?",
        [runId],
      );
      return (JSON.parse(row!.tool_call_ledger) as AgentRunLedgerEntry[])[0]!;
    };
    const { outcome } = await show();
    controller.abort();
    expect(await outcome).toEqual({ kind: "aborted" });
    expect(exchange.getAwaiting(query)).toBeNull();
    await edit("set");
    const before = await saved();
    expect(before.interactionId).toBe(interactionId);
    const ledgerEntry = await ledger();
    const resume = createAgentApprovalResume({
      backend,
      profile,
      recorder,
      runs,
      waits,
    });
    check.mockClear();
    expect(
      await resume({
        sender,
        callerIdentity: identity,
        senderIsCurrent: () => true,
        projectId,
        operationId: "resume",
        runId,
        ledgerEntry,
        interaction: { ...before, version: before.interactionVersion },
      }),
    ).toEqual({ kind: "unavailable" });
    expect(check).toHaveBeenCalledOnce();
    expect(await check.mock.results[0]!.value).toBe("refused");
    expect(await saved()).toEqual(before);
    expect(waits.get(interactionId)).toBeUndefined();
    expect(
      await invoke(AGENT_APPROVAL_BEGIN_COMMAND, {
        executionId: call.executionId,
        toolCallId: call.toolCallId,
      }),
    ).toEqual({ ok: true, value: { kind: "refused", reason: "unavailable" } });
    expect(
      await invoke(AGENT_APPROVAL_ANSWER_COMMAND, {
        projectId,
        interactionId,
        decision: "approved",
      }),
    ).toEqual({ ok: true, value: "unknown" });
    expect(await saved()).toEqual(before);
    expect(await ledger()).toEqual(ledgerEntry);
    expect(write).not.toHaveBeenCalled();
    expect(await events()).toEqual([{ version }]);
  }
  return {
    backend,
    workspace,
    projectId,
    agentContext,
    check,
    edit,
    expectRefused,
    show,
    answer,
    approveAndWrite,
    reopen,
    events,
    write,
  };
}

it("作業場を開く前の削除の検査は拒む", async () => {
  const { backend } = await unopenedBackend();
  await expect(
    backend.agentEventDeleteCheckMain({ projectId: "project", eventId }),
  ).resolves.toBe("refused");
});

it.each(["欠落", "型違い"])("ID の%sがある削除の検査は拒む", async (kind) => {
  const { backend, projectId } = await fixture();
  const check = (payload: unknown) =>
    backend.agentEventDeleteCheckMain(payload);
  expect(await check({ projectId, eventId })).toBe("deletable");
  const missing = kind === "欠落";
  expect(await check(missing ? { projectId } : { projectId, eventId: 1 })).toBe(
    "refused",
  );
  expect(await check(missing ? { eventId } : { projectId: 1, eventId })).toBe(
    "refused",
  );
});

it("現在の版で人が編集した出来事の削除を拒んだ時は固定の文になる", async () => {
  const f = await fixture();
  await f.edit("title");
  const before = await f.events();
  const result = await f.backend
    .agentEventDelete({
      ...f.agentContext("delete"),
      eventId,
      baseVersion: before[0]!.version,
    })
    .catch((error: unknown) => error);
  assert.instanceOf(result, Error);
  const { message } = result;
  expect(message).toContain("NEX_FIELD_AUTHORITY_DENIED:");
  for (const locale of ["ja", "en"] as const) {
    expect(deleteAuthorityRefusalText(message, locale)).toBe(
      AGENT_RUN_FIXED_TEXT_LOCALES[locale].executionFailed,
    );
  }
  expect(await f.events()).toEqual(before);
});

it("作者の開示場面がある時はカードを作らない", async () => {
  const f = await fixture();
  await f.edit("set");
  await f.expectRefused();
});

it("人が題名を編集した時はカードを作らない", async () => {
  const f = await fixture();
  await f.edit("title");
  await f.expectRefused();
});

it("人の更新がない時は承認後に削除する", async () => {
  await (await fixture()).approveAndWrite();
});

it("開示場面を空にした時は承認後に削除する", async () => {
  const f = await fixture();
  await f.edit("set");
  await f.edit("clear");
  await f.approveAndWrite();
});

it("承認後の人の編集は書込みで止まる", async () => {
  await (await fixture()).approveAndWrite(true);
});

it("承認前の人の編集は決着の時に無効になる", async () => {
  const f = await fixture();
  const { outcome } = await f.show();
  await f.edit("title");
  expect(f.answer()).toBe("accepted");
  expect(await outcome).toEqual({ kind: "superseded" });
  expect(f.write).not.toHaveBeenCalled();
  expect(await f.events()).toHaveLength(1);
});

it("カード表示後に版を変えず題名の権限だけを人に移すと決着時に無効になる", async () => {
  const f = await fixture();
  const { outcome } = await f.show();
  const before = await f.events();
  expect(before).toHaveLength(1);
  // Native と node:sqlite のハンドルを別プロセスに分ける。
  execFileSync(
    process.execPath,
    [
      "--no-warnings",
      "-e",
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(process.argv[1]);
       db.exec("PRAGMA busy_timeout = 10000");
       const { changes } = db.prepare("UPDATE narrative_field_authority SET owner_kind = 'human' WHERE project_id = ? AND entity_kind = 'event' AND entity_id = ? AND field_path = '/title' AND owner_kind = 'ai' AND explicit_lock = 0")
         .run(process.argv[2], process.argv[3]);
       db.close();
       if (changes !== 1) throw new Error("Expected one title");`,
      path.join(f.workspace, "grimodex.db"),
      f.projectId,
      eventId,
    ],
    { timeout: 15_000 },
  );
  expect(await f.events()).toEqual(before);
  f.check.mockClear();
  expect(f.answer()).toBe("accepted");
  expect(await outcome).toEqual({ kind: "superseded" });
  expect(f.check).toHaveBeenCalledOnce();
  expect(await f.check.mock.results[0]!.value).toBe("refused");
  expect(f.write).not.toHaveBeenCalled();
  expect(await f.events()).toEqual(before);
});

it("保存済みの承認の再表示で読めない時、残ったカードは書込みへ進まない", async () => {
  await (await fixture()).reopen();
});

it("書込みで断られた出来事への同じ削除は、2 回目もカードを出さず断る", async () => {
  const f = await fixture();
  await f.approveAndWrite(true);
  await f.expectRefused(true);
});
