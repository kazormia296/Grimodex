import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  exerciseNativeSummary,
  summaryTraces,
} from "../shared/authorDeclarationOutputs.testSupport.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => Promise<Envelope>>(),
);
vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  ipcMain: { handle: handlers.set.bind(handlers), on: vi.fn() },
}));
vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: vi.fn(),
}));

const root = path.resolve(__dirname, "..", "..");
const { Backend } = createRequire(import.meta.url)(
  path.join(root, "electron", "native", "grimodex-node", "grimodex-node.node"),
) as {
  Backend: new (dir: string) => NapiBackendLike;
};
const appData = realpathSync(
  mkdtempSync(path.join(os.tmpdir(), "grim-output-")),
);
const backend = new Backend(appData);
const sender = Object.assign(new EventEmitter(), {
  id: 37,
  isDestroyed: () => false,
  send: vi.fn(),
});
const invoke = (command: string, args: unknown) =>
  handlers.get(IPC.invoke)!({ sender }, command, args);
function ok(response: Envelope) {
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
let workspace: string;
// Native と同じプロセスでは SQLite の接続を開閉しない。
function writeFromAnotherProcess(sql: string) {
  execFileSync(
    process.execPath,
    [
      "--no-warnings",
      "-e",
      `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('PRAGMA busy_timeout=10000');
    db.exec(require('node:fs').readFileSync(0, 'utf8'));
    db.close();`,
      path.join(workspace, "grimodex.db"),
    ],
    { input: sql, timeout: 30_000 },
  );
}
const projectId = "output-project";
function checkSummary() {
  return exerciseNativeSummary(invoke, projectId, (available) =>
    writeFromAnotherProcess(
      available
        ? "ALTER TABLE undo_journal_unavailable RENAME TO undo_journal"
        : "ALTER TABLE undo_journal RENAME TO undo_journal_unavailable",
    ),
  );
}

const agentPayload = JSON.parse(
  readFileSync(
    path.join(
      root,
      "src/features/chat/turn/fixtures/openaiNativeAgentPayload.json",
    ),
    "utf8",
  ),
);
const streamEvents: { channel: string; payload: { streamId: string } }[] = [];
const requests: string[] = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req.setEncoding("utf8")) body += chunk;
  requests.push(
    `${req.method} ${req.url} ${JSON.stringify(req.rawHeaders)}\n${body}`,
  );
  const usage = { prompt_tokens: 1, completion_tokens: 1 };
  if (JSON.parse(body).stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: "ok" },
          },
        ],
        usage,
      }),
    );
  }
});

beforeAll(async () => {
  backend.onEvent((channel, payload) => {
    if (typeof channel === "string" && channel.includes(":stream-")) {
      streamEvents.push({ channel, payload: JSON.parse(String(payload)) });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  writeFileSync(
    path.join(appData, "ai-settings.json"),
    JSON.stringify({
      provider: "openai-compatible",
      model: "mock-model",
      ollamaEndpoint: "",
      openaiCompatibleEndpoints: [
        { id: "test", baseUrl: `http://127.0.0.1:${address.port}` },
      ],
      activeOpenaiCompatibleEndpointId: "test",
    }),
  );
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerIpcRouter(
    backend,
    {},
    {
      resolveApiKeyForRequest: () => "test-key",
      getApiKeyForRequest: () => "test-key",
    } as never,
    undefined,
    { active: false },
    gate,
  );
  const seed = ok(
    await invoke("seed_sample_workspace", {
      language: "ja",
      aiPolicy:
        '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    }),
  ) as { path: string; projectId: string };
  workspace = seed.path;
  ok(await invoke("open_workspace", { path: workspace }));
  writeFromAnotherProcess(`
    INSERT INTO projects(id, title, ai_policy) SELECT '${projectId}', 'Output project', ai_policy FROM projects WHERE id='${seed.projectId}';
    INSERT INTO events(id, project_id, title)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1543)
    SELECT 'output-event-' || printf('%06d', i), '${projectId}', 'output-title-' || printf('%06d', i) FROM n;`);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect(JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status).toBe(
    "closed",
  );
  rmSync(appData, { recursive: true, force: true });
});

it("an unavailable summary response carries no work text", async () => {
  await checkSummary();
  expect(requests).toHaveLength(0);
});

it.each([
  ["non-streaming", "send_chat_message"],
  ["streaming", "send_chat_message_stream"],
  ["inline", "send_inline_ai_stream"],
  ["agent", "send_agent_message"],
  ["edited title", "send_chat_message"],
] as const)(
  "keeps the summary out of the %s request",
  async (kind, command) => {
    requests.length = 0;
    if (kind === "edited title") {
      writeFromAnotherProcess(editedTitleSeed);
      const success = ok(
        await invoke("author_declaration_summary", { projectId: "project-1" }),
      );
      expect(summaryTraces("private-marker-http-note", [])).toEqual([
        "work text",
      ]);
      expect(JSON.stringify(success)).not.toContain("private-marker-");
      expect(success).toMatchObject({
        textSame: 0,
        titleOnlyDiffers: 1,
        noteOnlyDiffers: 0,
        titleAndNoteDiffer: 0,
        textNotComparable: 0,
        titleCompared: 1,
        noteCompared: 0,
      });
    } else {
      await checkSummary();
    }
    expect(requests).toHaveLength(0);
    const content = `HTTP-SAMPLE-${kind}`;
    const messages = [{ role: "user", content }];
    const executionId = randomUUID();
    const ids = {
      executionId,
      operationId: randomUUID(),
      parentExecutionId: null,
      pathId: `napi_${command}`,
    };
    const auditContext = {
      ...ids,
      expectedWorkspacePath: workspace,
      projectId: null,
    };
    await backend.aiAuditAppendBatch(
      workspace,
      null,
      [
        ["execution.started", { appVersion: "2.0.10" }],
        [
          "request.prepared",
          { credentialsExcluded: true, request: { messages } },
        ],
        [
          "request.dispatched",
          { dispatchBoundary: "before_electron_native_ipc_invoke" },
        ],
      ].map(([eventType, payload]) => ({
        ...ids,
        eventId: randomUUID(),
        timestamp: Date.now(),
        eventType,
        payload: { captureState: "complete", ...(payload as object) },
      })),
    );
    const agent =
      kind === "agent"
        ? {
            resolvedToolProtocol: "native",
            webSearch: null,
            tools: agentPayload.input.tools,
          }
        : {};
    const streaming = kind === "streaming" || kind === "inline";
    const response = ok(
      await invoke(command, {
        messages,
        model: "mock-model",
        auditContext,
        ...agent,
        ...(streaming ? { streamId: executionId } : {}),
      }),
    );
    if (streaming) expect(response).toBeNull();
    else expect(JSON.stringify(response)).toContain("ok");
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.join("\n")).toContain("POST /chat/completions");
    expect(requests.join("\n")).toContain(content);
    expect(
      summaryTraces(requests.join("\n"), kind === "edited title" ? [] : [1543]),
    ).toEqual([]);
    for (const request of requests) {
      const body = JSON.parse(request.slice(request.indexOf("\n") + 1));
      if (streaming) {
        expect(body.stream).toBe(true);
      } else {
        expect(body).not.toHaveProperty("stream");
      }
      if (kind === "agent") {
        expect(body.tools).toEqual(agentPayload.expected.tools);
      } else {
        expect(body).not.toHaveProperty("tools");
      }
    }
    if (streaming) {
      const prefix = kind === "inline" ? "inline-ai" : "chat";
      const events = () =>
        streamEvents.filter(({ payload }) => payload.streamId === executionId);
      await vi.waitFor(() => expect(events()).toHaveLength(2));
      expect(events()).toMatchObject([
        {
          channel: `${prefix}:stream-chunk`,
          payload: { block_type: "text", delta: "ok" },
        },
        {
          channel: `${prefix}:stream-done`,
          payload: {
            stop_reason: "end_turn",
            input_tokens: 1,
            output_tokens: 1,
          },
        },
      ]);
    }
  },
);

// Rust の合成試験と同じ提案・初版・計画を使い、現行版に回答を結び付ける。
const proposal = `{"eventId":"new:private-marker-http-proposal-id","title":"private-marker-http-proposal-title","note":null,"actuality":"actual","significance":"scene-level","semanticType":"event","evidenceAnchorIds":["anchor:one"],"evidenceDocumentRefs":["D000001"],"disclosure":{"secret":false,"revealDocumentRef":"D000001"},"unresolvedMetadata":{"participantSurfaces":[],"locationSurface":null,"temporalExpressions":[]}}`;
const editedTitleSeed = `
INSERT INTO projects(id,title,ai_policy) SELECT 'project-1','Edited title',ai_policy FROM projects WHERE id='output-project';
INSERT INTO tree_nodes(id,project_id,node_type,version,updated_at)
VALUES ('s1','project-1','scene',0,'2026-08-26T00:00:00.000Z');
INSERT INTO events(id,project_id,title,note,detail,version)
VALUES ('private-marker-http-event-id','project-1','private-marker-http-title','private-marker-http-note','private-marker-http-detail',2);
INSERT INTO scene_events(event_id,scene_id)
VALUES ('private-marker-http-event-id','s1');
INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,before_json,after_json,base_version,result_version,created_at)
VALUES ('private-marker-http-event-id-create','project-1','manual','event','private-marker-http-event-id','create',NULL,'{"eventData":{"id":"private-marker-http-event-id","projectId":"project-1","title":"A","note":"private-marker-http-note","version":1}}',0,1,'2026-08-26T00:00:00.000Z');
INSERT INTO undo_journal(id,project_id,surface,entity_kind,entity_id,op_kind,before_json,after_json,base_version,result_version,created_at)
VALUES ('private-marker-http-event-id-edit','project-1','manual','event','private-marker-http-event-id','update','{"eventData":{"id":"private-marker-http-event-id","projectId":"project-1","title":"A","note":"private-marker-http-note","version":1}}','{"eventData":{"id":"private-marker-http-event-id","projectId":"project-1","title":"private-marker-http-title","note":"private-marker-http-note","version":2}}',1,2,'2026-08-26T00:00:00.000Z');
INSERT INTO narrative_extraction_runs(id,project_id,surface_path_id,scope_json,spec_json,spec_digest,snapshot_digest,catalog_digest,status,created_at,completed_at)
VALUES ('R','project-1','chronicle.extract','{"sceneIds":["s1"]}','{"kind":"chronicle.extract.run-spec@2","domain":"chronicle","version":2,"taskChain":["source.snapshot@1","source.window-plan@1","chronicle.observe-events@1","evidence.resolve@1","chronicle.merge-local-observations@1","chronicle.cluster-event-observations@1","chronicle.synthesize-event@1","chronicle.match-existing-events@1","chronicle.plan-proposals@1"],"executionMode":"deterministic-fallback","existingEventsCatalogDigest":"sha256:2562105e076f3f2b270419daa014d2a494e616826e9a8a8c27cfc66c354428a0","coordinatorContractDigest":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}','sha256:cc64437efc1803da6227a4007fd75184d9ecb59acf7a9e696aeb56121bd9088f','sha256:605d3d6b2c036b8fdc69395cb952d55fc2feed6513ba72de0cba2e699dc8d39e','sha256:2562105e076f3f2b270419daa014d2a494e616826e9a8a8c27cfc66c354428a0','completed','2026-12-01T09:00:00Z','2026-12-01T10:00:00Z');
INSERT INTO narrative_extraction_tasks(id,run_id,task_kind,status,output_json,attempt_count,created_at)
VALUES ('R-task-8','R','chronicle.plan-proposals@1','completed','{"proposalSetId":"chronicle-plan-proposals:R:R-task-8","proposalCount":1}',1,'2026-12-01T09:00:00Z');
INSERT INTO narrative_extraction_attempts(id,task_id,attempt_number,status,started_at,output_json)
VALUES ('d272c08b-37b5-45ab-88be-cb1f2f686705','R-task-8',1,'completed','2026-12-01T09:00:00Z','{"proposalSetId":"chronicle-plan-proposals:R:R-task-8","proposalCount":1}');
INSERT INTO narrative_extraction_artifacts(id,run_id,task_id,attempt_id,artifact_kind,payload_json,payload_digest,created_at)
VALUES ('R-task-8-proposal-plan','R','R-task-8','d272c08b-37b5-45ab-88be-cb1f2f686705','chronicle.proposal-plan@1','{"proposalSetId":"chronicle-plan-proposals:R:R-task-8","proposals":[${proposal}],"planned":[{"proposal":${proposal},"match":{"status":"none"},"hypothesisId":"hypothesis:0"}]}','sha256:c5fd88c947d08279243f09ebd96be6c5afd4b562350296d8c3463cef1a44fb4b','2026-12-01T09:00:00Z');
INSERT INTO narrative_proposal_sets(id,run_id,project_id,set_kind,status,summary_json,created_at,updated_at)
VALUES ('chronicle-plan-proposals:R:R-task-8','R','project-1','chronicle.extract.review@1','draft','{"proposalCount":1,"surfacePathId":"chronicle.extract","chroniclePlanTaskBinding":{"kind":"chronicle.plan-proposal-set-binding@1","version":1,"taskId":"R-task-8","attemptId":"d272c08b-37b5-45ab-88be-cb1f2f686705","proposalSetId":"chronicle-plan-proposals:R:R-task-8","proposalManifestDigest":"sha256:dc315061092ef169857a0bc63cf5f2adb546e8a7e130caf65bd1cb8f3e361623"}}','2026-12-01T09:00:00Z','2026-12-01T09:00:00Z');
INSERT INTO narrative_proposals(id,proposal_set_id,proposal_key,kind,status,payload_json,current_revision_id,created_at,updated_at)
VALUES ('private-marker-http-proposal-id','chronicle-plan-proposals:R:R-task-8','new:private-marker-http-proposal-id:0','chronicle.create-event@1','rejected','${proposal}','current','2026-12-01T09:00:00Z','2026-12-01T09:00:00Z');
INSERT INTO narrative_proposal_revisions(id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,reconciliation_envelope_digest,created_at,created_by)
VALUES ('initial','private-marker-http-proposal-id',1,'${proposal}','{"changeKind":"add","effectiveMaterialBasis":{"evidenceSet":[{"quoteDigest":"quote:private-marker-http-proposal-id","sourceKey":"project:scene:s1"}]},"evidenceSet":[{"documentRef":"D000001","evidenceRef":"anchor:one","quote":"sealed evidence 0","quoteDigest":"sha256:6d4d05b2341c0a3092d9490be0063813b37e00bf077eae1758df9936d5c31ff5","revisionToken":"sha256:605d3d6b2c036b8fdc69395cb952d55fc2feed6513ba72de0cba2e699dc8d39e","sourceKey":"snapshot:R"}],"proposalSchemaId":"narrative.test","proposalSchemaVersion":"1","readSet":[{"inputRef":"snapshot:R","kind":"snapshot-document","revisionToken":"sha256:605d3d6b2c036b8fdc69395cb952d55fc2feed6513ba72de0cba2e699dc8d39e"}],"readSetDigest":"sha256:fc0f6ca05aabadfc622fa7199f0bdb65b2ce9598895fbf4c1e9a55efcb223149","reconcilerId":"test.reconciler","reconcilerVersion":"1.0.0","runId":"R","schemaVersion":1,"sourceBasis":[{"revisionToken":"sha256:605d3d6b2c036b8fdc69395cb952d55fc2feed6513ba72de0cba2e699dc8d39e","sourceKey":"snapshot:R","sourceKind":"snapshot-document"}],"taskId":"R-task-8"}','sha256:240ecf927479c1f08f318519490c7988dcd825f34d4c233bff5093722af02b70','2026-12-01T09:00:00Z','system');
INSERT INTO narrative_proposal_revisions(id,proposal_id,revision_number,payload_json,reconciliation_envelope_json,reconciliation_envelope_digest,created_at,created_by)
SELECT 'current',proposal_id,2,json_set(payload_json,'$.note','private-marker-http-note','$.eventId','private-marker-http-proposal-event'),
    reconciliation_envelope_json,NULL,'2026-12-01T10:00:01Z','test'
    FROM narrative_proposal_revisions WHERE id='initial';
INSERT INTO narrative_proposal_decisions(id,proposal_id,revision_id,decision,decision_json,created_by,created_at,actor_kind)
VALUES ('private-marker-http-proposal-id-answer','private-marker-http-proposal-id','current','rejected','{"probableDuplicateChoice":"skip-as-same","existingEventId":"private-marker-http-event-id"}','test','2026-12-01T10:00:00Z','human');
`;
