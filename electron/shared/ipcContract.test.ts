/**
 * ipcContract の純関数部の単体テスト（設計書 §8 S4:
 * allowlist / envelope / 引数アダプタ）。node 環境（vitest.electron.config.ts）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { CONTRACT_WHITESPACE_CODE_POINTS } from "../../src/features/narrative-semantic-core/contracts/contractString.js";
import type {
  AGENT_RUN_RESUME_COMMANDS,
  AgentRunResumeResponses,
} from "./agentRunResumeWire.js";

import {
  BACKEND_EVENT_CHANNEL_ALLOWLIST,
  bindCanonicalAuthorityContext,
  classifyKnownIpcError,
  clampZoomFactor,
  dispatchInvoke,
  EVENT_CHANNEL_ALLOWLIST,
  IPC_BACKEND_UNAVAILABLE_MARKER,
  IPC_UNIMPLEMENTED_MARKER,
  MASTRA_AGENT_WRITE_COMPLETED_EVENT,
  parseMastraAgentWriteCompletedEvent,
  isAllowedBackendEventChannel,
  isAllowedEventChannel,
  isAllowedMainEventChannel,
  isAllowedRendererEventChannel,
  isSafeExternalUrl,
  MAIN_EVENT_CHANNEL_ALLOWLIST,
  MAIN_GRANT_SIDECAR,
  NAPI_COMMANDS,
  RENDERER_EVENT_CHANNEL_ALLOWLIST,
  resolveRequiredAiKeyAndSettings,
  runAiAuditAppendBatch,
  SHELL_COMMAND_NAMES,
  toErrorString,
  TREE_NODE_RESTORE_STATE_KEYS,
  unimplementedError,
} from "./ipcContract.js";
import type {
  CodexEntityIdentityReviewFlags,
  NapiBackendLike,
  ShellCommandHandlers,
} from "./ipcContract.js";

describe("Gate A2 IPC contract", () => {
  it.each([
    "agent_approval_begin",
    "agent_approval_answer",
    "agent_approval_get",
  ])("registers %s once as a shell command", (command) => {
    expect(SHELL_COMMAND_NAMES.filter((name) => name === command)).toEqual([
      command,
    ]);
    expect(Object.hasOwn(NAPI_COMMANDS, command)).toBe(false);
  });

  it("allows the approval change event from main", () => {
    const channel = "agent-approval:changed";
    expect(MAIN_EVENT_CHANNEL_ALLOWLIST).toContain(channel);
    expect(isAllowedBackendEventChannel(channel)).toBe(false);
    expect(isAllowedRendererEventChannel(channel)).toBe(false);
  });
});

it("中断 Run の読み取りハンドラはコマンドごとの応答型を持つ", () => {
  type Status = typeof AGENT_RUN_RESUME_COMMANDS.interruptedStatus;
  type Content = typeof AGENT_RUN_RESUME_COMMANDS.interruptedContent;
  expectTypeOf<
    NonNullable<ShellCommandHandlers[Status]>
  >().returns.toEqualTypeOf<Promise<AgentRunResumeResponses[Status]>>();
  expectTypeOf<
    NonNullable<ShellCommandHandlers[Content]>
  >().returns.toEqualTypeOf<Promise<AgentRunResumeResponses[Content]>>();
});

// ─────────────────────────────────────────────────────────────────────────────
// フェイク Backend（呼び出し記録 + JSON 文字列返し = napi ワイヤと同形）
// ─────────────────────────────────────────────────────────────────────────────

interface Call {
  method: string;
  args: unknown[];
}

const restoreOutcomeWire = JSON.stringify({
  status: "restored",
  operationOutcome: "succeeded",
  contentEffect: "replaced",
  lifecycle: {
    schemaVersion: 1,
    revision: 4,
    status: "ready",
    bindingToken: "restore-token",
    activation: "ready",
  },
  activation: "ready",
});

function mutationIdentity(requestId: string, projectId = "p1") {
  return {
    projectId,
    requestId,
    sessionId: "ipc-contract-session",
    eventUid: `event-${requestId}`,
    origin: "human",
    authorityRoute: "human-direct",
    caller: "manual-wrapper",
    controls: [
      "runtime-policy",
      "actor-context",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
    provenance: null,
    writesAuthorityProtectedField: false,
    originalTransactionId: null,
    undoJournalId: null,
  } as const;
}

function scanPublishIdentity(
  requestId = "scan-publish-request-1",
  projectId = "project-1",
) {
  return {
    projectId,
    requestId,
    sessionId: "scan-publish-session-1",
    eventUid: "scan-publish-event-1",
    origin: "import",
    authorityRoute: "import-apply",
    caller: "import-session",
    controls: [
      "import-policy",
      "source-package-evidence",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
    provenance: null,
    writesAuthorityProtectedField: false,
    originalTransactionId: null,
    undoJournalId: null,
  } as const;
}

/** 必須キー欠落ケースを組み立てる（テスト用の最小 omit）。 */
function omitKey<T extends Record<string, unknown>>(
  source: T,
  key: keyof T & string,
): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...source };
  delete clone[key];
  return clone;
}

// Gate C2-T1 Attention typed writer の wire 契約
// （actor identity 必須 / requestId による idempotency / expectedVersion の OCC）。
const MAINTENANCE_ATTENTION_SET_PAYLOAD = {
  projectId: "project-1",
  findingKey: "finding-1",
  disposition: "snoozed",
  materialBasisDigest: "digest-1",
  actorId: "actor-1",
  requestId: "req-attention-1",
  expectedVersion: 0,
};

const MAINTENANCE_ATTENTION_CLEAR_PAYLOAD = {
  projectId: "project-1",
  findingKey: "finding-1",
  actorId: "actor-1",
  requestId: "req-attention-2",
  expectedVersion: 3,
};

// Gate C2 dependency-repair の wire 契約。run kind policy が
// requiredPreconditions: stable-request-id / sameRequestIdReuse:
// idempotent-replay を宣言しているので、preview / apply どちらでも
// requestId（再送の同一性）と actorId（承認者）が必須。
const REPAIR_DEPENDENCY_PREVIEW_PAYLOAD = {
  projectId: "project-1",
  verifyRunId: "verify-1",
  requestId: "req-repair-1",
  actorId: "actor-1",
};

const REPAIR_DEPENDENCY_APPLY_PAYLOAD = {
  ...REPAIR_DEPENDENCY_PREVIEW_PAYLOAD,
  apply: true,
  planDigest: "sha256:abc",
  leaseOwner: "renderer-session-1",
};

// agent_writes 系の代表返り値（AgentWriteResult / ProseStageResult、camelCase）。
const AGENT_WRITE_RESULT = Promise.resolve(
  '{"entityId":"e1","version":1,"changeEventUid":"ce1","undoJournalId":"uj1"}',
);
const CHRONICLE_BULK_RESULT = Promise.resolve(
  '{"eventResults":[],"sceneResults":[],"changeEventUid":"ce1","undoJournalId":"uj1"}',
);
const PROSE_STAGE_RESULT = Promise.resolve(
  '{"stagingId":"st1","sceneId":"s1","status":"proposed"}',
);
const IME_EXPORT_STATUS_VALUE = {
  rootPath: "/tmp/grimodex/ime",
  consumers: [],
  activeProjectId: "p1",
  exportedProjectCount: 1,
  effectiveEnabled: true,
};
const IME_EXPORT_STATUS = Promise.resolve(
  JSON.stringify(IME_EXPORT_STATUS_VALUE),
);

function fakeBackend(overrides: Partial<NapiBackendLike> = {}): {
  backend: NapiBackendLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const record =
    (method: string, result: unknown) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return result;
    };
  const backend: NapiBackendLike = {
    dbExecute: record("dbExecute", Promise.resolve('{"rows":[[1]]}')) as never,
    dbExecuteBatch: record(
      "dbExecuteBatch",
      Promise.resolve('{"rows":[]}'),
    ) as never,
    narrativeRuntimePolicyGet: record(
      "narrativeRuntimePolicyGet",
      Promise.resolve(
        '{"runtimeMode":"review-only","maintenanceEnabled":false,"genericImportEnabled":false,"backgroundAiEnabled":false,"version":1,"effectiveMode":"review-only","maintenancePreviewAllowed":false}',
      ),
    ) as never,
    narrativeRuntimePolicySet: record(
      "narrativeRuntimePolicySet",
      Promise.resolve(
        '{"runtimeMode":"manual-apply","maintenanceEnabled":false,"genericImportEnabled":false,"backgroundAiEnabled":false,"version":2,"effectiveMode":"manual-apply","maintenancePreviewAllowed":false}',
      ),
    ) as never,
    saveSceneBodyBundle: record(
      "saveSceneBodyBundle",
      Promise.resolve(
        '{"placedBeatPreview":null,"unplacedBeatPreview":null,"contentVersion":2,"contentUpdatedAt":"2026-07-28T00:00:00.000Z","dbTransactionCount":1,"foreshadowRows":[]}',
      ),
    ) as never,
    runtimePerformanceSeed: record(
      "runtimePerformanceSeed",
      Promise.resolve(
        '{"fixtureId":"runtime-fixture","insertedRowCount":3,"dbTransactionCount":1,"historySideEffectCount":0}',
      ),
    ) as never,
    vacuumDatabase: record(
      "vacuumDatabase",
      Promise.resolve(undefined),
    ) as never,
    openWorkspace: record(
      "openWorkspace",
      Promise.resolve(
        '{"status":"ready","workspace":{"name":"ws","isExisting":true,"workspaceId":"workspace-id"}}',
      ),
    ) as never,
    validateWorkspacePath: record("validateWorkspacePath", true) as never,
    getGlobalSettings: record(
      "getGlobalSettings",
      Promise.resolve('{"uiScale":100}'),
    ) as never,
    saveGlobalSettings: record(
      "saveGlobalSettings",
      Promise.resolve(undefined),
    ) as never,
    timelapseAppendBatch: record(
      "timelapseAppendBatch",
      Promise.resolve('{"insertedCount":1,"tailSequence":2,"tailHash":"h"}'),
    ) as never,
    timelapseGenesisBaselinesAppend: record(
      "timelapseGenesisBaselinesAppend",
      Promise.resolve(
        '{"insertedCount":2,"skippedExistingBaselineCount":1,"skippedExistingBodyStepCount":1}',
      ),
    ) as never,
    timelapseBodyBaselinesAppend: record(
      "timelapseBodyBaselinesAppend",
      Promise.resolve(
        '{"insertedCount":2,"skippedExistingCount":1,"anchorSequence":7,"anchorTimestamp":1800000000000}',
      ),
    ) as never,
    timelapseHistoryPurge: record(
      "timelapseHistoryPurge",
      Promise.resolve('{"deletedEventCount":3,"deletedSnapshotCount":2}'),
    ) as never,
    timelapseEnabledSet: record(
      "timelapseEnabledSet",
      Promise.resolve('{"enabled":true}'),
    ) as never,
    timelapseLayoutSnapshotRecord: record(
      "timelapseLayoutSnapshotRecord",
      Promise.resolve(
        '{"inserted":true,"anchorSequence":7,"anchorTimestamp":1800000000000}',
      ),
    ) as never,
    aiAuditAppendBatch: record(
      "aiAuditAppendBatch",
      Promise.resolve(
        '{"insertedCount":2,"tailSequence":2,"tailHash":"audit-h"}',
      ),
    ) as never,
    aiAuditClaimCliDispatch: record(
      "aiAuditClaimCliDispatch",
      Promise.resolve(
        '{"insertedCount":1,"tailSequence":4,"tailHash":"claim-h"}',
      ),
    ) as never,
    aiAuditReadSnapshot: record(
      "aiAuditReadSnapshot",
      Promise.resolve(
        '{"scopeId":"project:p1","projectId":"p1","afterSequence":0,"highWaterSequence":2,"highWaterHash":"audit-h","nextAfterSequence":null,"events":[]}',
      ),
    ) as never,
    aiAuditVerify: record(
      "aiAuditVerify",
      Promise.resolve(
        '{"ok":true,"verifiedThroughSequence":2,"brokenAtSequence":null,"reason":null,"tailHash":"audit-h"}',
      ),
    ) as never,
    // IME 連携 Phase 2（Status DTO は JSON 文字列、clear/remove は unit）
    imeExportRefresh: record("imeExportRefresh", IME_EXPORT_STATUS) as never,
    imeExportSetActiveProject: record(
      "imeExportSetActiveProject",
      IME_EXPORT_STATUS,
    ) as never,
    imeExportDeactivateOnExit: record(
      "imeExportDeactivateOnExit",
      undefined,
    ) as never,
    imeExportGetStatus: record(
      "imeExportGetStatus",
      IME_EXPORT_STATUS,
    ) as never,
    imeExportClearAll: record(
      "imeExportClearAll",
      Promise.resolve(undefined),
    ) as never,
    imeExportRemoveProject: record(
      "imeExportRemoveProject",
      Promise.resolve(undefined),
    ) as never,
    // trash_bin commands（create/list は SELECT * の snake_case 生行）
    trashBinCreate: record(
      "trashBinCreate",
      Promise.resolve('{"id":"t1","preview_text":"消した文字屑"}'),
    ) as never,
    trashBinRestore: record(
      "trashBinRestore",
      Promise.resolve('{"newId":"restored-scene:t1","brokenLinks":[]}'),
    ) as never,
    trashBinList: record(
      "trashBinList",
      Promise.resolve('[{"id":"t1","preview_text":"消した文字屑"}]'),
    ) as never,
    trashBinDelete: record(
      "trashBinDelete",
      Promise.resolve(undefined),
    ) as never,
    trashBinClearAll: record(
      "trashBinClearAll",
      Promise.resolve(undefined),
    ) as never,
    trashBinPrune: record("trashBinPrune", Promise.resolve("42")) as never,
    // integrity / FTS 6 コマンド（Phase 3 バッチ1）
    ftsOptimize: record("ftsOptimize", Promise.resolve(undefined)) as never,
    ftsRebuild: record("ftsRebuild", Promise.resolve(undefined)) as never,
    ftsRebuildEn: record("ftsRebuildEn", Promise.resolve(undefined)) as never,
    ftsSearch: record(
      "ftsSearch",
      Promise.resolve('[{"sourceType":"scene","id":"s1"}]'),
    ) as never,
    integrityCheck: record(
      "integrityCheck",
      Promise.resolve('{"orphans":0}'),
    ) as never,
    repairIntegrity: record(
      "repairIntegrity",
      Promise.resolve('{"repaired":0}'),
    ) as never,
    // lint / reorder / fonts（Phase 3 バッチ1b）
    lintText: record(
      "lintText",
      Promise.resolve('{"diagnostics":[]}'),
    ) as never,
    segmentBunsetsu: record(
      "segmentBunsetsu",
      Promise.resolve('[{"start":0,"end":3,"surface":"走れ"}]'),
    ) as never,
    listSystemFonts: record(
      "listSystemFonts",
      Promise.resolve('["Noto Sans JP"]'),
    ) as never,
    // codex 名寄せマッチャ（Phase 3 バッチ1c）
    codexRebuildMatcher: record(
      "codexRebuildMatcher",
      Promise.resolve("m1"),
    ) as never,
    codexMatchText: record(
      "codexMatchText",
      Promise.resolve(
        '[{"entryId":"c1","entryName":"太郎","entryType":"character","from":0,"to":2}]',
      ),
    ) as never,
    chronicleEventRecordComparison: record(
      "chronicleEventRecordComparison",
      Promise.resolve("null"),
    ) as never,
    codexRelationExtractionRecordIds: record(
      "codexRelationExtractionRecordIds",
      Promise.resolve("[]"),
    ) as never,
    chronicleAiEventList: record(
      "chronicleAiEventList",
      Promise.resolve("[]"),
    ) as never,
    codexStateHistoryList: record(
      "codexStateHistoryList",
      Promise.resolve('{"items":[],"nextCursor":null}'),
    ) as never,
    extractCodexCandidates: record(
      "extractCodexCandidates",
      Promise.resolve(
        '[{"surface":"京都","lemma":"京都","count":2,"firstSceneId":"s1","context":"京都へ行った。"}]',
      ),
    ) as never,
    extractCodexEntitySeeds: record(
      "extractCodexEntitySeeds",
      Promise.resolve(
        JSON.stringify({
          schemaVersion: 1,
          seeds: [
            {
              seedId: "CES1-deadbeef",
              surface: "京都",
              normalizedSurface: "京都",
              occurrences: [
                {
                  sourceRef: "S000001",
                  quote: "京都",
                  canonicalRange: { start: 2, end: 4 },
                  context: { prefix: "🎉", suffix: "へ行った。" },
                },
              ],
              features: {
                occurrenceCount: 1,
                appearsAsProperName: true,
                appearsInDialogue: false,
                appearsInNarration: true,
              },
            },
          ],
        }),
      ),
    ) as never,
    // plot_threads 8 コマンド（Phase 3 バッチ1 — napi は SELECT * の生行 =
    // snake_case 列名 / Vec<Value> を返す）
    plotThreadCreate: record(
      "plotThreadCreate",
      Promise.resolve('{"id":"pt1","project_id":"p1","name":"糸"}'),
    ) as never,
    plotThreadUpdate: record(
      "plotThreadUpdate",
      Promise.resolve('{"id":"pt1","name":"改名"}'),
    ) as never,
    plotThreadDelete: record(
      "plotThreadDelete",
      Promise.resolve(
        '{"id":"pt1","deleted":true,"maintenanceTransactionId":"plot-delete-tx"}',
      ),
    ) as never,
    plotThreadList: record(
      "plotThreadList",
      Promise.resolve('[{"id":"pt1","name":"糸"}]'),
    ) as never,
    plotThreadLinkCreate: record(
      "plotThreadLinkCreate",
      Promise.resolve('{"id":"pl1","thread_id":"pt1","node_id":"s1"}'),
    ) as never,
    plotThreadBranchCreate: record(
      "plotThreadBranchCreate",
      Promise.resolve(
        '{"id":"pb1","project_id":"p1","from_thread_id":"pt1","to_thread_id":"pt2","at_node_id":"s1","kind":"branch"}',
      ),
    ) as never,
    plotThreadBranchUpdate: record(
      "plotThreadBranchUpdate",
      Promise.resolve(
        '{"id":"pb1","project_id":"p1","from_thread_id":"pt1","to_thread_id":"pt2","at_node_id":"s2","kind":"branch","version":1}',
      ),
    ) as never,
    plotThreadBranchDelete: record(
      "plotThreadBranchDelete",
      Promise.resolve('{"id":"pb1","deleted":true}'),
    ) as never,
    plotThreadMoveMarkerBundle: record(
      "plotThreadMoveMarkerBundle",
      Promise.resolve(
        '{"id":"move-1","marker":{"id":"pl1","threadId":"pt2","nodeId":"s2","phaseType":"turn","note":null,"sortOrder":null,"createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-02T00:00:00.000Z"},"branches":[],"deletedBranchIds":[],"__idempotency":{"replayed":false,"entityPresent":true}}',
      ),
    ) as never,
    plotThreadRestoreSnapshot: record(
      "plotThreadRestoreSnapshot",
      Promise.resolve(
        '{"id":"restore-1","thread":null,"links":[],"branches":[],"__idempotency":{"replayed":false,"entityPresent":true}}',
      ),
    ) as never,
    plotThreadDeleteSnapshot: record(
      "plotThreadDeleteSnapshot",
      Promise.resolve(
        '{"id":"delete-1","deleted":true,"__idempotency":{"replayed":false,"entityPresent":true}}',
      ),
    ) as never,
    plotThreadLinkUpdate: record(
      "plotThreadLinkUpdate",
      Promise.resolve('{"id":"pl1","thread_id":"pt2"}'),
    ) as never,
    plotThreadLinkDelete: record(
      "plotThreadLinkDelete",
      Promise.resolve(
        '{"id":"pl1","deleted":true,"maintenanceTransactionId":"plot-link-delete-tx"}',
      ),
    ) as never,
    plotThreadListLinks: record(
      "plotThreadListLinks",
      Promise.resolve('[{"id":"pl1","thread_id":"pt1"}]'),
    ) as never,
    // foreshadow 20 コマンド（Phase 3 バッチ1）
    foreshadowCreate: record(
      "foreshadowCreate",
      Promise.resolve('{"id":"f1","project_id":"p1","title":"伏線"}'),
    ) as never,
    foreshadowUpdate: record(
      "foreshadowUpdate",
      Promise.resolve(
        '{"id":"f1","project_id":"p1","title":"改名","version":1}',
      ),
    ) as never,
    foreshadowDelete: record(
      "foreshadowDelete",
      Promise.resolve(
        '{"entityId":"f1","projectId":"p1","version":1,"changeEventUid":"ce1","undoJournalId":"uj1","maintenanceTransactionId":"foreshadow-delete-tx"}',
      ),
    ) as never,
    foreshadowListWithLabels: record(
      "foreshadowListWithLabels",
      Promise.resolve('{"foreshadows":[],"setups":[]}'),
    ) as never,
    foreshadowListOpenForContext: record(
      "foreshadowListOpenForContext",
      Promise.resolve('{"foreshadows":[],"setups":[]}'),
    ) as never,
    foreshadowGetSceneInfo: record(
      "foreshadowGetSceneInfo",
      Promise.resolve('{"setupForeshadowIds":[],"payoffForeshadowIds":[]}'),
    ) as never,
    foreshadowGetSceneContext: record(
      "foreshadowGetSceneContext",
      Promise.resolve('{"setups":[],"payoffs":[],"setupSceneRows":[]}'),
    ) as never,
    foreshadowListByCodexEntry: record(
      "foreshadowListByCodexEntry",
      Promise.resolve('{"foreshadows":[],"setups":[]}'),
    ) as never,
    foreshadowGetChapterStats: record(
      "foreshadowGetChapterStats",
      Promise.resolve(
        '{"scenes":[],"setupsOnScenes":[],"payoffForeshadows":[],"relatedForeshadows":[],"relatedSetups":[]}',
      ),
    ) as never,
    foreshadowGetSetup: record(
      "foreshadowGetSetup",
      Promise.resolve('{"id":"su1","is_orphan":0}'),
    ) as never,
    foreshadowUpdateSetup: record(
      "foreshadowUpdateSetup",
      Promise.resolve('{"id":"f1","project_id":"p1","version":1}'),
    ) as never,
    foreshadowGet: record(
      "foreshadowGet",
      Promise.resolve('{"foreshadow":{"id":"f1"},"setups":[]}'),
    ) as never,
    foreshadowLinkCodex: record(
      "foreshadowLinkCodex",
      Promise.resolve('{"id":"f1","project_id":"p1","version":1}'),
    ) as never,
    foreshadowUnlinkCodex: record(
      "foreshadowUnlinkCodex",
      Promise.resolve('{"id":"f1","project_id":"p1","version":2}'),
    ) as never,
    foreshadowListLinkedCodex: record(
      "foreshadowListLinkedCodex",
      Promise.resolve('[{"id":"c1","name":"太郎"}]'),
    ) as never,
    foreshadowSetSetupStrength: record(
      "foreshadowSetSetupStrength",
      Promise.resolve('{"id":"f1","project_id":"p1","version":1}'),
    ) as never,
    foreshadowSetupCreateAi: record(
      "foreshadowSetupCreateAi",
      Promise.resolve('{"id":"f1","project_id":"p1","version":1}'),
    ) as never,
    foreshadowResolveOrphan: record(
      "foreshadowResolveOrphan",
      Promise.resolve(
        '{"setupId":"new-setup-id","foreshadow":{"id":"f1","project_id":"p1","version":1}}',
      ),
    ) as never,
    foreshadowSaveAnchorsForScene: record(
      "foreshadowSaveAnchorsForScene",
      Promise.resolve('[{"id":"f1","project_id":"p1","version":1}]'),
    ) as never,
    foreshadowLoadAnchorsForScene: record(
      "foreshadowLoadAnchorsForScene",
      Promise.resolve(
        '[{"from":10,"to":20,"markName":"foreshadowSetup","attrs":{"setupId":"su1","foreshadowId":"f1"}}]',
      ),
    ) as never,
    // agent_writes 19 コマンド（tracked write result は camelCase）
    agentCodexCreate: record("agentCodexCreate", AGENT_WRITE_RESULT) as never,
    agentCodexUpdate: record("agentCodexUpdate", AGENT_WRITE_RESULT) as never,
    agentCodexDelete: record("agentCodexDelete", AGENT_WRITE_RESULT) as never,
    codexCreate: record("codexCreate", AGENT_WRITE_RESULT) as never,
    codexUpdate: record("codexUpdate", AGENT_WRITE_RESULT) as never,
    codexDelete: record("codexDelete", AGENT_WRITE_RESULT) as never,
    codexMutate: record("codexMutate", AGENT_WRITE_RESULT) as never,
    agentCodexMutate: record("agentCodexMutate", AGENT_WRITE_RESULT) as never,
    agentWriteBundle: record("agentWriteBundle", AGENT_WRITE_RESULT) as never,
    agentSnippetCreate: record(
      "agentSnippetCreate",
      AGENT_WRITE_RESULT,
    ) as never,
    snippetCreate: record("snippetCreate", AGENT_WRITE_RESULT) as never,
    snippetUpdate: record("snippetUpdate", AGENT_WRITE_RESULT) as never,
    snippetDelete: record("snippetDelete", AGENT_WRITE_RESULT) as never,
    agentProposeSceneBody: record(
      "agentProposeSceneBody",
      PROSE_STAGE_RESULT,
    ) as never,
    agentAcceptProseStage: record(
      "agentAcceptProseStage",
      PROSE_STAGE_RESULT,
    ) as never,
    agentDiscardProseStage: record(
      "agentDiscardProseStage",
      PROSE_STAGE_RESULT,
    ) as never,
    agentApplyUndoJournal: record(
      "agentApplyUndoJournal",
      Promise.resolve('{"ok":true}'),
    ) as never,
    agentForeshadowCreate: record(
      "agentForeshadowCreate",
      AGENT_WRITE_RESULT,
    ) as never,
    agentForeshadowUpdate: record(
      "agentForeshadowUpdate",
      AGENT_WRITE_RESULT,
    ) as never,
    agentEventCreate: record("agentEventCreate", AGENT_WRITE_RESULT) as never,
    agentEventUpdate: record("agentEventUpdate", AGENT_WRITE_RESULT) as never,
    agentEventDelete: record("agentEventDelete", AGENT_WRITE_RESULT) as never,
    eventCreate: record("eventCreate", AGENT_WRITE_RESULT) as never,
    eventUpdate: record("eventUpdate", AGENT_WRITE_RESULT) as never,
    eventDelete: record("eventDelete", AGENT_WRITE_RESULT) as never,
    agentChronicleBulkMutate: record(
      "agentChronicleBulkMutate",
      CHRONICLE_BULK_RESULT,
    ) as never,
    chronicleBulkMutate: record(
      "chronicleBulkMutate",
      CHRONICLE_BULK_RESULT,
    ) as never,
    agentEventSetParticipants: record(
      "agentEventSetParticipants",
      AGENT_WRITE_RESULT,
    ) as never,
    eventParticipantsSet: record(
      "eventParticipantsSet",
      AGENT_WRITE_RESULT,
    ) as never,
    agentSceneEventLink: record(
      "agentSceneEventLink",
      AGENT_WRITE_RESULT,
    ) as never,
    sceneEventLink: record("sceneEventLink", AGENT_WRITE_RESULT) as never,
    agentSceneEventLinkBatch: record(
      "agentSceneEventLinkBatch",
      AGENT_WRITE_RESULT,
    ) as never,
    sceneEventLinkBatch: record(
      "sceneEventLinkBatch",
      AGENT_WRITE_RESULT,
    ) as never,
    agentSceneEventSetKind: record(
      "agentSceneEventSetKind",
      AGENT_WRITE_RESULT,
    ) as never,
    agentSceneEventUnlink: record(
      "agentSceneEventUnlink",
      AGENT_WRITE_RESULT,
    ) as never,
    sceneEventUnlink: record("sceneEventUnlink", AGENT_WRITE_RESULT) as never,
    agentEventRelationAdd: record(
      "agentEventRelationAdd",
      AGENT_WRITE_RESULT,
    ) as never,
    eventRelationAdd: record("eventRelationAdd", AGENT_WRITE_RESULT) as never,
    agentEventRelationRemove: record(
      "agentEventRelationRemove",
      AGENT_WRITE_RESULT,
    ) as never,
    eventRelationRemove: record(
      "eventRelationRemove",
      AGENT_WRITE_RESULT,
    ) as never,
    aiTreePlanApply: record(
      "aiTreePlanApply",
      Promise.resolve(
        '{"versions":[{"id":"scene-1","version":2}],"changeEventUid":"event-1","maintenanceTransactionId":"tx-1","undoJournalId":"journal-1"}',
      ),
    ) as never,
    aiTreePlanUndo: record(
      "aiTreePlanUndo",
      Promise.resolve(
        '{"versions":[{"id":"scene-1","version":3}],"changeEventUid":"event-2","maintenanceTransactionId":"tx-2","undoJournalId":"journal-1"}',
      ),
    ) as never,
    treeNodeCreate: record(
      "treeNodeCreate",
      Promise.resolve('{"id":"node-1","projectId":"p1","version":0}'),
    ) as never,
    treeNodeDelete: record(
      "treeNodeDelete",
      Promise.resolve(undefined),
    ) as never,
    treeNodePatch: record(
      "treeNodePatch",
      Promise.resolve('{"id":"node-1","projectId":"p1","version":1}'),
    ) as never,
    temporalScenePatch: record(
      "temporalScenePatch",
      Promise.resolve('{"sceneId":"scene-1","version":1,"updatedAt":"now"}'),
    ) as never,
    narrativeExtractionCaptureWorkspaceBinding: record(
      "narrativeExtractionCaptureWorkspaceBinding",
      Promise.resolve(
        '{"authorityId":"workspace:a","generation":1,"authorityInstanceId":"1"}',
      ),
    ) as never,
    narrativeExtractionCreateRun: record(
      "narrativeExtractionCreateRun",
      Promise.resolve('{"runId":"r1","status":"running","taskIds":[]}'),
    ) as never,
    narrativeExtractionGetRun: record(
      "narrativeExtractionGetRun",
      Promise.resolve('{"run":{"runId":"r1"},"tasks":[],"taskCounts":{}}'),
    ) as never,
    narrativeExtractionListResumableRuns: record(
      "narrativeExtractionListResumableRuns",
      Promise.resolve(
        '[{"runId":"r1","projectId":"p1","surfacePathId":"chronicle.extract","status":"completed","snapshotDigest":null,"createdAt":"2026-01-01T00:00:00.000Z","startedAt":null,"completedAt":null}]',
      ),
    ) as never,
    narrativeExtractionResolveCodexCatalogRevision: record(
      "narrativeExtractionResolveCodexCatalogRevision",
      Promise.resolve(
        '{"sourceKind":"codex-catalog","sourceKey":"project:codex-catalog:p1","revisionToken":"sha256:00"}',
      ),
    ) as never,
    narrativeExtractionIsRunResumableForReview: record(
      "narrativeExtractionIsRunResumableForReview",
      Promise.resolve(
        '{"runId":"r1","projectId":"p1","surfacePathId":"chronicle.extract","resumable":true}',
      ),
    ) as never,
    narrativeExtractionListChronicleTaskResumeCandidates: record(
      "narrativeExtractionListChronicleTaskResumeCandidates",
      Promise.resolve("[]"),
    ) as never,
    narrativeExtractionListSceneProposals: record(
      "narrativeExtractionListSceneProposals",
      Promise.resolve('{"items":[],"nextCursor":null,"limit":20}'),
    ) as never,
    narrativeExtractionListRedecidableProposals: record(
      "narrativeExtractionListRedecidableProposals",
      Promise.resolve('{"items":[],"total":0,"nextCursor":null,"limit":20}'),
    ) as never,
    narrativeExtractionCancelRun: record(
      "narrativeExtractionCancelRun",
      Promise.resolve('{"runId":"r1","status":"cancelled"}'),
    ) as never,
    narrativeExtractionClaimTask: record(
      "narrativeExtractionClaimTask",
      Promise.resolve('{"claimed":false}'),
    ) as never,
    narrativeExtractionFinishTask: record(
      "narrativeExtractionFinishTask",
      Promise.resolve('{"taskId":"t1","attemptId":"a1","status":"completed"}'),
    ) as never,
    narrativeExtractionFailTask: record(
      "narrativeExtractionFailTask",
      Promise.resolve('{"taskId":"t1","attemptId":"a1","status":"failed"}'),
    ) as never,
    narrativeExtractionSaveProposalSet: record(
      "narrativeExtractionSaveProposalSet",
      Promise.resolve('{"proposalSetId":"ps1","proposals":[]}'),
    ) as never,
    narrativeExtractionCreateHumanDerivedRevision: record(
      "narrativeExtractionCreateHumanDerivedRevision",
      Promise.resolve(
        '{"proposalId":"p1","revisionId":"rv2","revisionNumber":2,"originKind":"enveloped","createdBy":"human","reconciliationEnvelopeDigest":"sha256:revision","currentRevisionId":"rv2","status":"unreviewed"}',
      ),
    ) as never,
    narrativeExtractionGetRunReviewBundle: record(
      "narrativeExtractionGetRunReviewBundle",
      Promise.resolve(
        '{"runId":"r1","projectId":"p1","artifacts":[],"proposalSet":null,"proposals":[]}',
      ),
    ) as never,
    narrativeExtractionAppendRevision: record(
      "narrativeExtractionAppendRevision",
      Promise.resolve(
        '{"proposalId":"p1","revisionId":"rv1","revisionNumber":2,"status":"unreviewed"}',
      ),
    ) as never,
    narrativeExtractionAppendDecision: record(
      "narrativeExtractionAppendDecision",
      Promise.resolve(
        '{"decisionId":"d1","proposalId":"p1","revisionId":"rv1","decision":"approved","status":"approved"}',
      ),
    ) as never,
    narrativeExtractionAppendHumanDecision: record(
      "narrativeExtractionAppendHumanDecision",
      Promise.resolve(
        '{"decisionId":"d1","proposalId":"p1","revisionId":"rv1","decision":"approved","status":"approved"}',
      ),
    ) as never,
    narrativeExtractionChronicleBulkApprove: record(
      "narrativeExtractionChronicleBulkApprove",
      Promise.resolve(
        '{"approved":[],"skipped":[],"failed":[],"stopped":false}',
      ),
    ) as never,
    narrativeExtractionReapproveAppliedProposals: record(
      "narrativeExtractionReapproveAppliedProposals",
      Promise.resolve(
        '{"approved":[],"skipped":[],"failed":[],"stopped":false}',
      ),
    ) as never,
    narrativeExtractionReviseAndDecide: record(
      "narrativeExtractionReviseAndDecide",
      Promise.resolve(
        '{"proposalId":"p1","revisionId":"rv2","revisionNumber":2,"decisionId":"d1","decision":"approved","status":"approved"}',
      ),
    ) as never,
    narrativeExtractionReviseAndDecideAsHuman: record(
      "narrativeExtractionReviseAndDecideAsHuman",
      Promise.resolve(
        '{"proposalId":"p1","revisionId":"rv2","revisionNumber":2,"decisionId":"d1","decision":"approved","status":"approved"}',
      ),
    ) as never,
    narrativeExtractionSetHumanFieldLock: record(
      "narrativeExtractionSetHumanFieldLock",
      Promise.resolve(
        '{"projectId":"p1","entityKind":"codex-entry","entityId":"e1","fieldPath":"/summary","locked":true,"version":1}',
      ),
    ) as never,
    narrativeExtractionPrepareCommit: record(
      "narrativeExtractionPrepareCommit",
      Promise.resolve(
        '{"ok":true,"requestId":"req1","planDigest":"d1","operationCount":1}',
      ),
    ) as never,
    narrativeExtractionApplyCommit: record(
      "narrativeExtractionApplyCommit",
      Promise.resolve(
        '{"commitId":"c1","requestId":"req1","planDigest":"d1","status":"applied"}',
      ),
    ) as never,
    narrativeExtractionGetCommitStatus: record(
      "narrativeExtractionGetCommitStatus",
      Promise.resolve('{"found":true,"status":"applied"}'),
    ) as never,
    narrativeExtractionUndoCommit: record(
      "narrativeExtractionUndoCommit",
      Promise.resolve(
        '{"commitId":"c1","requestId":"req1","planDigest":"d1","status":"undone"}',
      ),
    ) as never,
    narrativeExtractionRedoCommit: record(
      "narrativeExtractionRedoCommit",
      Promise.resolve(
        '{"commitId":"c1","requestId":"req1","planDigest":"d1","status":"redone"}',
      ),
    ) as never,
    // post_effect pure-db 7 コマンド
    listPostEffectRuns: record(
      "listPostEffectRuns",
      Promise.resolve('[{"id":"r1"}]'),
    ) as never,
    listSceneLensForProject: record(
      "listSceneLensForProject",
      Promise.resolve('[{"sceneId":"s1","runCompletedAt":"2026-07-10"}]'),
    ) as never,
    listAnnotationsForScene: record(
      "listAnnotationsForScene",
      Promise.resolve('{"annotations":[],"relations":[]}'),
    ) as never,
    listAnnotationsForProject: record(
      "listAnnotationsForProject",
      Promise.resolve('{"annotations":[]}'),
    ) as never,
    updateAnnotationStatus: record(
      "updateAnnotationStatus",
      Promise.resolve('{"id":"a1","status":"dismissed"}'),
    ) as never,
    replyToAnnotation: record(
      "replyToAnnotation",
      Promise.resolve(
        '{"id":"a2","parent_id":"a1","content":"返信本文","sceneId":"s1"}',
      ),
    ) as never,
    savePostEffectAnnotations: record(
      "savePostEffectAnnotations",
      Promise.resolve(undefined),
    ) as never,
    getAiSettings: record(
      "getAiSettings",
      Promise.resolve('{"provider":"openai","model":"gpt-x"}'),
    ) as never,
    sendChatMessage: record(
      "sendChatMessage",
      Promise.resolve('{"blocks":[{"type":"text","content":"hi"}]}'),
    ) as never,
    sendChatMessageStream: record(
      "sendChatMessageStream",
      Promise.resolve(undefined),
    ) as never,
    abortChatStream: record("abortChatStream", Promise.resolve(true)) as never,
    onEvent: record("onEvent", undefined) as never,
    ...overrides,
  };
  return { backend, calls };
}

const noShell = Object.freeze({});

const LICENSED_LICENSE_STATE = {
  licensingEnabled: true,
  status: "licensed",
  trialDaysRemaining: null,
  graceDaysRemaining: null,
  keyTail: "1234",
  activatedAt: "2026-07-01T00:00:00Z",
  lastValidatedAt: "2026-07-11T00:00:00Z",
};

const TRIAL_LICENSE_STATE = {
  licensingEnabled: true,
  status: "trial",
  trialDaysRemaining: 23,
  graceDaysRemaining: null,
  keyTail: null,
  activatedAt: null,
  lastValidatedAt: null,
};

const STALE_LICENSE_STATE = {
  ...LICENSED_LICENSE_STATE,
  status: "license_stale",
};

function fakeLicenseBackend() {
  const base = fakeBackend();
  const methods = {
    getLicenseState: vi
      .fn()
      .mockResolvedValue(JSON.stringify(LICENSED_LICENSE_STATE)),
    activateLicense: vi
      .fn()
      .mockResolvedValue(JSON.stringify(LICENSED_LICENSE_STATE)),
    revalidateLicense: vi
      .fn()
      .mockResolvedValue(JSON.stringify(LICENSED_LICENSE_STATE)),
    deactivateLicense: vi
      .fn()
      .mockResolvedValue(JSON.stringify(TRIAL_LICENSE_STATE)),
  };
  return {
    ...base,
    backend: Object.assign(base.backend, methods),
    methods,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// イベント allowlist（列挙制）
// ─────────────────────────────────────────────────────────────────────────────

describe("EVENT_CHANNEL_ALLOWLIST", () => {
  it.each([
    // Rust 発ストリーミング系（代表）
    "chat:stream-chunk",
    "inline-ai:stream-error",
    "cli:stream-done",
    "license:state_changed",
    "post_effect:progress",
    "semantic:model_download_progress",
    "vivliostyle:preview-exited",
    "updater:download-progress",
    // renderer 発 codex 窓間同期（§7.1 Phase 2 受け入れ対象）
    "codex:data-changed",
    "codex:lock-event",
    "codex:select-entry",
    // external-mount watcher 4ch
    "external-mount://file-added",
    "external-mount://file-changed",
    "external-mount://file-removed",
    "external-mount://file-renamed",
    // napi Phase 2 実証チャネル
    "backend:ready",
    "workspace:opened",
    "mastra:agent-turn-progress",
    "mastra:agent-turn-question",
    MASTRA_AGENT_WRITE_COMPLETED_EVENT,
    // CP-3a: Graph owner の通知（backend 発のみ）
    "related-scenes:graph-ready",
  ])("allows %s", (channel) => {
    expect(isAllowedEventChannel(channel)).toBe(true);
  });

  it("registers Mastra progress as a main-only event", () => {
    expect(MAIN_EVENT_CHANNEL_ALLOWLIST).toContain(
      "mastra:agent-turn-progress",
    );
    expect(isAllowedMainEventChannel("mastra:agent-turn-progress")).toBe(true);
    expect(isAllowedBackendEventChannel("mastra:agent-turn-progress")).toBe(
      false,
    );
    expect(isAllowedRendererEventChannel("mastra:agent-turn-progress")).toBe(
      false,
    );
  });

  it("registers the Mastra UI question as a main-only event", () => {
    expect(MAIN_EVENT_CHANNEL_ALLOWLIST).toContain(
      "mastra:agent-turn-question",
    );
    expect(isAllowedMainEventChannel("mastra:agent-turn-question")).toBe(true);
    expect(isAllowedBackendEventChannel("mastra:agent-turn-question")).toBe(
      false,
    );
    expect(isAllowedRendererEventChannel("mastra:agent-turn-question")).toBe(
      false,
    );
  });

  it("registers Mastra write completion as a main-only event", () => {
    expect(MAIN_EVENT_CHANNEL_ALLOWLIST).toContain(
      MASTRA_AGENT_WRITE_COMPLETED_EVENT,
    );
    expect(isAllowedMainEventChannel(MASTRA_AGENT_WRITE_COMPLETED_EVENT)).toBe(
      true,
    );
    expect(
      isAllowedBackendEventChannel(MASTRA_AGENT_WRITE_COMPLETED_EVENT),
    ).toBe(false);
    expect(
      isAllowedRendererEventChannel(MASTRA_AGENT_WRITE_COMPLETED_EVENT),
    ).toBe(false);
  });

  it("parses only targetId and undoId for Mastra write completion", () => {
    expect(
      parseMastraAgentWriteCompletedEvent({
        targetId: "scene-1",
        undoId: "undo-1",
      }),
    ).toEqual({ targetId: "scene-1", undoId: "undo-1" });
    expect(
      parseMastraAgentWriteCompletedEvent({
        targetId: "scene-1",
        undoId: "undo-1",
        content: "private manuscript body",
      }),
    ).toBeNull();
    expect(
      parseMastraAgentWriteCompletedEvent({
        targetId: "scene-1",
        undoId: "undo-1",
        extra: true,
      }),
    ).toBeNull();

    const invalidEvents: unknown[] = [
      { targetId: "", undoId: "undo-1" },
      { targetId: "x".repeat(201), undoId: "undo-1" },
      { targetId: " scene-1", undoId: "undo-1" },
      { targetId: "scene-1 ", undoId: "undo-1" },
      { targetId: "scene\n1", undoId: "undo-1" },
      { targetId: "scene-1" },
      ["scene-1", "undo-1"],
      new (class {
        targetId = "scene-1";
        undoId = "undo-1";
      })(),
      { targetId: ["scene-1"], undoId: "undo-1" },
      { targetId: "scene-1", undoId: new String("undo-1") },
    ];
    for (const event of invalidEvents) {
      expect(parseMastraAgentWriteCompletedEvent(event)).toBeNull();
    }
  });

  it.each([
    "codex:evil", // codex:* でも列挙外は拒否（前方一致にしない — §5.4）
    "chat:stream-chunk2",
    "external-mount://file-added/../x",
    "grim:event", // ipc 内部チャネル名は流用不可
    "",
    "__proto__",
  ])("rejects %s", (channel) => {
    expect(isAllowedEventChannel(channel)).toBe(false);
  });

  it("列挙に重複がない", () => {
    expect(new Set(EVENT_CHANNEL_ALLOWLIST).size).toBe(
      EVENT_CHANNEL_ALLOWLIST.length,
    );
  });

  it("送信元別 allowlist に重複がない", () => {
    const channels = [
      ...BACKEND_EVENT_CHANNEL_ALLOWLIST,
      ...MAIN_EVENT_CHANNEL_ALLOWLIST,
      ...RENDERER_EVENT_CHANNEL_ALLOWLIST,
    ];
    expect(new Set(channels).size).toBe(channels.length);
  });

  it.each([
    "chat:stream-done",
    "license:state_changed",
    "backend:ready",
    "workspace:opened",
  ])("renderer 発ではない %s は renderer allowlist から除外する", (channel) => {
    expect(isAllowedRendererEventChannel(channel)).toBe(false);
  });

  it.each(["codex:data-changed", "updater:download-progress"])(
    "%s は backend allowlist から除外する",
    (channel) => {
      expect(isAllowedBackendEventChannel(channel)).toBe(false);
    },
  );

  it("related-scenes:graph-ready は backend allowlist だけに 1 件属し、renderer 発では送れない", () => {
    expect(
      BACKEND_EVENT_CHANNEL_ALLOWLIST.filter(
        (channel) => channel === "related-scenes:graph-ready",
      ),
    ).toHaveLength(1);
    expect(EVENT_CHANNEL_ALLOWLIST).toContain("related-scenes:graph-ready");
    expect(isAllowedBackendEventChannel("related-scenes:graph-ready")).toBe(
      true,
    );
    expect(isAllowedRendererEventChannel("related-scenes:graph-ready")).toBe(
      false,
    );
    expect(isAllowedMainEventChannel("related-scenes:graph-ready")).toBe(false);
    // 近い名前は前方一致で通らない
    expect(isAllowedBackendEventChannel("related-scenes:graph-ready2")).toBe(
      false,
    );
  });

  it("updater event は main allowlist だけに属する", () => {
    expect(isAllowedMainEventChannel("updater:download-progress")).toBe(true);
    expect(isAllowedRendererEventChannel("updater:download-progress")).toBe(
      false,
    );
    expect(isAllowedBackendEventChannel("updater:download-progress")).toBe(
      false,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// エラー文字列契約（§5.2）
// ─────────────────────────────────────────────────────────────────────────────

describe("toErrorString", () => {
  it("Error は message のみ（'Error: ' プレフィックスでワイヤを汚さない）", () => {
    expect(toErrorString(new Error("No workspace is open"))).toBe(
      "No workspace is open",
    );
  });

  it("生文字列はそのまま", () => {
    expect(toErrorString("WORKSPACE_SWITCHING")).toBe("WORKSPACE_SWITCHING");
  });

  it("その他は String() に落とす", () => {
    expect(toErrorString(42)).toBe("42");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// dispatchInvoke（envelope ルーター本体）
// ─────────────────────────────────────────────────────────────────────────────

describe("dispatchInvoke", () => {
  const extractionWorkspaceBinding = {
    authorityId: "workspace:a",
    generation: 1,
    authorityInstanceId: "1",
  } as const;

  it("captures a Chronicle workspace binding only for the exact expected path", async () => {
    const { backend, calls } = fakeBackend();
    const result = await dispatchInvoke(
      "narrative_extraction_capture_workspace_binding",
      { expectedWorkspacePath: "/workspaces/a" },
      { backend, shell: noShell },
    );

    expect(result).toEqual({
      ok: true,
      value: extractionWorkspaceBinding,
    });
    expect(calls).toEqual([
      {
        method: "narrativeExtractionCaptureWorkspaceBinding",
        args: ["/workspaces/a"],
      },
    ]);

    const missingMethod = await dispatchInvoke(
      "narrative_extraction_capture_workspace_binding",
      { expectedWorkspacePath: "/workspaces/a" },
      {
        backend: {
          ...backend,
          narrativeExtractionCaptureWorkspaceBinding: undefined,
        },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionCaptureWorkspaceBinding`,
    });

    for (const args of [
      {},
      { expectedWorkspacePath: "" },
      { expectedWorkspacePath: " /workspaces/a" },
      { expectedWorkspacePath: "/workspaces/a", extra: true },
    ]) {
      const invalid = await dispatchInvoke(
        "narrative_extraction_capture_workspace_binding",
        args,
        { backend, shell: noShell },
      );
      expect(invalid.ok).toBe(false);
    }
  });

  it("rejects missing or malformed Chronicle mutation workspace bindings", async () => {
    const { backend } = fakeBackend();
    for (const workspaceBinding of [
      undefined,
      { authorityId: "workspace:a", generation: 0, authorityInstanceId: "1" },
      { authorityId: "workspace:a", generation: 1, authorityInstanceId: "01" },
      {
        authorityId: "workspace:a",
        generation: 1,
        authorityInstanceId: "1",
        extra: true,
      },
    ]) {
      const result = await dispatchInvoke(
        "narrative_extraction_create_run",
        {
          payload: { projectId: "project-a" },
          ...(workspaceBinding === undefined ? {} : { workspaceBinding }),
        },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
  });

  it("forwards the typed historical Scope-authority companion unchanged", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      runId: "run-scope-runtime",
      projectId: "project-scope-runtime",
      taskId: "task-scope-runtime",
      attemptId: "attempt-scope-runtime",
      leaseOwner: "scope-runtime-test",
      historicalScopeAuthorityBasis: {
        schemaVersion: 2,
        contractId: "narrative-scope-authority-basis/2",
        source: { sourceKey: "snapshot:run-scope-runtime" },
      },
    };

    const result = await dispatchInvoke(
      "narrative_extraction_finish_task",
      { payload, workspaceBinding: extractionWorkspaceBinding },
      { backend, shell: noShell },
    );

    expect(result).toMatchObject({ ok: true });
    expect(calls).toEqual([
      {
        method: "narrativeExtractionFinishTask",
        args: [payload, extractionWorkspaceBinding],
      },
    ]);
  });

  it("Chronicle task resume candidate discovery forwards only the strict project query", async () => {
    const { backend, calls } = fakeBackend();

    const result = await dispatchInvoke(
      "narrative_extraction_list_chronicle_task_resume_candidates",
      { payload: { projectId: "project-resume", limit: 5 } },
      { backend, shell: noShell },
    );

    expect(result).toEqual({ ok: true, value: [] });
    expect(calls).toEqual([
      {
        method: "narrativeExtractionListChronicleTaskResumeCandidates",
        args: [{ projectId: "project-resume", limit: 5 }],
      },
    ]);
  });

  it("Codex catalog revision forwards only the Project and the workspace binding (DR-CSX-1)", async () => {
    const { backend, calls } = fakeBackend();
    const result = await dispatchInvoke(
      "narrative_extraction_resolve_codex_catalog_revision",
      {
        payload: { projectId: "p1" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      { backend, shell: noShell },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        sourceKind: "codex-catalog",
        sourceKey: "project:codex-catalog:p1",
        revisionToken: "sha256:00",
      },
    });
    expect(calls).toEqual([
      {
        method: "narrativeExtractionResolveCodexCatalogRevision",
        args: [{ projectId: "p1" }, extractionWorkspaceBinding],
      },
    ]);
  });

  it("Codex carryover read forwards only the Project, folder and workspace binding", async () => {
    const calls: unknown[] = [];
    const { backend } = fakeBackend();
    backend.narrativeExtractionCodexCarryoverSource = async (
      payload: unknown,
      workspaceBinding: unknown,
    ) => {
      calls.push([payload, workspaceBinding]);
      return JSON.stringify({
        latestRunId: null,
        judgments: [],
        truncated: false,
      });
    };
    const payload = { projectId: "p1", folderId: "f1" };
    const result = await dispatchInvoke(
      "narrative_extraction_codex_carryover_source",
      { payload, workspaceBinding: extractionWorkspaceBinding },
      { backend, shell: noShell },
    );
    expect(result).toEqual({
      ok: true,
      value: { latestRunId: null, judgments: [], truncated: false },
    });
    expect(calls).toEqual([[payload, extractionWorkspaceBinding]]);

    for (const args of [
      { workspaceBinding: extractionWorkspaceBinding },
      { payload },
      {
        payload: { projectId: "p1" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      {
        payload: { projectId: "p1", folderId: "" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      {
        payload: { projectId: " p1", folderId: "f1" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      {
        payload: { ...payload, runId: "r1" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      {
        payload,
        workspaceBinding: extractionWorkspaceBinding,
        extra: true,
      },
    ]) {
      const rejected = await dispatchInvoke(
        "narrative_extraction_codex_carryover_source",
        args,
        { backend, shell: noShell },
      );
      expect(rejected.ok).toBe(false);
    }
    expect(calls).toHaveLength(1);
  });

  it("Codex catalog revision rejects malformed payloads, bindings and backend skew", async () => {
    const { backend, calls } = fakeBackend();
    for (const args of [
      { workspaceBinding: extractionWorkspaceBinding },
      { payload: null, workspaceBinding: extractionWorkspaceBinding },
      { payload: {}, workspaceBinding: extractionWorkspaceBinding },
      {
        payload: { projectId: "" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      {
        payload: { projectId: " p1" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      {
        payload: { projectId: "p1", sourceKey: "project:scene:s1" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      { payload: { projectId: "p1" } },
      {
        payload: { projectId: "p1" },
        workspaceBinding: extractionWorkspaceBinding,
        extra: true,
      },
    ]) {
      const result = await dispatchInvoke(
        "narrative_extraction_resolve_codex_catalog_revision",
        args,
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);

    const missingMethod = await dispatchInvoke(
      "narrative_extraction_resolve_codex_catalog_revision",
      {
        payload: { projectId: "p1" },
        workspaceBinding: extractionWorkspaceBinding,
      },
      {
        backend: {
          ...backend,
          narrativeExtractionResolveCodexCatalogRevision: undefined,
        },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionResolveCodexCatalogRevision`,
    });
  });

  it("exact Review resumability forwards all durable Run coordinates", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      runId: "run-review",
      projectId: "project-review",
      surfacePathId: "chronicle.extract",
    };

    const result = await dispatchInvoke(
      "narrative_extraction_is_run_resumable_for_review",
      { payload },
      { backend, shell: noShell },
    );

    expect(result).toEqual({
      ok: true,
      value: {
        runId: "r1",
        projectId: "p1",
        surfacePathId: "chronicle.extract",
        resumable: true,
      },
    });
    expect(calls).toEqual([
      {
        method: "narrativeExtractionIsRunResumableForReview",
        args: [payload],
      },
    ]);
  });

  it("exact Review resumability rejects malformed coordinates and backend skew", async () => {
    const { backend, calls } = fakeBackend();
    for (const payload of [
      null,
      [],
      "payload",
      {},
      { runId: "run-review", projectId: "project-review" },
      {
        runId: "",
        projectId: "project-review",
        surfacePathId: "chronicle.extract",
      },
      {
        runId: " run-review",
        projectId: "project-review",
        surfacePathId: "chronicle.extract",
      },
      {
        runId: "run-review",
        projectId: "project-review ",
        surfacePathId: "chronicle.extract",
      },
      {
        runId: "run-review",
        projectId: "project-review",
        surfacePathId: " chronicle.extract",
      },
      {
        runId: "run-review",
        projectId: "project-review",
        surfacePathId: "chronicle.extract",
        unknown: true,
      },
    ]) {
      const result = await dispatchInvoke(
        "narrative_extraction_is_run_resumable_for_review",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);

    const missingMethod = await dispatchInvoke(
      "narrative_extraction_is_run_resumable_for_review",
      {
        payload: {
          runId: "run-review",
          projectId: "project-review",
          surfacePathId: "chronicle.extract",
        },
      },
      {
        backend: {
          ...backend,
          narrativeExtractionIsRunResumableForReview: undefined,
        },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionIsRunResumableForReview`,
    });
  });

  it("target-aware typed restore keeps workspace and launcher identities exact", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"runId":"run-a","response":{"status":"unavailable","result":{"reason":"source-revision-changed"}}}',
      );
    const { backend, calls } = fakeBackend();
    backend.nir1EntityRelationRevisionRestore = (...args) => {
      calls.push({ method: "nir1EntityRelationRevisionRestore", args });
      return method(...args);
    };
    const args = {
      expectedWorkspacePath: "/workspace/project-1",
      projectId: "project-1",
      entityId: "entity-a",
      relationId: "relation-a",
    };

    const result = await dispatchInvoke(
      "nir1_entity_relation_revision_restore",
      args,
      { backend, shell: noShell },
    );

    expect(result).toEqual({
      ok: true,
      value: {
        runId: "run-a",
        response: {
          status: "unavailable",
          result: { reason: "source-revision-changed" },
        },
      },
    });
    expect(calls).toEqual([
      {
        method: "nir1EntityRelationRevisionRestore",
        args: [args],
      },
    ]);

    for (const invalid of [
      { ...args, entityId: " entity-a" },
      { ...args, relationId: " relation-a" },
      { ...args, projectId: "" },
      { ...args, unexpected: true },
    ]) {
      const rejected = await dispatchInvoke(
        "nir1_entity_relation_revision_restore",
        invalid,
        { backend, shell: noShell },
      );
      expect(rejected.ok).toBe(false);
    }
    expect(method).toHaveBeenCalledOnce();
  });

  it("Chronicle task resume candidate discovery rejects malformed scope and backend skew", async () => {
    const { backend, calls } = fakeBackend();
    for (const payload of [
      null,
      [],
      "payload",
      {},
      { projectId: "" },
      { projectId: "   " },
      { projectId: " project-resume" },
      { projectId: "project-resume " },
      { projectId: "project-resume", limit: 0 },
      { projectId: "project-resume", limit: 101 },
      { projectId: "project-resume", limit: 1.5 },
      { projectId: "project-resume", unknown: true },
    ]) {
      const result = await dispatchInvoke(
        "narrative_extraction_list_chronicle_task_resume_candidates",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);

    const missingMethod = await dispatchInvoke(
      "narrative_extraction_list_chronicle_task_resume_candidates",
      { payload: { projectId: "project-resume" } },
      {
        backend: {
          ...backend,
          narrativeExtractionListChronicleTaskResumeCandidates: undefined,
        },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionListChronicleTaskResumeCandidates`,
    });
  });

  it("Scene proposals read forwards only the strict page query and leaves the cap to Native", async () => {
    const { backend, calls } = fakeBackend();

    const first = await dispatchInvoke(
      "narrative_extraction_list_scene_proposals",
      { payload: { projectId: "project-1", sceneId: "scene-1" } },
      { backend, shell: noShell },
    );
    expect(first).toEqual({
      ok: true,
      value: { items: [], nextCursor: null, limit: 20 },
    });

    // A size above Native's cap is not Main's to refuse: Native cuts it.
    const paged = {
      projectId: "project-1",
      sceneId: "scene-1",
      cursor: "revision-9",
      limit: 1000,
    };
    await dispatchInvoke(
      "narrative_extraction_list_scene_proposals",
      { payload: paged },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "narrativeExtractionListSceneProposals",
        args: [{ projectId: "project-1", sceneId: "scene-1" }],
      },
      {
        method: "narrativeExtractionListSceneProposals",
        args: [paged],
      },
    ]);
  });

  it("Scene proposals read rejects malformed input and backend skew", async () => {
    const { backend, calls } = fakeBackend();
    const base = { projectId: "project-1", sceneId: "scene-1" };
    for (const payload of [
      null,
      [],
      "payload",
      {},
      { projectId: "project-1" },
      { sceneId: "scene-1" },
      { ...base, projectId: "" },
      { ...base, projectId: " project-1" },
      { ...base, sceneId: "scene-1 " },
      { ...base, sceneId: "   " },
      { ...base, sceneId: "s".repeat(257) },
      // 86 x 3 bytes = 258 bytes, though only 86 UTF-16 units.
      { ...base, sceneId: "場".repeat(86) },
      { ...base, cursor: "" },
      { ...base, cursor: " rev" },
      { ...base, cursor: "c".repeat(257) },
      { ...base, cursor: 7 },
      { ...base, limit: 0 },
      { ...base, limit: -1 },
      { ...base, limit: 1.5 },
      { ...base, limit: "5" },
      { ...base, limit: 0x1_0000_0000 },
      { ...base, unknown: true },
    ]) {
      const result = await dispatchInvoke(
        "narrative_extraction_list_scene_proposals",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok, JSON.stringify(payload)).toBe(false);
    }
    expect(calls).toHaveLength(0);

    const missingMethod = await dispatchInvoke(
      "narrative_extraction_list_scene_proposals",
      { payload: base },
      {
        backend: {
          ...backend,
          narrativeExtractionListSceneProposals: undefined,
        },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionListSceneProposals`,
    });
  });

  it("forwards only the project-wide redecidable page query to Native", async () => {
    const { backend, calls } = fakeBackend();
    const command = "narrative_extraction_list_redecidable_proposals";
    const projectId = "界".repeat(85) + "x"; // Exactly 256 UTF-8 bytes.
    const first = { projectId };
    const paged = { projectId, cursor: projectId, limit: 1000 };
    for (const payload of [first, paged]) {
      const result = await dispatchInvoke(
        command,
        { payload },
        { backend, shell: noShell },
      );
      expect(result).toEqual({
        ok: true,
        value: { items: [], total: 0, nextCursor: null, limit: 20 },
      });
    }
    expect(calls).toEqual(
      [first, paged].map((payload) => ({
        method: "narrativeExtractionListRedecidableProposals",
        args: [payload],
      })),
    );
  });

  it("rejects invalid redecidable queries before Native and reports an old binding", async () => {
    const { backend, calls } = fakeBackend();
    const command = "narrative_extraction_list_redecidable_proposals";
    const base = { projectId: "project-1" };
    for (const payload of [
      null,
      [],
      "payload",
      {},
      { projectId: "" },
      { projectId: " project-1" },
      { projectId: "場".repeat(86) },
      { ...base, cursor: null },
      { ...base, cursor: "" },
      { ...base, cursor: "p1 " },
      { ...base, cursor: "場".repeat(86) },
      { ...base, limit: 0 },
      { ...base, limit: -1 },
      { ...base, limit: 1.5 },
      { ...base, limit: "1" },
      { ...base, limit: 0x1_0000_0000 },
      { ...base, sceneId: "scene-1" },
      { ...base, unknown: true },
    ]) {
      const result = await dispatchInvoke(
        command,
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok, JSON.stringify(payload)).toBe(false);
    }
    expect(calls).toHaveLength(0);
    const missing = await dispatchInvoke(
      command,
      { payload: base },
      {
        backend: {
          ...backend,
          narrativeExtractionListRedecidableProposals: undefined,
        },
        shell: noShell,
      },
    );
    expect(missing).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionListRedecidableProposals`,
    });
  });

  it("未知コマンドは IPC_UNIMPLEMENTED: マーカー付き envelope", async () => {
    const { backend } = fakeBackend();
    const command = "definitely_unknown_command";
    const env = await dispatchInvoke(command, {}, { backend, shell: noShell });
    expect(env).toEqual({
      ok: false,
      error: `IPC_UNIMPLEMENTED: ${command}`,
      errorInfo: {
        code: "IPC_UNIMPLEMENTED",
        message: `IPC_UNIMPLEMENTED: ${command}`,
        retryable: false,
        outcome: "failed",
      },
    });
    expect(
      unimplementedError(command).startsWith(IPC_UNIMPLEMENTED_MARKER),
    ).toBe(true);
  });

  it("CLI AI の検出は委譲されるが、送信は監査証跡なしで拒否される", async () => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    const shell = Object.fromEntries(
      [
        "detect_cli_binary",
        "test_cli_connection",
        "list_cli_models",
        "send_cli_chat_stream",
        "abort_cli_chat_stream",
      ].map((command) => [
        command,
        async (args: Record<string, unknown>) => {
          calls.push({ command, args });
          return command === "detect_cli_binary" ? "/bin/claude" : null;
        },
      ]),
    );

    const detected = await dispatchInvoke(
      "detect_cli_binary",
      { cli: "claude" },
      { backend: null, shell },
    );
    const sent = await dispatchInvoke(
      "send_cli_chat_stream",
      { payload: { cli: "claude", prompt: "hi" } },
      { backend: null, shell },
    );

    expect(detected).toEqual({ ok: true, value: "/bin/claude" });
    expect(sent.ok).toBe(false);
    if (!sent.ok) {
      expect(sent.error).toContain("auditContext");
    }
    expect(calls).toEqual([
      { command: "detect_cli_binary", args: { cli: "claude" } },
    ]);
    expect(SHELL_COMMAND_NAMES).toEqual(
      expect.arrayContaining([
        "detect_cli_binary",
        "test_cli_connection",
        "list_cli_models",
        "send_cli_chat_stream",
        "abort_cli_chat_stream",
        "codex_app_update_history_revision",
        "vivliostyle_detect",
        "vivliostyle_build",
        "vivliostyle_abort_build",
        "vivliostyle_save_output",
        "vivliostyle_preview_start",
        "vivliostyle_preview_stop",
        "updater_check",
        "updater_download",
        "updater_install",
        "mozkey_download_and_install",
      ]),
    );
  });

  it("CLI send の main 監査claimはnativeの拒否をspawn前に伝播する", async () => {
    const context = {
      expectedWorkspacePath: "/workspace/test.gdx",
      projectId: "p1",
      operationId: "operation-cli",
      executionId: "execution-cli",
      parentExecutionId: null,
      pathId: "cli_chat_stream",
    } as const;
    const backend = fakeBackend().backend;
    const runner = vi.fn(async () => null);
    const shell = {
      send_cli_chat_stream: runner,
    };
    const payload = { payload: { cli: "claude", prompt: "hi" } };

    await expect(
      dispatchInvoke("send_cli_chat_stream", payload, {
        backend: null,
        shell,
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("auditContext"),
    });

    const forgedContext = {
      ...context,
      operationId: "forged-operation",
    };
    const rejectedBackend = fakeBackend({
      aiAuditClaimCliDispatch: () =>
        Promise.reject(
          new Error(
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: durable execution identity mismatch",
          ),
        ),
    }).backend;
    await expect(
      dispatchInvoke(
        "send_cli_chat_stream",
        {
          ...payload,
          streamId: context.executionId,
          auditContext: forgedContext,
        },
        { backend: rejectedBackend, shell },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("AI_AUDIT_DISPATCH_PRECONDITION_FAILED"),
    });

    const terminalBackend = fakeBackend({
      aiAuditClaimCliDispatch: () =>
        Promise.reject(
          new Error(
            "AI_AUDIT_DISPATCH_PRECONDITION_FAILED: execution already has a terminal event",
          ),
        ),
    }).backend;
    await expect(
      dispatchInvoke(
        "send_cli_chat_stream",
        {
          ...payload,
          streamId: context.executionId,
          auditContext: context,
        },
        { backend: terminalBackend, shell },
      ),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("AI_AUDIT_DISPATCH_PRECONDITION_FAILED"),
    });

    expect(runner).not.toHaveBeenCalled();

    await expect(
      dispatchInvoke(
        "send_cli_chat_stream",
        {
          ...payload,
          streamId: context.executionId,
          auditContext: context,
        },
        { backend, shell },
      ),
    ).resolves.toEqual({ ok: true, value: null });
    expect(runner).toHaveBeenCalledOnce();
  });

  it("backend 不在の napi コマンドは IPC_BACKEND_UNAVAILABLE", async () => {
    const env = await dispatchInvoke(
      "db_execute",
      { sql: "SELECT 1", params: [], method: "all" },
      { backend: null, shell: noShell },
    );
    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error).toBe(`${IPC_BACKEND_UNAVAILABLE_MARKER} db_execute`);
    }
  });

  it("napi エラーの reason は生文字列のまま envelope に載る（マーカー透過）", async () => {
    const { backend } = fakeBackend({
      dbExecute: () => Promise.reject(new Error("No workspace is open")),
    });
    const env = await dispatchInvoke(
      "db_execute",
      { sql: "SELECT 1", params: [], method: "all" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: false,
      error: "No workspace is open",
      errorInfo: {
        code: "NO_WORKSPACE_OPEN",
        message: "No workspace is open",
        retryable: true,
        outcome: "failed",
      },
    });
  });

  it("native Safe Mode active marker は WORKSPACE_SAFE_MODE typed envelope にする", async () => {
    const { backend } = fakeBackend({
      dbExecute: () =>
        Promise.reject(
          new Error(
            "WORKSPACE_SAFE_MODE: restore-only session is active; Database authority is not published",
          ),
        ),
    });
    const env = await dispatchInvoke(
      "db_execute",
      { sql: "SELECT 1", params: [], method: "all" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: false,
      error:
        "WORKSPACE_SAFE_MODE: restore-only session is active; Database authority is not published",
      errorInfo: {
        code: "WORKSPACE_SAFE_MODE",
        message:
          "WORKSPACE_SAFE_MODE: restore-only session is active; Database authority is not published",
        retryable: false,
        outcome: "failed",
      },
    });
  });

  it("同期 throw も envelope に畳む（決して reject しない）", async () => {
    const { backend } = fakeBackend({
      validateWorkspacePath: () => {
        throw new Error("WORKSPACE_SWITCHING");
      },
    });
    const env = await dispatchInvoke(
      "validate_workspace_path",
      { path: "/x" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: false,
      error: "WORKSPACE_SWITCHING",
      errorInfo: {
        code: "WORKSPACE_SWITCHING",
        message: "WORKSPACE_SWITCHING",
        retryable: true,
        outcome: "failed",
      },
    });
  });

  it("native derived cancellation は retryable typed envelope にする", async () => {
    const { backend } = fakeBackend({
      semanticReindexAll: () =>
        Promise.reject(
          new Error(
            "IPC_DERIVED_CANCELLED: semantic background indexing was cancelled",
          ),
        ),
    });
    const env = await dispatchInvoke(
      "semantic_reindex_all",
      {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
      },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: false,
      error:
        "IPC_DERIVED_CANCELLED: semantic background indexing was cancelled",
      errorInfo: {
        code: "IPC_DERIVED_CANCELLED",
        message:
          "IPC_DERIVED_CANCELLED: semantic background indexing was cancelled",
        retryable: true,
        outcome: "failed",
      },
    });
  });

  it("native reranker contention は待機させずretryable busy envelopeにする", async () => {
    const { backend } = fakeBackend({
      semanticRerankerShadowScore: () =>
        Promise.reject(
          new Error("RERANKER_BUSY: semantic reranker lane is occupied"),
        ),
    });
    const env = await dispatchInvoke(
      "semantic_reranker_shadow_score",
      {
        requestId: "request-1",
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
        auditPathId: "semantic_reranker_shadow",
        language: "ja",
        userMessage: "query",
        sceneTail: "",
        candidates: [{ candidateId: "scene-a:0:10", text: "candidate" }],
      },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: false,
      error: "RERANKER_BUSY: semantic reranker lane is occupied",
      errorInfo: {
        code: "RERANKER_BUSY",
        message: "RERANKER_BUSY: semantic reranker lane is occupied",
        retryable: true,
        outcome: "failed",
      },
    });
  });

  it("native license commandは残存shell stubに遮られない", async () => {
    const { backend, methods } = fakeLicenseBackend();
    const getLicenseStateStub = vi.fn().mockResolvedValue({
      licensingEnabled: false,
      status: "disabled",
    });
    const env = await dispatchInvoke(
      "get_license_state",
      {},
      { backend, shell: { get_license_state: getLicenseStateStub } },
    );

    expect(env).toEqual({ ok: true, value: LICENSED_LICENSE_STATE });
    expect(methods.getLicenseState).toHaveBeenCalledExactlyOnceWith();
    expect(getLicenseStateStub).not.toHaveBeenCalled();
  });

  it("プロトタイプ経由のコマンド名（constructor 等）は未実装扱い", async () => {
    const { backend } = fakeBackend();
    for (const cmd of ["constructor", "toString", "hasOwnProperty"]) {
      const env = await dispatchInvoke(cmd, {}, { backend, shell: noShell });
      expect(env).toMatchObject({
        ok: false,
        error: `IPC_UNIMPLEMENTED: ${cmd}`,
      });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 引数アダプタ（camelCase → napi シグネチャの明示写像、§5.2）
// ─────────────────────────────────────────────────────────────────────────────

describe("nir1_change_review_read contract", () => {
  const request = {
    expectedWorkspacePath: "/workspace-1",
    projectId: "project-1",
    revisionId: "revision-1",
  };

  it("passes a valid request to the read-only N-API command and parses Unavailable", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"status":"unavailable","result":{"reason":"current-revision-unavailable"}}',
      );
    const { backend } = fakeBackend({ nir1ChangeReviewRead: method });

    const env = await dispatchInvoke("nir1_change_review_read", request, {
      backend,
      shell: noShell,
    });

    expect(env).toEqual({
      ok: true,
      value: {
        status: "unavailable",
        result: { reason: "current-revision-unavailable" },
      },
    });
    expect(method).toHaveBeenCalledExactlyOnceWith(request);
  });

  it.each([
    [{ ...request, expectedWorkspacePath: "" }],
    [{ ...request, expectedWorkspacePath: " /workspace-1" }],
    [{ ...request, expectedWorkspacePath: 42 }],
    [{ projectId: "project-1", revisionId: "revision-1" }],
    [{ ...request, projectId: "" }],
    [
      {
        expectedWorkspacePath: request.expectedWorkspacePath,
        revisionId: "revision-1",
      },
    ],
    [{ ...request, projectId: 42 }],
    [{ ...request, revisionId: "" }],
    [
      {
        expectedWorkspacePath: request.expectedWorkspacePath,
        projectId: "project-1",
      },
    ],
    [{ ...request, revisionId: 42 }],
    [{ ...request, extra: true }],
    [{ ...request, projectId: "p".repeat(513) }],
    [{ ...request, revisionId: "r".repeat(513) }],
  ])("rejects invalid request before N-API: %j", async (args) => {
    const method = vi.fn();
    const { backend } = fakeBackend({ nir1ChangeReviewRead: method });

    const env = await dispatchInvoke("nir1_change_review_read", args, {
      backend,
      shell: noShell,
    });

    expect(env.ok).toBe(false);
    expect(method).not.toHaveBeenCalled();
  });

  it("parses the Available result envelope", async () => {
    const response = {
      status: "available",
      result: {
        revisionId: "revision-1",
        previousRevisionIds: [],
        reviewStatus: "unreviewed",
        objects: [],
        freshness: {
          edgeCount: 0,
          feedHeadSequence: 0,
          feedAcknowledgedThroughSequence: 0,
          buildAction: null,
        },
      },
    };
    const method = vi.fn().mockResolvedValue(JSON.stringify(response));
    const { backend } = fakeBackend({ nir1ChangeReviewRead: method });

    const env = await dispatchInvoke("nir1_change_review_read", request, {
      backend,
      shell: noShell,
    });

    expect(env).toEqual({ ok: true, value: response });
    expect(method).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("reports a missing native backend as IPC_BACKEND_UNAVAILABLE", async () => {
    const env = await dispatchInvoke("nir1_change_review_read", request, {
      backend: null,
      shell: noShell,
    });

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} nir1_change_review_read`,
      errorInfo: {
        code: "IPC_BACKEND_UNAVAILABLE",
        outcome: "failed",
        retryable: false,
      },
    });
  });
});

describe("NAPI_COMMANDS 引数アダプタ", () => {
  it("metadata record は従来の patch と二つの再開印の形式を渡す", async () => {
    const chatMessageMetadataRecord = vi.fn(async () => '{"updated":1}');
    const backend = { chatMessageMetadataRecord } as unknown as NapiBackendLike;
    const scope = {
      expectedWorkspacePath: "/".padEnd(4_096, "w"),
      projectId: "p".repeat(256),
      messageId: "😀".repeat(128),
    };
    for (const payload of [
      {
        ...scope,
        patch: {
          extractedCodex: [],
          extractedSnippets: ["s"],
          insertedToEditor: true,
        },
      },
      { ...scope, sessionId: "s".repeat(256), kind: "beginResume" },
      { ...scope, sessionId: "s".repeat(256), kind: "clearResuming" },
    ]) {
      await expect(
        NAPI_COMMANDS.chat_message_metadata_record.run(
          backend,
          { payload },
          {} as never,
        ),
      ).resolves.toEqual({ updated: 1 });
      expect(chatMessageMetadataRecord).toHaveBeenLastCalledWith(payload);
    }
  });

  it("metadata record は未知・混在・範囲外の再開印の形式を拒否する", async () => {
    const chatMessageMetadataRecord = vi.fn();
    const backend = { chatMessageMetadataRecord } as unknown as NapiBackendLike;
    const scope = {
      expectedWorkspacePath: "/ws",
      projectId: "p",
      sessionId: "s",
      messageId: "m",
    };
    for (const override of [
      { kind: "replace" },
      { kind: undefined },
      { kind: null },
      { kind: 1 },
      { patch: { insertedToEditor: true } },
      { resuming: true },
      { stop_reason: "approval_timeout" },
      { expectedWorkspacePath: "" },
      { expectedWorkspacePath: "w".repeat(4_097) },
      { projectId: "p".repeat(257) },
      { messageId: "😀".repeat(129) },
      { sessionId: "" },
      { sessionId: undefined },
      { sessionId: 1 },
      { sessionId: "s".repeat(257) },
    ]) {
      await expect(
        NAPI_COMMANDS.chat_message_metadata_record.run(
          backend,
          { payload: { ...scope, kind: "beginResume", ...override } },
          {} as never,
        ),
      ).rejects.toThrow(/invalid args/);
    }
    expect(chatMessageMetadataRecord).not.toHaveBeenCalled();
  });

  it("C2B Human writer は typed payload を専用N-APIへ一度だけ渡す", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"proposalId":"p1","revisionId":"rv2","revisionNumber":2,"originKind":"enveloped","createdBy":"human","reconciliationEnvelopeDigest":"sha256:revision","currentRevisionId":"rv2","status":"unreviewed"}',
      );
    const { backend } = fakeBackend({
      narrativeExtractionCreateHumanDerivedRevision: method,
    });
    const payload = {
      projectId: "project-1",
      request: {
        proposalId: "p1",
        expectedCurrentRevisionId: "rv1",
        parentRevisionId: "rv1",
        expectedParentEnvelopeDigest: "sha256:parent",
        proposalPayload: { title: "Human title" },
        adapter: { id: "chronicle.scene-event", version: "1" },
        surfaceId: "chronicle-review",
      },
    };

    const env = await dispatchInvoke(
      "narrative_extraction_create_human_derived_revision",
      { payload },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: {
        proposalId: "p1",
        revisionId: "rv2",
        revisionNumber: 2,
        originKind: "enveloped",
        createdBy: "human",
        reconciliationEnvelopeDigest: "sha256:revision",
        currentRevisionId: "rv2",
        status: "unreviewed",
      },
    });
    expect(method).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it.each([{}, { payload: null }, { payload: 42 }])(
    "C2B Human writer は不正payloadをN-APIへ渡さず拒否する: %j",
    async (args) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        narrativeExtractionCreateHumanDerivedRevision: method,
      });

      const env = await dispatchInvoke(
        "narrative_extraction_create_human_derived_revision",
        args,
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    },
  );

  it("C2B Human writer は旧native bindingでbackend unavailableを返す", async () => {
    const { backend } = fakeBackend();
    delete (backend as Partial<NapiBackendLike>)
      .narrativeExtractionCreateHumanDerivedRevision;

    const env = await dispatchInvoke(
      "narrative_extraction_create_human_derived_revision",
      { payload: { projectId: "p1", request: {} } },
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionCreateHumanDerivedRevision`,
    });
  });

  it("まとめて承認は payload をそのまま N-API へ渡し、結果を返す", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"approved":[{"proposalId":"p1","revisionId":"rv2","decisionId":"d1"}],"skipped":[],"failed":[],"stopped":false}',
      );
    const { backend } = fakeBackend({
      narrativeExtractionChronicleBulkApprove: method,
    });
    const payload = {
      projectId: "project-1",
      runId: "run-1",
      targets: [{ proposalId: "p1", revisionId: "rv1" }],
    };

    const env = await dispatchInvoke(
      "narrative_extraction_chronicle_bulk_approve",
      { payload },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: {
        approved: [{ proposalId: "p1", revisionId: "rv2", decisionId: "d1" }],
        skipped: [],
        failed: [],
        stopped: false,
      },
    });
    expect(method).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it.each([{}, { payload: null }, { payload: 42 }])(
    "まとめて承認は不正payloadをN-APIへ渡さず拒否する: %j",
    async (args) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        narrativeExtractionChronicleBulkApprove: method,
      });

      const env = await dispatchInvoke(
        "narrative_extraction_chronicle_bulk_approve",
        args,
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    },
  );

  it("まとめて承認は旧native bindingでbackend unavailableを返す", async () => {
    const { backend } = fakeBackend();
    delete (backend as Partial<NapiBackendLike>)
      .narrativeExtractionChronicleBulkApprove;

    const env = await dispatchInvoke(
      "narrative_extraction_chronicle_bulk_approve",
      {
        payload: {
          projectId: "p1",
          runId: "r1",
          targets: [{ proposalId: "p", revisionId: "v" }],
        },
      },
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionChronicleBulkApprove`,
    });
  });

  it("取り込み済み提案の再承認はpayloadをN-APIへ渡し、結果を返す", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"approved":[{"proposalId":"p1","revisionId":"rv1","decisionId":"d1"}],"skipped":[{"proposalId":"p2","reasons":["event-missing"]}],"failed":[],"stopped":false}',
      );
    const { backend } = fakeBackend({
      narrativeExtractionReapproveAppliedProposals: method,
    });
    const payload = {
      projectId: "project-1",
      targets: [{ proposalId: "p1", revisionId: "rv1" }],
    };

    const env = await dispatchInvoke(
      "narrative_extraction_reapprove_applied_proposals",
      { payload },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: {
        approved: [{ proposalId: "p1", revisionId: "rv1", decisionId: "d1" }],
        skipped: [{ proposalId: "p2", reasons: ["event-missing"] }],
        failed: [],
        stopped: false,
      },
    });
    expect(method).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it.each([
    null,
    42,
    {},
    {
      projectId: 42,
      targets: [{ proposalId: "p1", revisionId: "v1" }],
    },
    {
      projectId: "p1",
      targets: [{ proposalId: "p1", revisionId: "v1" }],
      runId: "r1",
    },
    { projectId: " ", targets: [{ proposalId: "p1", revisionId: "v1" }] },
    { projectId: " p1", targets: [{ proposalId: "p1", revisionId: "v1" }] },
    { projectId: "p1 ", targets: [{ proposalId: "p1", revisionId: "v1" }] },
    { projectId: "p1", targets: null },
    { projectId: "p1", targets: "not-an-array" },
    { projectId: "p1", targets: [] },
    { projectId: "p1", targets: [null] },
    { projectId: "p1", targets: [{ proposalId: "p1" }] },
    { projectId: "p1", targets: [{ revisionId: "v1" }] },
    {
      projectId: "p1",
      targets: [{ proposalId: "p1", revisionId: "v1", extra: true }],
    },
    { projectId: "p1", targets: [{ proposalId: "", revisionId: "v1" }] },
    { projectId: "p1", targets: [{ proposalId: 1, revisionId: "v1" }] },
    { projectId: "p1", targets: [{ proposalId: " p1", revisionId: "v1" }] },
    { projectId: "p1", targets: [{ proposalId: "p1 ", revisionId: "v1" }] },
    { projectId: "p1", targets: [{ proposalId: "p1", revisionId: "" }] },
    { projectId: "p1", targets: [{ proposalId: "p1", revisionId: 1 }] },
    { projectId: "p1", targets: [{ proposalId: "p1", revisionId: " v1" }] },
    { projectId: "p1", targets: [{ proposalId: "p1", revisionId: "v1 " }] },
    {
      projectId: "p1",
      targets: [
        { proposalId: "p1", revisionId: "v1" },
        { proposalId: "p1", revisionId: "v2" },
      ],
    },
  ])(
    "取り込み済み提案の再承認は不正payloadをN-APIへ渡さない: %j",
    async (payload) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        narrativeExtractionReapproveAppliedProposals: method,
      });
      const env = await dispatchInvoke(
        "narrative_extraction_reapprove_applied_proposals",
        { payload },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    },
  );

  it("取り込み済み提案の再承認は最大200件を受け付ける", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"approved":[],"skipped":[],"failed":[],"stopped":false}',
      );
    const { backend } = fakeBackend({
      narrativeExtractionReapproveAppliedProposals: method,
    });
    const payload = {
      projectId: "p1",
      targets: Array.from({ length: 200 }, (_, index) => ({
        proposalId: `p${index}`,
        revisionId: `v${index}`,
      })),
    };
    const env = await dispatchInvoke(
      "narrative_extraction_reapprove_applied_proposals",
      { payload },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(true);
    expect(method).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it("取り込み済み提案の再承認は200件を超えるpayloadをN-APIへ渡さない", async () => {
    const method = vi.fn();
    const { backend } = fakeBackend({
      narrativeExtractionReapproveAppliedProposals: method,
    });
    const payload = {
      projectId: "p1",
      targets: Array.from({ length: 201 }, (_, index) => ({
        proposalId: `p${index}`,
        revisionId: `v${index}`,
      })),
    };
    const env = await dispatchInvoke(
      "narrative_extraction_reapprove_applied_proposals",
      { payload },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    expect(method).not.toHaveBeenCalled();
  });

  it("取り込み済み提案の再承認は旧native bindingでbackend unavailableを返す", async () => {
    const { backend } = fakeBackend();
    delete (backend as Partial<NapiBackendLike>)
      .narrativeExtractionReapproveAppliedProposals;

    const env = await dispatchInvoke(
      "narrative_extraction_reapprove_applied_proposals",
      {
        payload: {
          projectId: "p1",
          targets: [{ proposalId: "p1", revisionId: "v1" }],
        },
      },
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeExtractionReapproveAppliedProposals`,
    });
  });

  describe("年表の入力", () => {
    const command = "chronicle_temporal_inputs_read";
    const request = { expectedWorkspacePath: "/w", projectId: "p" };
    const queryIdentity = {
      timeline: { kind: "exact", ref: "line" },
      worldline: { kind: "any" },
      narrativeLayer: { kind: "unresolved", reason: "unknown" },
    };
    const response = {
      projectId: "p",
      scenes: [
        {
          sceneId: "s",
          storyTimeOrder: null,
          queryIdentity,
          chronicleStartTime: 1,
          chronicleStartMinute: 2,
          chronicleStartGranularity: "time",
          chronicleEndTime: null,
          chronicleEndMinute: null,
          chronicleEndGranularity: "none",
          chroniclePrecision: "approx",
          version: 3,
          updatedAt: "t",
        },
      ],
      events: [
        {
          eventId: "e",
          ordinal: "a0",
          precision: "exact",
          linkedSceneIds: ["s"],
          startTime: 4,
          startMinute: null,
          startGranularity: "day",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
          version: 5,
          createdAt: "c",
          updatedAt: "u",
        },
      ],
      calendar: {
        daysPerYear: 365,
        seasonBoundaries: "[]",
        startYear: 1,
        months: "[]",
        weekdayNames: "[]",
        weekdayStartIndex: 0,
        leapRule: "{}",
        ageReckoning: "full",
        reform: "null",
        version: 6,
        updatedAt: "u",
      },
    };

    it("dateOrigin は app-provisional のみ省略可能な画面用欄として受け入れる", async () => {
      const method = vi.fn().mockResolvedValue(
        JSON.stringify({
          ...response,
          events: [{ ...response.events[0], dateOrigin: "app-provisional" }],
        }),
      );
      const { backend } = fakeBackend({ chronicleTemporalInputsRead: method });
      expect(
        await dispatchInvoke(command, request, { backend, shell: noShell }),
      ).toMatchObject({
        ok: true,
        value: { events: [{ dateOrigin: "app-provisional" }] },
      });
      method.mockResolvedValue(
        JSON.stringify({
          ...response,
          events: [{ ...response.events[0], dateOrigin: "human" }],
        }),
      );
      const rejected = await dispatchInvoke(command, request, {
        backend,
        shell: noShell,
      });
      expect(rejected.ok).toBe(false);
    });

    it("Main の識別だけを末尾に渡し、要求には入れない", async () => {
      const method = vi.fn().mockResolvedValue(JSON.stringify(response));
      const { backend } = fakeBackend({ chronicleTemporalInputsRead: method });
      const identity = { senderId: 7, callerId: "main" };
      const args = Object.defineProperty(
        { ...request, callerIdentity: "renderer" },
        "callerIdentity",
        {
          value: identity,
          enumerable: false,
        },
      );
      expect(
        await dispatchInvoke(command, args, { backend, shell: noShell }),
      ).toEqual({ ok: true, value: response });
      expect(method).toHaveBeenCalledExactlyOnceWith(
        request,
        JSON.stringify(identity),
      );
    });

    it("未知の欄、空の作品や作業場、未実装の Native を拒む", async () => {
      const method = vi.fn();
      const { backend } = fakeBackend({ chronicleTemporalInputsRead: method });
      for (const extra of [
        { sceneId: "s" },
        { projectId: "" },
        { expectedWorkspacePath: "" },
      ]) {
        expect(
          (
            await dispatchInvoke(
              command,
              { ...request, ...extra },
              { backend, shell: noShell },
            )
          ).ok,
        ).toBe(false);
      }
      expect(method).not.toHaveBeenCalled();
      expect(
        await dispatchInvoke(command, request, {
          backend: fakeBackend({ chronicleTemporalInputsRead: undefined })
            .backend,
          shell: noShell,
        }),
      ).toMatchObject({
        ok: false,
        error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method chronicleTemporalInputsRead`,
      });
    });

    it("応答の各階層で余分な欄、必須欄の欠け、異なる型を拒む", async () => {
      const method = vi.fn();
      const { backend } = fakeBackend({ chronicleTemporalInputsRead: method });
      const check = async (value: unknown) => {
        method.mockResolvedValueOnce(JSON.stringify(value));
        return (
          await dispatchInvoke(command, request, { backend, shell: noShell })
        ).ok;
      };
      expect(await check(response)).toBe(true);
      const withLink = (link: unknown) => ({
        ...response,
        events: [{ ...response.events[0], linkedSceneLinks: [link] }],
      });
      for (const kind of ["draw", "touch", "unclassified"]) {
        expect(await check(withLink({ sceneId: "s", kind }))).toBe(true);
      }
      expect(await check(withLink({ sceneId: "s", kind: "other" }))).toBe(
        false,
      );
      expect(await check(withLink({ sceneId: 1, kind: "draw" }))).toBe(false);
      expect(
        await check({
          ...response,
          scenes: [{ ...response.scenes[0], queryIdentity: null }],
          calendar: null,
        }),
      ).toBe(true);
      for (const select of [
        (r: typeof response) => r,
        (r: typeof response) => r.scenes[0],
        (r: typeof response) => r.events[0],
        (r: typeof response) => r.calendar,
        (r: typeof response) => r.scenes[0].queryIdentity,
        (r: typeof response) => r.scenes[0].queryIdentity.timeline,
        (r: typeof response) => r.scenes[0].queryIdentity.worldline,
        (r: typeof response) => r.scenes[0].queryIdentity.narrativeLayer,
      ]) {
        const copy = structuredClone(response);
        const row: Record<string, unknown> = select(copy);
        row.title = "extra";
        expect(await check(copy)).toBe(false);
        delete row.title;
        for (const [key, value] of Object.entries(row)) {
          delete row[key];
          expect(await check(copy), key).toBe(false);
          row[key] = false;
          expect(await check(copy), key).toBe(false);
          row[key] = value;
        }
      }
      expect(
        await check({
          ...response,
          events: [{ ...response.events[0], linkedSceneIds: [1] }],
        }),
      ).toBe(false);
      expect(
        await check({
          ...response,
          events: [{ ...response.events[0], startTime: 2 ** 53 }],
        }),
      ).toBe(false);
    });
  });

  it("A1 scene scope read は workspace/project/scene authority を Native へ渡す", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"registry":{"registryVersion":"narrative-scene-scope-registry/1","timelineRefs":[],"worldlineRefs":[],"narrativeLayerRefs":[]},"registryRevision":1,"registrySourceToken":"sha256:0000000000000000000000000000000000000000000000000000000000000000","registryUpdatedAt":"2026-09-13T00:00:00.000Z","binding":{"projectId":"project-1","sceneId":"scene-1"}}',
      );
    const { backend } = fakeBackend({
      narrativeSceneScopeRead: method,
    });
    const args = {
      expectedWorkspacePath: "/workspace/project-1",
      projectId: "project-1",
      sceneId: "scene-1",
    };

    const env = await dispatchInvoke("narrative_scene_scope_read", args, {
      backend,
      shell: noShell,
    });

    expect(env).toEqual({
      ok: true,
      value: {
        registry: {
          registryVersion: "narrative-scene-scope-registry/1",
          timelineRefs: [],
          worldlineRefs: [],
          narrativeLayerRefs: [],
        },
        registryRevision: 1,
        registrySourceToken:
          "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        registryUpdatedAt: "2026-09-13T00:00:00.000Z",
        binding: { projectId: "project-1", sceneId: "scene-1" },
      },
    });
    expect(method).toHaveBeenCalledExactlyOnceWith(args);
  });

  it("A1 scene scope read strips the main-only D2a caller identity before Native", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"registry":{"registryVersion":"narrative-scene-scope-registry/1","timelineRefs":[],"worldlineRefs":[],"narrativeLayerRefs":[]},"registryRevision":1,"registrySourceToken":"sha256:0000000000000000000000000000000000000000000000000000000000000000","registryUpdatedAt":"2026-09-13T00:00:00.000Z","binding":{"projectId":"project-1","sceneId":"scene-1"}}',
      );
    const { backend } = fakeBackend({
      narrativeSceneScopeRead: method,
    });
    const args = {
      expectedWorkspacePath: "/workspace/project-1",
      projectId: "project-1",
      sceneId: "scene-1",
      callerIdentity: {
        profileId: "profile-1",
        callerId: "caller-1",
        callerEpoch: 2,
        senderId: 7,
        workspaceId: null,
        sessionId: "session-1",
      },
    };

    const env = await dispatchInvoke("narrative_scene_scope_read", args, {
      backend,
      shell: noShell,
    });

    expect(env.ok).toBe(true);
    // The request keeps its deny-unknown-fields shape; the Main-issued
    // identity is the trailing wire argument (K3/2 Scope Native admission).
    expect(method).toHaveBeenCalledExactlyOnceWith(
      {
        expectedWorkspacePath: args.expectedWorkspacePath,
        projectId: args.projectId,
        sceneId: args.sceneId,
      },
      JSON.stringify(args.callerIdentity),
    );
  });

  describe("project Scene Scope default（SDEF/1 MD5、DR-SDEF-25・26）", () => {
    const mainLine = {
      timeline: { kind: "exact", ref: "timeline:main" },
      worldline: { kind: "exact", ref: "worldline:prime" },
      narrativeLayer: { kind: "exact", ref: "layer:manuscript" },
    };
    const readResult = {
      projectId: "project-1",
      default: {
        state: "set",
        queryIdentity: mainLine,
        materialConstraint: mainLine,
      },
      version: 1,
      sourceToken:
        "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      updatedAt: "2026-11-04T00:00:00.000Z",
    };
    const updatePayload = {
      projectId: "project-1",
      requestId: "default-request-1",
      sessionId: "default-session-1",
      eventUid: "default-event-1",
      baseVersion: 0,
      updatedAt: "2026-11-04T00:00:00.000Z",
      default: {
        state: "set",
        queryIdentity: mainLine,
        materialConstraint: mainLine,
      },
    };
    const callerIdentity = {
      profileId: "profile-1",
      callerId: "caller-1",
      callerEpoch: 2,
      senderId: 7,
      workspaceId: null,
      sessionId: "session-1",
    };

    it("read は typed request だけを Native へ渡し、caller identity を末尾の引数にする", async () => {
      const method = vi.fn().mockResolvedValue(JSON.stringify(readResult));
      const { backend } = fakeBackend({
        narrativeScopeProjectDefaultRead: method,
      });
      const env = await dispatchInvoke(
        "narrative_scope_project_default_read",
        {
          expectedWorkspacePath: "/workspace/project-1",
          projectId: "project-1",
          callerIdentity,
        },
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: readResult });
      expect(method).toHaveBeenCalledExactlyOnceWith(
        {
          expectedWorkspacePath: "/workspace/project-1",
          projectId: "project-1",
        },
        JSON.stringify(callerIdentity),
      );
    });

    it("read は未知の key と空の値を Native の前に拒否する", async () => {
      const method = vi.fn().mockResolvedValue(JSON.stringify(readResult));
      const { backend } = fakeBackend({
        narrativeScopeProjectDefaultRead: method,
      });
      for (const args of [
        {
          expectedWorkspacePath: "/workspace/project-1",
          projectId: "project-1",
          sceneId: "scene-1",
        },
        { expectedWorkspacePath: "/workspace/project-1", projectId: "" },
        { projectId: "project-1" },
      ]) {
        const env = await dispatchInvoke(
          "narrative_scope_project_default_read",
          args,
          { backend, shell: noShell },
        );
        expect(env.ok).toBe(false);
      }
      expect(method).not.toHaveBeenCalled();
      const unavailable = await dispatchInvoke(
        "narrative_scope_project_default_read",
        {
          expectedWorkspacePath: "/workspace/project-1",
          projectId: "project-1",
        },
        { backend: fakeBackend().backend, shell: noShell },
      );
      expect(unavailable).toMatchObject({
        ok: false,
        error: expect.stringContaining("IPC_BACKEND_UNAVAILABLE"),
      });
    });

    it("update は baseVersion 0 の set と none を通し、payload をそのまま一度だけ渡す", async () => {
      const method = vi.fn().mockResolvedValue(JSON.stringify(readResult));
      const { backend } = fakeBackend({
        narrativeScopeProjectDefaultUpdate: method,
      });
      const env = await dispatchInvoke(
        "narrative_scope_project_default_update",
        {
          expectedWorkspacePath: "/workspace/project-1",
          payload: updatePayload,
          callerIdentity,
        },
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: readResult });
      expect(method).toHaveBeenCalledExactlyOnceWith(
        {
          expectedWorkspacePath: "/workspace/project-1",
          payload: updatePayload,
        },
        JSON.stringify(callerIdentity),
      );
      const none = {
        ...updatePayload,
        baseVersion: 3,
        default: { state: "none" },
      };
      await expect(
        dispatchInvoke(
          "narrative_scope_project_default_update",
          { expectedWorkspacePath: "/workspace/project-1", payload: none },
          { backend, shell: noShell },
        ),
      ).resolves.toMatchObject({ ok: true });
      expect(method).toHaveBeenLastCalledWith({
        expectedWorkspacePath: "/workspace/project-1",
        payload: none,
      });
    });

    it("update は未知の key・負の version・閉じていない既定を Native の前に拒否する", async () => {
      const method = vi.fn().mockResolvedValue(JSON.stringify(readResult));
      const { backend } = fakeBackend({
        narrativeScopeProjectDefaultUpdate: method,
      });
      const flashback = {
        ...mainLine,
        timeline: { kind: "exact", ref: "timeline:flashback" },
      };
      const { eventUid: _eventUid, ...missingEventUid } = updatePayload;
      const invalidPayloads: unknown[] = [
        { ...updatePayload, extra: true },
        missingEventUid,
        { ...updatePayload, baseVersion: -1 },
        { ...updatePayload, baseVersion: 1.5 },
        { ...updatePayload, requestId: "" },
        {
          ...updatePayload,
          default: { state: "none", queryIdentity: mainLine },
        },
        { ...updatePayload, default: { state: "any" } },
        {
          ...updatePayload,
          default: { ...updatePayload.default, extra: 1 },
        },
        {
          ...updatePayload,
          default: {
            ...updatePayload.default,
            queryIdentity: { ...mainLine, timeline: { kind: "any" } },
          },
        },
        // A non-exact kind is refused even when it carries a ref
        // (PR-2 review: surviving mutant of the `kind` check).
        {
          ...updatePayload,
          default: {
            ...updatePayload.default,
            queryIdentity: {
              ...mainLine,
              timeline: { kind: "any", ref: "timeline:main" },
            },
            materialConstraint: {
              ...mainLine,
              timeline: { kind: "any", ref: "timeline:main" },
            },
          },
        },
        {
          ...updatePayload,
          default: {
            ...updatePayload.default,
            queryIdentity: {
              ...mainLine,
              timeline: { kind: "unresolved", reason: "x" },
            },
          },
        },
        {
          ...updatePayload,
          default: {
            ...updatePayload.default,
            queryIdentity: {
              ...mainLine,
              timeline: { kind: "exact", ref: "timeline:main", extra: 1 },
            },
          },
        },
        {
          ...updatePayload,
          default: {
            ...updatePayload.default,
            queryIdentity: { ...mainLine, holder: { kind: "reader" } },
          },
        },
        {
          ...updatePayload,
          default: { ...updatePayload.default, materialConstraint: flashback },
        },
      ];
      for (const payload of invalidPayloads) {
        const env = await dispatchInvoke(
          "narrative_scope_project_default_update",
          { expectedWorkspacePath: "/workspace/project-1", payload },
          { backend, shell: noShell },
        );
        expect(env.ok).toBe(false);
      }
      const unknownTop = await dispatchInvoke(
        "narrative_scope_project_default_update",
        {
          expectedWorkspacePath: "/workspace/project-1",
          payload: updatePayload,
          sceneId: "scene-1",
        },
        { backend, shell: noShell },
      );
      expect(unknownTop.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    });
  });

  it("A1 scene scope mutation は未知の引数を拒否し、typed payloadを一度だけ渡す", async () => {
    const method = vi
      .fn()
      .mockResolvedValue(
        '{"binding":{"projectId":"project-1","sceneId":"scene-1","version":2}}',
      );
    const { backend } = fakeBackend({
      narrativeSceneScopeUpdate: method,
    });
    const payload = {
      projectId: "project-1",
      sceneId: "scene-1",
      requestId: "scope-request-1",
      sessionId: "scope-session-1",
      eventUid: "scope-event-1",
      baseVersion: 1,
      updatedAt: "2026-09-13T00:00:00.000Z",
      scope: {
        schemaVersion: 1,
        compatibilityMarker: "explicit",
        queryIdentity: {
          timeline: { kind: "unresolved", reason: "pending" },
          worldline: { kind: "unresolved", reason: "pending" },
          narrativeLayer: { kind: "unresolved", reason: "pending" },
        },
        materialConstraint: {
          timeline: { kind: "any" },
          worldline: { kind: "any" },
          narrativeLayer: { kind: "any" },
        },
        knowledgeHolder: { kind: "reader" },
        audience: { kind: "reader" },
      },
    };
    const args = {
      expectedWorkspacePath: "/workspace/project-1",
      payload,
      callerIdentity: {
        profileId: "profile-1",
        callerId: "caller-1",
        callerEpoch: 2,
        senderId: 7,
        workspaceId: null,
        sessionId: "session-1",
      },
    };
    const nativeArgs = {
      expectedWorkspacePath: args.expectedWorkspacePath,
      payload: args.payload,
    };

    const env = await dispatchInvoke("narrative_scene_scope_update", args, {
      backend,
      shell: noShell,
    });
    expect(env).toEqual({
      ok: true,
      value: {
        binding: { projectId: "project-1", sceneId: "scene-1", version: 2 },
      },
    });
    expect(method).toHaveBeenCalledExactlyOnceWith(
      nativeArgs,
      JSON.stringify(args.callerIdentity),
    );

    const rejected = await dispatchInvoke(
      "narrative_scene_scope_update",
      { ...args, unexpected: true },
      { backend, shell: noShell },
    );
    expect(rejected.ok).toBe(false);
    expect(method).toHaveBeenCalledExactlyOnceWith(
      nativeArgs,
      JSON.stringify(args.callerIdentity),
    );
  });

  describe("本文宣言の2つの入口（CB-2）", () => {
    const values = {
      story: "independent",
      auto: "independent",
      phase: "independent",
      reveal: "non-secret",
      pov: "independent",
    };
    const declareArgs = () => ({
      expectedWorkspacePath: "/workspace/project-1",
      payload: {
        projectId: "project-1",
        sceneId: "scene-1",
        requestId: "request-1",
        expected: { scopeVersion: 1, scopeToken: "t", declarationToken: null },
        values,
      },
    });
    const revokeArgs = () => ({
      expectedWorkspacePath: "/workspace/project-1",
      payload: {
        projectId: "project-1",
        sceneId: "scene-1",
        requestId: "request-2",
        declarationToken: "token",
      },
    });

    it("declare は closed な payload だけを渡し、grant は symbol sidecar から第3引数にだけ載せる", async () => {
      const method = vi.fn().mockResolvedValue('{"outcome":"declared"}');
      const { backend } = fakeBackend({
        narrativeSceneBodyDeclarationDeclare: method,
      });
      const callerIdentity = { callerId: "c" };
      const args = { ...declareArgs(), callerIdentity };
      const sidecar = { grantId: "g-1", senderId: 7, windowId: 11 };
      Object.defineProperty(args, MAIN_GRANT_SIDECAR, {
        value: sidecar,
        enumerable: false,
      });
      const env = await dispatchInvoke(
        "narrative_scene_body_declaration_declare",
        args,
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: { outcome: "declared" } });
      expect(method).toHaveBeenCalledExactlyOnceWith(
        declareArgs(),
        JSON.stringify(callerIdentity),
        JSON.stringify(sidecar),
      );
    });

    it("grant が無ければ trailing 引数を付けない（Native が MAIN_GRANT_REQUIRED で拒否する）", async () => {
      const method = vi.fn().mockResolvedValue('{"outcome":"declared"}');
      const { backend } = fakeBackend({
        narrativeSceneBodyDeclarationDeclare: method,
      });
      await dispatchInvoke(
        "narrative_scene_body_declaration_declare",
        declareArgs(),
        { backend, shell: noShell },
      );
      expect(method).toHaveBeenCalledExactlyOnceWith(declareArgs());
    });

    it("enumerable な grant の欄、宣言の ID・時刻・digest、未知の欄を拒否する", async () => {
      const method = vi.fn().mockResolvedValue("{}");
      const { backend } = fakeBackend({
        narrativeSceneBodyDeclarationDeclare: method,
        narrativeSceneBodyDeclarationRevoke: method,
      });
      const bad = [
        { ...declareArgs(), grant: { grantId: "g" } },
        { ...declareArgs(), grantId: "g" },
        { ...declareArgs(), senderId: 1 },
        { ...declareArgs(), unexpected: true },
        {
          ...declareArgs(),
          payload: { ...declareArgs().payload, declarationId: "d" },
        },
        {
          ...declareArgs(),
          payload: { ...declareArgs().payload, declaredAt: "2026-10-18" },
        },
        {
          ...declareArgs(),
          payload: { ...declareArgs().payload, digest: "sha256:x" },
        },
        {
          ...declareArgs(),
          payload: { ...declareArgs().payload, grant: "g" },
        },
        {
          ...declareArgs(),
          payload: {
            ...declareArgs().payload,
            expected: {
              scopeVersion: 1,
              scopeToken: "t",
              declarationToken: null,
              extra: 1,
            },
          },
        },
        { ...declareArgs(), payload: { projectId: "p" } },
        { expectedWorkspacePath: "/w" },
      ];
      for (const args of bad) {
        const env = await dispatchInvoke(
          "narrative_scene_body_declaration_declare",
          args,
          { backend, shell: noShell },
        );
        expect(env.ok, JSON.stringify(args)).toBe(false);
      }
      for (const args of [
        { ...revokeArgs(), grant: { grantId: "g" } },
        { ...revokeArgs(), payload: { ...revokeArgs().payload, grantId: "g" } },
        {
          ...revokeArgs(),
          payload: { ...revokeArgs().payload, declarationToken: "" },
        },
        {
          ...revokeArgs(),
          payload: { ...revokeArgs().payload, declarationId: "d" },
        },
      ]) {
        const env = await dispatchInvoke(
          "narrative_scene_body_declaration_revoke",
          args,
          { backend, shell: noShell },
        );
        expect(env.ok, JSON.stringify(args)).toBe(false);
      }
      expect(method).not.toHaveBeenCalled();
    });

    it("revoke は grant を受け取らず、caller identity だけを trailing に渡す", async () => {
      const method = vi.fn().mockResolvedValue('{"outcome":"revoked"}');
      const { backend } = fakeBackend({
        narrativeSceneBodyDeclarationRevoke: method,
      });
      const callerIdentity = { callerId: "c" };
      const args = { ...revokeArgs(), callerIdentity };
      // Even a sidecar on the args is not forwarded by the revoke entry.
      Object.defineProperty(args, MAIN_GRANT_SIDECAR, {
        value: { grantId: "g-1", senderId: 7, windowId: 11 },
        enumerable: false,
      });
      const env = await dispatchInvoke(
        "narrative_scene_body_declaration_revoke",
        args,
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: { outcome: "revoked" } });
      expect(method).toHaveBeenCalledExactlyOnceWith(
        revokeArgs(),
        JSON.stringify(callerIdentity),
      );
    });

    const stateArgs = () => ({
      expectedWorkspacePath: "/workspace/project-1",
      payload: { projectId: "project-1", sceneId: "scene-1" },
    });

    it("state（CB-3）は Scene の2つの key だけを渡し、grant の sidecar は読まない", async () => {
      const response = {
        occ: { scopeVersion: 1, scopeToken: "t" },
        declarationToken: null,
        state: { kind: "none", blocker: null },
      };
      const method = vi.fn().mockResolvedValue(JSON.stringify(response));
      const { backend } = fakeBackend({
        narrativeSceneBodyDeclarationState: method,
      });
      const callerIdentity = { callerId: "c" };
      const args = { ...stateArgs(), callerIdentity };
      Object.defineProperty(args, MAIN_GRANT_SIDECAR, {
        value: { grantId: "g-1", senderId: 7, windowId: 11 },
        enumerable: false,
      });
      const env = await dispatchInvoke(
        "narrative_scene_body_declaration_state",
        args,
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: response });
      expect(method).toHaveBeenCalledExactlyOnceWith(
        stateArgs(),
        JSON.stringify(callerIdentity),
      );
      // Without an identity the call keeps its original arity.
      method.mockClear();
      await dispatchInvoke(
        "narrative_scene_body_declaration_state",
        stateArgs(),
        {
          backend,
          shell: noShell,
        },
      );
      expect(method).toHaveBeenCalledExactlyOnceWith(stateArgs());
    });

    it("state は grant・request ID・declaration token・未知の欄を dispatch の前に拒否する", async () => {
      const method = vi.fn().mockResolvedValue("{}");
      const { backend } = fakeBackend({
        narrativeSceneBodyDeclarationState: method,
      });
      const withPayload = (extra: Record<string, unknown>) => ({
        ...stateArgs(),
        payload: { ...stateArgs().payload, ...extra },
      });
      const bad = [
        { ...stateArgs(), grant: { grantId: "g" } },
        { ...stateArgs(), grantId: "g" },
        { ...stateArgs(), unexpected: true },
        withPayload({ requestId: "r" }),
        withPayload({ declarationToken: "t" }),
        withPayload({ declarationId: "d" }),
        withPayload({ grant: "g" }),
        withPayload({ projectId: "" }),
        withPayload({ sceneId: 1 }),
        { ...stateArgs(), payload: { projectId: "p" } },
        { ...stateArgs(), expectedWorkspacePath: "" },
        { expectedWorkspacePath: "/w" },
      ];
      for (const args of bad) {
        const env = await dispatchInvoke(
          "narrative_scene_body_declaration_state",
          args,
          { backend, shell: noShell },
        );
        expect(env.ok, JSON.stringify(args)).toBe(false);
      }
      expect(method).not.toHaveBeenCalled();
    });

    it("不正な sidecar の形は dispatch の前に拒否する", async () => {
      const method = vi.fn().mockResolvedValue("{}");
      const { backend } = fakeBackend({
        narrativeSceneBodyDeclarationDeclare: method,
      });
      for (const value of [
        null,
        "g",
        { grantId: "g" },
        { grantId: "g", senderId: "7", windowId: 1 },
        { grantId: "g", senderId: 7, windowId: 1, extra: 1 },
      ]) {
        const args = declareArgs();
        Object.defineProperty(args, MAIN_GRANT_SIDECAR, {
          value,
          enumerable: false,
        });
        const env = await dispatchInvoke(
          "narrative_scene_body_declaration_declare",
          args,
          { backend, shell: noShell },
        );
        expect(env.ok, JSON.stringify(value)).toBe(false);
      }
      expect(method).not.toHaveBeenCalled();
    });

    it("Main 専用の grant と gate の N-API は renderer の command 表に無い", () => {
      for (const name of [
        "main_grant_preview",
        "main_grant_issue",
        "main_grant_revoke",
        "main_grant_revoke_sender",
        "main_open_pre_publication_gate",
      ]) {
        expect(NAPI_COMMANDS).not.toHaveProperty(name);
      }
    });
  });

  it("semantic per-entity commands forward workspace/project authority before the entity id", async () => {
    const semanticIndexScene = vi.fn().mockResolvedValue("1");
    const codexIndexEntry = vi.fn().mockResolvedValue("2");
    const eventsIndexEntry = vi.fn().mockResolvedValue("3");
    const chatIndexMessage = vi.fn().mockResolvedValue("4");
    const { backend } = fakeBackend({
      semanticIndexScene: semanticIndexScene as never,
      codexIndexEntry: codexIndexEntry as never,
      eventsIndexEntry: eventsIndexEntry as never,
      chatIndexMessage: chatIndexMessage as never,
    });
    const authority = {
      expectedWorkspacePath: "/workspace/project-1",
      projectId: "project-1",
    };

    await dispatchInvoke(
      "semantic_index_scene",
      { ...authority, sceneId: "scene-1" },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "codex_index_entry",
      { ...authority, entryId: "entry-1" },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "events_index_entry",
      { ...authority, eventId: "event-1" },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "chat_index_message",
      { ...authority, messageId: "message-1" },
      { backend, shell: noShell },
    );

    expect(semanticIndexScene).toHaveBeenCalledExactlyOnceWith(
      "/workspace/project-1",
      "project-1",
      "scene-1",
    );
    expect(codexIndexEntry).toHaveBeenCalledExactlyOnceWith(
      "/workspace/project-1",
      "project-1",
      "entry-1",
    );
    expect(eventsIndexEntry).toHaveBeenCalledExactlyOnceWith(
      "/workspace/project-1",
      "project-1",
      "event-1",
    );
    expect(chatIndexMessage).toHaveBeenCalledExactlyOnceWith(
      "/workspace/project-1",
      "project-1",
      "message-1",
    );
  });

  it.each([
    {
      command: "semantic_search",
      methodName: "semanticSearch",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
        query: "storm",
        limit: 5,
        sceneScope: null,
        descriptionMode: false,
      },
      expected: [
        "/workspace/project-1",
        "project-1",
        "storm",
        5,
        undefined,
        false,
      ],
    },
    {
      command: "semantic_reindex_all",
      methodName: "semanticReindexAll",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
        runId: "run-1",
      },
      expected: ["/workspace/project-1", "project-1", "run-1"],
    },
    {
      command: "codex_semantic_search",
      methodName: "codexSemanticSearch",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
        query: "hero",
        limit: 6,
      },
      expected: ["/workspace/project-1", "project-1", "hero", 6],
    },
    {
      command: "codex_reindex_all",
      methodName: "codexReindexAll",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
      },
      expected: ["/workspace/project-1", "project-1"],
    },
    {
      command: "events_semantic_search",
      methodName: "eventsSemanticSearch",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
        query: "storm",
        limit: 7,
      },
      expected: ["/workspace/project-1", "project-1", "storm", 7],
    },
    {
      command: "events_reindex_all",
      methodName: "eventsReindexAll",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
      },
      expected: ["/workspace/project-1", "project-1"],
    },
    {
      command: "chat_message_search",
      methodName: "chatMessageSearch",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
        query: "memory",
        limit: 8,
      },
      expected: ["/workspace/project-1", "project-1", "memory", 8],
    },
    {
      command: "chat_reindex_all",
      methodName: "chatReindexAll",
      args: {
        expectedWorkspacePath: "/workspace/project-1",
        projectId: "project-1",
      },
      expected: ["/workspace/project-1", "project-1"],
    },
  ])(
    "$command forwards the immutable workspace path before inference inputs",
    async ({ command, methodName, args, expected }) => {
      const method = vi.fn().mockResolvedValue("[]");
      const { backend } = fakeBackend({
        [methodName]: method,
      } as Partial<NapiBackendLike>);

      const env = await dispatchInvoke(command, args, {
        backend,
        shell: noShell,
      });

      expect(env.ok).toBe(true);
      expect(method).toHaveBeenCalledExactlyOnceWith(...expected);
    },
  );

  it.each([
    ["semantic_search", "semanticSearch", { query: "storm", limit: 5 }],
    ["semantic_reindex_all", "semanticReindexAll", {}],
    [
      "codex_semantic_search",
      "codexSemanticSearch",
      { query: "hero", limit: 5 },
    ],
    ["codex_reindex_all", "codexReindexAll", {}],
    [
      "events_semantic_search",
      "eventsSemanticSearch",
      { query: "storm", limit: 5 },
    ],
    ["events_reindex_all", "eventsReindexAll", {}],
    ["chat_message_search", "chatMessageSearch", { query: "memory", limit: 5 }],
    ["chat_reindex_all", "chatReindexAll", {}],
  ])(
    "%s rejects a missing workspace path before native inference",
    async (command, methodName, commandArgs) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        [methodName]: method,
      } as Partial<NapiBackendLike>);

      const env = await dispatchInvoke(
        command,
        { projectId: "project-1", ...commandArgs },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    },
  );

  it("db_execute: {sql, params, method} → 位置引数、JSON 文字列 → オブジェクト", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "db_execute",
      { sql: "SELECT ?", params: [1], method: "all" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "dbExecute", args: ["SELECT ?", [1], "all"] },
    ]);
    // Tauri ワイヤ同形: invoke<QueryResult> が {rows} オブジェクトを受け取る
    expect(env).toEqual({ ok: true, value: { rows: [[1]] } });
  });

  it("db_execute_batch: {statements} を素通しし最終文の rows を返す", async () => {
    const { backend, calls } = fakeBackend();
    const statements = [{ sql: "INSERT …", params: [], method: "run" }];
    const env = await dispatchInvoke(
      "db_execute_batch",
      { statements },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "dbExecuteBatch", args: [statements] }]);
    expect(env).toEqual({ ok: true, value: { rows: [] } });
  });

  it("narrative_runtime_policy_get: 引数なしで Native JSON を typed policy へ parse する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "narrative_runtime_policy_get",
      {},
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "narrativeRuntimePolicyGet", args: [] }]);
    expect(env).toEqual({
      ok: true,
      value: {
        runtimeMode: "review-only",
        maintenanceEnabled: false,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
        version: 1,
        effectiveMode: "review-only",
        maintenancePreviewAllowed: false,
      },
    });
  });

  it("narrative_runtime_policy_set: deep-validated CAS payload だけを native adapter へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      expectedVersion: 1,
      runtimeMode: "manual-apply",
      maintenanceEnabled: false,
      genericImportEnabled: false,
      backgroundAiEnabled: false,
    };
    const env = await dispatchInvoke(
      "narrative_runtime_policy_set",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "narrativeRuntimePolicySet", args: [payload] },
    ]);
    expect(env).toEqual({
      ok: true,
      value: {
        runtimeMode: "manual-apply",
        maintenanceEnabled: false,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
        version: 2,
        effectiveMode: "manual-apply",
        maintenancePreviewAllowed: false,
      },
    });
  });

  it("narrative_runtime_policy_set は malformed payload と backend skew を明示拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const valid = {
      expectedVersion: 1,
      runtimeMode: "review-only",
      maintenanceEnabled: false,
      genericImportEnabled: false,
      backgroundAiEnabled: false,
    };
    const invalidPayloads: unknown[] = [
      null,
      [],
      "payload",
      {},
      { ...valid, expectedVersion: -1 },
      { ...valid, expectedVersion: 1.5 },
      { ...valid, expectedVersion: "1" },
      { ...valid, runtimeMode: "full" },
      { ...valid, maintenanceEnabled: "true" },
      { ...valid, genericImportEnabled: 1 },
      { ...valid, backgroundAiEnabled: null },
      { ...valid, extra: true },
      {
        expectedVersion: 1,
        runtimeMode: "review-only",
        maintenanceEnabled: false,
        genericImportEnabled: false,
      },
    ];

    for (const payload of invalidPayloads) {
      const result = await dispatchInvoke(
        "narrative_runtime_policy_set",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);

    const missingPayload = await dispatchInvoke(
      "narrative_runtime_policy_set",
      {},
      { backend, shell: noShell },
    );
    expect(missingPayload.ok).toBe(false);

    const unavailable = await dispatchInvoke(
      "narrative_runtime_policy_set",
      { payload: valid },
      { backend: null, shell: noShell },
    );
    expect(unavailable).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} narrative_runtime_policy_set`,
    });

    const missingMethod = await dispatchInvoke(
      "narrative_runtime_policy_set",
      { payload: valid },
      {
        backend: {
          ...backend,
          narrativeRuntimePolicySet: undefined,
        },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeRuntimePolicySet`,
    });
  });

  it("narrative_runtime_policy_set は CAS conflict marker をそのまま伝播する", async () => {
    const { backend } = fakeBackend({
      narrativeRuntimePolicySet: vi
        .fn()
        .mockRejectedValue(
          new Error(
            "NARRATIVE_RUNTIME_POLICY_CONFLICT: runtime policy version conflict",
          ),
        ) as never,
    });
    const env = await dispatchInvoke(
      "narrative_runtime_policy_set",
      {
        payload: {
          expectedVersion: 1,
          runtimeMode: "manual-apply",
          maintenanceEnabled: false,
          genericImportEnabled: false,
          backgroundAiEnabled: false,
        },
      },
      { backend, shell: noShell },
    );
    expect(env).toMatchObject({
      ok: false,
      error:
        "NARRATIVE_RUNTIME_POLICY_CONFLICT: runtime policy version conflict",
    });
  });

  it("narrative_maintenance_attention_set: actor/idempotency/OCC 込みの payload を native adapter へ渡す", async () => {
    const narrativeMaintenanceAttentionSet = vi
      .fn()
      .mockResolvedValue('{"findingKey":"finding-1","version":1}');
    const { backend } = fakeBackend({
      narrativeMaintenanceAttentionSet:
        narrativeMaintenanceAttentionSet as never,
    });
    const payload = {
      ...MAINTENANCE_ATTENTION_SET_PAYLOAD,
      snoozedUntil: "2026-09-01T00:00:00.000Z",
      reason: "材料が揃うまで保留",
    };
    const env = await dispatchInvoke(
      "narrative_maintenance_attention_set",
      { payload },
      { backend, shell: noShell },
    );
    expect(narrativeMaintenanceAttentionSet).toHaveBeenCalledWith(payload);
    expect(env).toEqual({
      ok: true,
      value: { findingKey: "finding-1", version: 1 },
    });
  });

  it("narrative_maintenance_attention_set: 任意項目なし・expectedVersion=0（行未作成期待）を受理する", async () => {
    const narrativeMaintenanceAttentionSet = vi
      .fn()
      .mockResolvedValue('{"findingKey":"finding-1","version":1}');
    const { backend } = fakeBackend({
      narrativeMaintenanceAttentionSet:
        narrativeMaintenanceAttentionSet as never,
    });
    const env = await dispatchInvoke(
      "narrative_maintenance_attention_set",
      { payload: MAINTENANCE_ATTENTION_SET_PAYLOAD },
      { backend, shell: noShell },
    );
    expect(narrativeMaintenanceAttentionSet).toHaveBeenCalledWith(
      MAINTENANCE_ATTENTION_SET_PAYLOAD,
    );
    expect(env).toMatchObject({ ok: true });
  });

  it("narrative_maintenance_attention_set は必須 actor/requestId/OCC 欠落と旧 setBy を拒否する", async () => {
    const narrativeMaintenanceAttentionSet = vi
      .fn()
      .mockResolvedValue('{"findingKey":"finding-1","version":1}');
    const { backend } = fakeBackend({
      narrativeMaintenanceAttentionSet:
        narrativeMaintenanceAttentionSet as never,
    });
    const valid = MAINTENANCE_ATTENTION_SET_PAYLOAD;
    const invalidPayloads: unknown[] = [
      null,
      [],
      "payload",
      {},
      // 旧 wire: setBy は削除済みなので unknown field で落ちる
      { ...valid, setBy: "actor-1" },
      omitKey(valid, "actorId"),
      omitKey(valid, "requestId"),
      omitKey(valid, "expectedVersion"),
      omitKey(valid, "projectId"),
      omitKey(valid, "findingKey"),
      omitKey(valid, "disposition"),
      omitKey(valid, "materialBasisDigest"),
      { ...valid, actorId: "" },
      { ...valid, actorId: 1 },
      { ...valid, actorId: null },
      { ...valid, requestId: "" },
      { ...valid, requestId: 42 },
      { ...valid, projectId: "" },
      { ...valid, findingKey: "" },
      { ...valid, materialBasisDigest: "" },
      { ...valid, disposition: "ignored" },
      { ...valid, disposition: null },
      { ...valid, expectedVersion: -1 },
      { ...valid, expectedVersion: 1.5 },
      { ...valid, expectedVersion: "1" },
      { ...valid, expectedVersion: null },
      { ...valid, expectedVersion: Number.NaN },
      { ...valid, snoozedUntil: 1 },
      { ...valid, reason: 1 },
      { ...valid, extra: true },
    ];

    for (const payload of invalidPayloads) {
      const result = await dispatchInvoke(
        "narrative_maintenance_attention_set",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(narrativeMaintenanceAttentionSet).not.toHaveBeenCalled();

    const missingPayload = await dispatchInvoke(
      "narrative_maintenance_attention_set",
      {},
      { backend, shell: noShell },
    );
    expect(missingPayload.ok).toBe(false);

    const setByError = await dispatchInvoke(
      "narrative_maintenance_attention_set",
      { payload: { ...valid, setBy: "actor-1" } },
      { backend, shell: noShell },
    );
    expect(setByError).toMatchObject({
      ok: false,
      error:
        "invalid args `setBy` for command `narrative_maintenance_attention_set`: unknown field",
    });

    const occError = await dispatchInvoke(
      "narrative_maintenance_attention_set",
      { payload: { ...valid, expectedVersion: -1 } },
      { backend, shell: noShell },
    );
    expect(occError).toMatchObject({
      ok: false,
      error:
        "invalid args `expectedVersion` for command `narrative_maintenance_attention_set`: expected a non-negative safe integer",
    });

    const missingMethod = await dispatchInvoke(
      "narrative_maintenance_attention_set",
      { payload: valid },
      {
        backend: { ...backend, narrativeMaintenanceAttentionSet: undefined },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeMaintenanceAttentionSet`,
    });
  });

  it("narrative_maintenance_attention_clear: actor/idempotency/OCC 必須の payload を native adapter へ渡す", async () => {
    const narrativeMaintenanceAttentionClear = vi
      .fn()
      .mockResolvedValue('{"findingKey":"finding-1","cleared":true}');
    const { backend } = fakeBackend({
      narrativeMaintenanceAttentionClear:
        narrativeMaintenanceAttentionClear as never,
    });
    const env = await dispatchInvoke(
      "narrative_maintenance_attention_clear",
      { payload: MAINTENANCE_ATTENTION_CLEAR_PAYLOAD },
      { backend, shell: noShell },
    );
    expect(narrativeMaintenanceAttentionClear).toHaveBeenCalledWith(
      MAINTENANCE_ATTENTION_CLEAR_PAYLOAD,
    );
    expect(env).toEqual({
      ok: true,
      value: { findingKey: "finding-1", cleared: true },
    });
  });

  it("narrative_maintenance_attention_clear は必須 actor/requestId/OCC を強制する", async () => {
    const narrativeMaintenanceAttentionClear = vi
      .fn()
      .mockResolvedValue('{"findingKey":"finding-1","cleared":true}');
    const { backend } = fakeBackend({
      narrativeMaintenanceAttentionClear:
        narrativeMaintenanceAttentionClear as never,
    });
    const valid = MAINTENANCE_ATTENTION_CLEAR_PAYLOAD;
    const invalidPayloads: unknown[] = [
      null,
      [],
      "payload",
      {},
      omitKey(valid, "projectId"),
      omitKey(valid, "findingKey"),
      omitKey(valid, "actorId"),
      omitKey(valid, "requestId"),
      omitKey(valid, "expectedVersion"),
      { ...valid, projectId: "" },
      { ...valid, findingKey: "" },
      { ...valid, actorId: "" },
      { ...valid, actorId: null },
      { ...valid, requestId: "" },
      { ...valid, requestId: 7 },
      { ...valid, expectedVersion: -1 },
      { ...valid, expectedVersion: 2.5 },
      { ...valid, expectedVersion: "2" },
      { ...valid, expectedVersion: null },
      { ...valid, setBy: "actor-1" },
      { ...valid, reason: "なんとなく" },
      { ...valid, extra: true },
    ];

    for (const payload of invalidPayloads) {
      const result = await dispatchInvoke(
        "narrative_maintenance_attention_clear",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(narrativeMaintenanceAttentionClear).not.toHaveBeenCalled();

    const missingActor = await dispatchInvoke(
      "narrative_maintenance_attention_clear",
      { payload: omitKey(valid, "actorId") },
      { backend, shell: noShell },
    );
    expect(missingActor).toMatchObject({
      ok: false,
      error:
        "invalid args `actorId` for command `narrative_maintenance_attention_clear`: expected a string",
    });

    const missingMethod = await dispatchInvoke(
      "narrative_maintenance_attention_clear",
      { payload: valid },
      {
        backend: { ...backend, narrativeMaintenanceAttentionClear: undefined },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method narrativeMaintenanceAttentionClear`,
    });
  });

  it("editor sticky commands keep DTO validation and backend mapping typed", async () => {
    const editorStickyCreate = vi
      .fn()
      .mockResolvedValue(
        '{"id":"sticky-1","projectId":"project-1","documentKey":"tree:database:scene-1"}',
      );
    const { backend } = fakeBackend({
      editorStickyCreate: editorStickyCreate as never,
    });
    const payload = {
      projectId: "project-1",
      documentKey: "tree:database:scene-1",
      body: '{"type":"doc","content":[]}',
      paletteId: "post-it-playful",
      colorSlot: 0,
      inlineOffset: 12,
      blockOffset: 24,
      zIndex: 0,
    };
    const env = await dispatchInvoke(
      "editor_sticky_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(editorStickyCreate).toHaveBeenCalledExactlyOnceWith(payload);
    expect(env).toEqual({
      ok: true,
      value: {
        id: "sticky-1",
        projectId: "project-1",
        documentKey: "tree:database:scene-1",
      },
    });

    const restorePayload = { ...payload, id: "sticky-restore" };
    const restored = await dispatchInvoke(
      "editor_sticky_create",
      { payload: restorePayload },
      { backend, shell: noShell },
    );
    expect(editorStickyCreate).toHaveBeenLastCalledWith(restorePayload);
    expect(restored.ok).toBe(true);

    const invalidId = await dispatchInvoke(
      "editor_sticky_create",
      { payload: { ...payload, id: "" } },
      { backend, shell: noShell },
    );
    expect(invalidId.ok).toBe(false);
    expect(editorStickyCreate).toHaveBeenCalledTimes(2);

    const invalid = await dispatchInvoke(
      "editor_sticky_create",
      { payload: { ...payload, colorSlot: "0" } },
      { backend, shell: noShell },
    );
    expect(invalid.ok).toBe(false);
    expect(editorStickyCreate).toHaveBeenCalledTimes(2);
    if (!invalid.ok) {
      expect(invalid.error).toContain(
        "invalid args `colorSlot` for command `editor_sticky_create`",
      );
    }
  });

  it("付箋の作り直しは次の版も安全な整数になる削除版だけを渡す", async () => {
    const editorStickyCreate = vi.fn().mockResolvedValue("{}");
    const { backend } = fakeBackend({
      editorStickyCreate: editorStickyCreate as never,
    });
    const create = (previousVersion: unknown) =>
      dispatchInvoke(
        "editor_sticky_create",
        {
          payload: {
            id: "a",
            projectId: "p",
            documentKey: "snippet:s",
            body: "メモ",
            paletteId: "default",
            colorSlot: 0,
            inlineOffset: 0,
            blockOffset: 0,
            zIndex: 0,
            previousVersion,
          },
        },
        { backend, shell: noShell },
      );
    const max = Number.MAX_SAFE_INTEGER;
    for (const previousVersion of [0, max - 1]) {
      expect((await create(previousVersion)).ok).toBe(true);
      expect(editorStickyCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({ previousVersion }),
      );
    }
    for (const invalid of [
      -1,
      0.5,
      max,
      max + 1,
      NaN,
      Infinity,
      "1",
      true,
      null,
      undefined,
    ]) {
      expect((await create(invalid)).ok, String(invalid)).toBe(false);
    }
    expect(editorStickyCreate).toHaveBeenCalledTimes(2);
  });

  it("editor sticky list reports backend absence instead of falling through", async () => {
    const { backend } = fakeBackend();
    const env = await dispatchInvoke(
      "editor_sticky_list",
      { projectId: "project-1", documentKey: "tree:database:scene-1" },
      { backend, shell: noShell },
    );
    expect(env).toMatchObject({
      ok: false,
      error: "IPC_BACKEND_UNAVAILABLE: native method editorStickyList",
    });
  });

  it("lint_ignore_create: typed payload を位置引数のJSONへ写像する", async () => {
    const lintIgnoreCreate = vi
      .fn()
      .mockResolvedValue(
        '{"id":"ignore-1","ruleId":"style/repetition","sceneId":"scene-1","textSnippet":"x","contextBefore":"","contextAfter":"","note":null,"createdAt":1,"sceneTitle":"Scene"}',
      );
    const { backend } = fakeBackend({
      lintIgnoreCreate: lintIgnoreCreate as never,
    });
    const payload = {
      id: "ignore-1",
      projectId: "project-1",
      sceneId: "scene-1",
      ruleId: "style/repetition",
      textSnippet: "x",
      contextBefore: "",
      contextAfter: "",
      note: null,
      createdAt: 1,
    };
    const env = await dispatchInvoke(
      "lint_ignore_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(lintIgnoreCreate).toHaveBeenCalledExactlyOnceWith(payload);
    expect(env).toEqual({
      ok: true,
      value: {
        id: "ignore-1",
        ruleId: "style/repetition",
        sceneId: "scene-1",
        textSnippet: "x",
        contextBefore: "",
        contextAfter: "",
        note: null,
        createdAt: 1,
        sceneTitle: "Scene",
      },
    });
  });

  it("lint_ignore_create: 必須フィールド不正時はbackendを呼ばない", async () => {
    const lintIgnoreCreate = vi.fn();
    const { backend } = fakeBackend({
      lintIgnoreCreate: lintIgnoreCreate as never,
    });
    const env = await dispatchInvoke(
      "lint_ignore_create",
      { payload: { id: "", projectId: "p1" } },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(lintIgnoreCreate).not.toHaveBeenCalled();
    if (!env.ok) {
      expect(env.error).toContain("invalid args `id`");
    }
  });

  it("lint_term_dictionary_insert: typed payload を検証してJSONへ写像する", async () => {
    const lintTermDictionaryInsert = vi.fn().mockResolvedValue(
      JSON.stringify({
        id: "term-1",
        preferred: "子ども",
        variants: ["子供"],
        severity: "warning",
        note: null,
        enabled: true,
        sortOrder: 0,
        createdAt: 1,
        updatedAt: 1,
      }),
    );
    const { backend } = fakeBackend({
      lintTermDictionaryInsert: lintTermDictionaryInsert as never,
    });
    const payload = {
      id: "term-1",
      projectId: "project-1",
      preferred: "子ども",
      variants: ["子供"],
      severity: "warning",
      note: null,
      enabled: true,
      sortOrder: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    const env = await dispatchInvoke(
      "lint_term_dictionary_insert",
      { payload },
      { backend, shell: noShell },
    );
    expect(lintTermDictionaryInsert).toHaveBeenCalledExactlyOnceWith(payload);
    expect(env).toEqual({
      ok: true,
      value: {
        id: "term-1",
        preferred: "子ども",
        variants: ["子供"],
        severity: "warning",
        note: null,
        enabled: true,
        sortOrder: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    });
  });

  it("lint_term_dictionary_insert: 不正payloadと旧nativeを明示的に拒否する", async () => {
    const lintTermDictionaryInsert = vi.fn();
    const { backend } = fakeBackend({
      lintTermDictionaryInsert: lintTermDictionaryInsert as never,
    });
    const invalid = await dispatchInvoke(
      "lint_term_dictionary_insert",
      {
        payload: {
          id: "term-1",
          projectId: "project-1",
          preferred: "子ども",
          variants: [],
          severity: "warning",
          note: null,
          enabled: true,
          sortOrder: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      },
      { backend, shell: noShell },
    );
    expect(invalid.ok).toBe(false);
    expect(lintTermDictionaryInsert).not.toHaveBeenCalled();

    const oldNative = await dispatchInvoke(
      "lint_term_dictionary_list",
      { projectId: "project-1" },
      { backend: fakeBackend().backend, shell: noShell },
    );
    expect(oldNative).toEqual({
      ok: false,
      error: "IPC_BACKEND_UNAVAILABLE: native method lintTermDictionaryList",
      errorInfo: {
        code: "IPC_BACKEND_UNAVAILABLE",
        message:
          "IPC_BACKEND_UNAVAILABLE: native method lintTermDictionaryList",
        retryable: false,
        outcome: "failed",
      },
    });
  });

  it("Chronicle typed commands は project/OCC payload を明示写像する", async () => {
    const eventGetVersion = vi.fn().mockResolvedValue("3");
    const eventSetParticipants = vi.fn().mockResolvedValue("4");
    const projectCalendarUpsert = vi.fn().mockResolvedValue(
      JSON.stringify({
        projectId: "project-1",
        daysPerYear: 360,
        version: 0,
      }),
    );
    const { backend } = fakeBackend({
      eventGetVersion: eventGetVersion as never,
      eventSetParticipants: eventSetParticipants as never,
      projectCalendarUpsert: projectCalendarUpsert as never,
    });
    const version = await dispatchInvoke(
      "event_get_version",
      { projectId: "project-1", eventId: "event-1" },
      { backend, shell: noShell },
    );
    expect(eventGetVersion).toHaveBeenCalledExactlyOnceWith(
      "project-1",
      "event-1",
    );
    expect(version).toEqual({ ok: true, value: 3 });

    const payload = {
      projectId: "project-1",
      requestId: "participants-request-1",
      sessionId: "chronicle-session-1",
      eventUid: "participants-event-1",
      eventId: "event-1",
      codexEntryIds: ["codex-1"],
      baseVersion: 3,
      updatedAt: "2026-07-30T00:00:00.000Z",
    };
    const participants = await dispatchInvoke(
      "event_set_participants",
      { payload },
      { backend, shell: noShell },
    );
    expect(eventSetParticipants).toHaveBeenCalledExactlyOnceWith(payload);
    expect(participants).toEqual({ ok: true, value: 4 });

    const calendarPayload = {
      projectId: "project-1",
      requestId: "calendar-request-1",
      sessionId: "chronicle-session-1",
      eventUid: "calendar-event-1",
      daysPerYear: 360,
      seasonBoundaries: "[]",
      startYear: 0,
      months: "[]",
      weekdayNames: "[]",
      weekdayStartIndex: 0,
      leapRule: '{"kind":"none"}',
      ageReckoning: "full",
      eras: "[]",
      reform: "null",
      timezone: "null",
      lunarTzMinutes: 540,
      baseVersion: null,
      updatedAt: "2026-07-30T00:00:00.000Z",
    };
    const calendar = await dispatchInvoke(
      "project_calendar_upsert",
      { payload: calendarPayload },
      { backend, shell: noShell },
    );
    expect(projectCalendarUpsert).toHaveBeenCalledExactlyOnceWith(
      calendarPayload,
    );
    expect(calendar).toEqual({
      ok: true,
      value: { projectId: "project-1", daysPerYear: 360, version: 0 },
    });
  });

  it("event_set_participants は不正payloadと旧nativeを拒否する", async () => {
    const eventSetParticipants = vi.fn();
    const { backend } = fakeBackend({
      eventSetParticipants: eventSetParticipants as never,
    });
    const invalid = await dispatchInvoke(
      "event_set_participants",
      {
        payload: {
          projectId: "project-1",
          requestId: "participants-request-1",
          sessionId: "chronicle-session-1",
          eventUid: "participants-event-1",
          eventId: "event-1",
          codexEntryIds: [""],
          baseVersion: 0,
          updatedAt: "2026-07-30T00:00:00.000Z",
        },
      },
      { backend, shell: noShell },
    );
    expect(invalid.ok).toBe(false);
    expect(eventSetParticipants).not.toHaveBeenCalled();

    const missingIdentity = await dispatchInvoke(
      "event_set_participants",
      {
        payload: {
          projectId: "project-1",
          eventId: "event-1",
          codexEntryIds: ["codex-1"],
          baseVersion: 0,
          updatedAt: "2026-07-30T00:00:00.000Z",
        },
      },
      { backend, shell: noShell },
    );
    expect(missingIdentity.ok).toBe(false);
    expect(eventSetParticipants).not.toHaveBeenCalled();

    const oldNative = await dispatchInvoke(
      "event_get_version",
      { projectId: "project-1", eventId: "event-1" },
      { backend: fakeBackend().backend, shell: noShell },
    );
    expect(oldNative).toMatchObject({
      ok: false,
      error: "IPC_BACKEND_UNAVAILABLE: native method eventGetVersion",
    });
  });

  it("AI tree plan writes は typed payload を検証してNativeへ渡す", async () => {
    const applyResult = {
      versions: [{ id: "scene-1", version: 2 }],
      changeEventUid: "event-1",
      maintenanceTransactionId: "tx-1",
      undoJournalId: "journal-1",
    };
    const undoResult = {
      versions: [{ id: "scene-1", version: 3 }],
      changeEventUid: "event-2",
      maintenanceTransactionId: "tx-2",
      undoJournalId: "journal-1",
    };
    const aiTreePlanApply = vi
      .fn()
      .mockResolvedValue(JSON.stringify(applyResult));
    const aiTreePlanUndo = vi
      .fn()
      .mockResolvedValue(JSON.stringify(undoResult));
    const { backend } = fakeBackend({
      aiTreePlanApply: aiTreePlanApply as never,
      aiTreePlanUndo: aiTreePlanUndo as never,
    });
    const applyPayload = {
      requestId: "tree-apply-request-1",
      projectId: "project-1",
      sessionId: "session-1",
      surface: "in-app-agent",
      kind: "scaffold",
      updatedAt: "2026-08-13T00:00:00.000Z",
      model: null,
      traceId: null,
      creates: [
        {
          id: "scene-1",
          parentId: null,
          nodeType: "scene",
          title: "Opening",
          sortOrder: "a0",
          synopsis: null,
        },
      ],
      updates: [],
      redo: false,
      originalTransactionId: null,
      undoJournalId: null,
    };
    const undoPayload = {
      requestId: "tree-undo-request-1",
      projectId: "project-1",
      sessionId: "session-1",
      updatedAt: "2026-08-13T00:01:00.000Z",
      originalTransactionId: "tx-1",
      undoJournalId: "journal-1",
      expectedVersions: [{ id: "scene-1", version: 2 }],
    };

    await expect(
      dispatchInvoke(
        "ai_tree_plan_apply",
        { payload: applyPayload },
        { backend, shell: noShell },
      ),
    ).resolves.toEqual({ ok: true, value: applyResult });
    await expect(
      dispatchInvoke(
        "ai_tree_plan_undo",
        { payload: undoPayload },
        { backend, shell: noShell },
      ),
    ).resolves.toEqual({ ok: true, value: undoResult });
    expect(aiTreePlanApply).toHaveBeenCalledExactlyOnceWith(applyPayload);
    expect(aiTreePlanUndo).toHaveBeenCalledExactlyOnceWith(undoPayload);

    const command = "ai_tree_dialog_apply";
    const dialog = bindCanonicalAuthorityContext(
      {
        ...applyPayload,
        creates: [{ ...applyPayload.creates[0], tempId: "tmp:s" }],
        ops: [
          {
            op: "create",
            tempId: "tmp:s",
            nodeType: "scene",
            title: "Opening",
            parentRef: null,
          },
        ],
      },
      "interactive-agent-command",
    );
    const dispatch = (payload: Record<string, unknown>) =>
      dispatchInvoke(command, { payload }, { backend, shell: noShell });
    expect(await dispatch(dialog)).toEqual({ ok: true, value: applyResult });
    expect(aiTreePlanApply).toHaveBeenLastCalledWith(dialog);
    for (const invalid of [
      applyPayload,
      { ...dialog, ops: [] },
      bindCanonicalAuthorityContext(dialog, "human-direct"),
      bindCanonicalAuthorityContext(
        { ...dialog, ...undoPayload, redo: true, origin: "redo" },
        "history-replay",
      ),
    ]) {
      expect((await dispatch(invalid)).ok).toBe(false);
    }
    expect(aiTreePlanApply).toHaveBeenCalledTimes(2);
    expect(
      await dispatchInvoke(
        command,
        { payload: dialog },
        { backend: null, shell: noShell },
      ),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining(IPC_BACKEND_UNAVAILABLE_MARKER),
    });
  });

  it("renderer aggregate writes は typed payload を native へ明示写像する", async () => {
    const authorshipReplaceLane = vi.fn().mockResolvedValue(undefined);
    const entityTagsSet = vi.fn().mockResolvedValue(7);
    const codexRenameUndoResult = {
      versions: [
        {
          kind: "node-title",
          refId: "scene-1",
          detailDefinitionId: null,
          baseVersion: 0,
          version: 1,
        },
      ],
    };
    const codexRenameUndo = vi
      .fn()
      .mockResolvedValue(JSON.stringify(codexRenameUndoResult));
    const scanStagingProjectCreate = vi.fn().mockResolvedValue(undefined);
    const scanStagingProjectPublish = vi.fn().mockResolvedValue(
      JSON.stringify({
        projectId: "project-1",
        semanticEpochId: null,
        __writeReceipt: {
          changeEventUid: "scan-publish-event-1",
          maintenanceTransactionId: "scan-publish-transaction-1",
        },
      }),
    );
    const projectDelete = vi.fn().mockResolvedValue(undefined);
    const mapWriteReceipt = {
      changeEventUid: "map-event-1",
      maintenanceTransactionId: "map-transaction-1",
      undoJournalId: "map-request-1",
    };
    const mapWriteBundle = vi
      .fn()
      .mockResolvedValue(JSON.stringify(mapWriteReceipt));
    const { backend } = fakeBackend({
      authorshipReplaceLane: authorshipReplaceLane as never,
      entityTagsSet: entityTagsSet as never,
      codexRenameUndo: codexRenameUndo as never,
      scanStagingProjectCreate: scanStagingProjectCreate as never,
      scanStagingProjectPublish: scanStagingProjectPublish as never,
      projectDelete: projectDelete as never,
      mapWriteBundle: mapWriteBundle as never,
    });
    const calls = [
      [
        "authorship_replace_lane",
        {
          payload: {
            lane: { kind: "node", nodeId: "scene-1" },
            spans: [
              {
                id: "span-1",
                fromPos: 1,
                toPos: 3,
                source: "ai",
                model: null,
                timestamp: "now",
                chatMsgId: null,
                traceId: null,
              },
            ],
          },
        },
        authorshipReplaceLane,
      ],
      [
        "entity_tags_set",
        {
          payload: {
            projectId: "project-1",
            entityKind: "codex",
            entityId: "codex-1",
            tagIds: ["tag-1"],
            updatedAt: "now",
            requestId: "tag-request-1",
            sessionId: "tag-session-1",
            eventUid: "tag-event-1",
            origin: "human",
            authorityRoute: "human-direct",
            caller: "manual-wrapper",
            controls: [
              "runtime-policy",
              "actor-context",
              "typed-writer",
              "occ",
              "change-event",
              "change-feed",
            ],
            provenance: null,
            writesAuthorityProtectedField: false,
            originalTransactionId: null,
            undoJournalId: null,
          },
        },
        entityTagsSet,
      ],
      [
        "codex_rename_undo",
        {
          payload: {
            requestId: "rename-undo-request-1",
            eventUid: "rename-undo-event-1",
            originalTransactionId: "rename-transaction-1",
            undoJournalId: "rename-journal-1",
            projectId: "project-1",
            updatedAt: "now",
            sessionId: "rename-session-1",
            updates: [
              {
                kind: "node-title",
                refId: "scene-1",
                detailDefinitionId: null,
                baseVersion: 0,
                value: "Old title",
                charCount: null,
                placedBeatPreview: null,
              },
            ],
          },
        },
        codexRenameUndo,
      ],
      [
        "scan_staging_project_create",
        {
          payload: {
            id: "project-1",
            title: "Import",
            language: "ja",
            createdAt: "now",
          },
        },
        scanStagingProjectCreate,
      ],
      [
        "scan_staging_project_publish",
        { payload: scanPublishIdentity() },
        scanStagingProjectPublish,
      ],
      [
        "project_delete",
        {
          payload: {
            ...mutationIdentity("project-delete-request-1", "project-1"),
          },
        },
        projectDelete,
      ],
      [
        "map_write_bundle",
        {
          payload: {
            kind: "erase-ai-branch",
            projectId: "project-1",
            requestId: "map-request-1",
            sessionId: "map-session-1",
            eventUid: "map-event-1",
            branchId: "branch-1",
            spanIds: [],
            stickyPositionIds: [],
            stickyIds: [],
          },
        },
        mapWriteBundle,
      ],
    ] as const;

    for (const [command, args, method] of calls) {
      await expect(
        dispatchInvoke(command, args, { backend, shell: noShell }),
      ).resolves.toEqual({
        ok: true,
        value:
          command === "codex_rename_undo"
            ? codexRenameUndoResult
            : command === "map_write_bundle"
              ? mapWriteReceipt
              : command === "scan_staging_project_publish"
                ? {
                    projectId: "project-1",
                    semanticEpochId: null,
                    __writeReceipt: {
                      changeEventUid: "scan-publish-event-1",
                      maintenanceTransactionId: "scan-publish-transaction-1",
                    },
                  }
                : command === "entity_tags_set"
                  ? 7
                  : null,
      });
      expect(method).toHaveBeenCalledExactlyOnceWith(args.payload);
      if (command === "entity_tags_set") {
        entityTagsSet.mockResolvedValueOnce(null);
        await expect(
          dispatchInvoke(command, args, { backend, shell: noShell }),
        ).resolves.toEqual({ ok: true, value: null });
        for (const invalid of [0, -1, 1.5, 2 ** 53, "7", undefined]) {
          entityTagsSet.mockResolvedValueOnce(invalid);
          await expect(
            dispatchInvoke(command, args, { backend, shell: noShell }),
          ).resolves.toMatchObject({ ok: false });
        }
      }
    }
  });

  it("Map の削除範囲と控えを Native の前で検査する", async () => {
    const mapWriteBundle = vi.fn().mockResolvedValue("{}");
    const { backend } = fakeBackend({
      mapWriteBundle: mapWriteBundle as never,
    });
    const dispatch = (fields: object) =>
      dispatchInvoke(
        "map_write_bundle",
        {
          payload: {
            requestId: "request",
            sessionId: "session",
            eventUid: "event",
            projectId: "p",
            boardId: "b",
            kind: "delete-capture",
            ...fields,
          },
        },
        { backend, shell: {} },
      );
    const selection = {
      targetType: "selection",
      stickyIds: ["s"],
      positionIds: [],
    };
    const restore = {
      kind: "restore-capture",
      origin: "undo",
      captured: "opaque",
      originalTransactionId: "tx",
      undoJournalId: "journal",
    };
    for (const fields of [
      { ...selection, stickyIds: [] },
      { ...selection, targetType: "board" },
      { ...selection, positionIds: [42] },
      { ...restore, captured: {} },
      { ...restore, origin: "redo" },
      { ...selection, unexpected: true },
    ])
      expect(await dispatch(fields)).toMatchObject({ ok: false });
    expect(mapWriteBundle).not.toHaveBeenCalled();
    for (const fields of [
      selection,
      restore,
      { ...restore, kind: "delete-capture", origin: "redo" },
    ]) {
      expect(await dispatch(fields)).toEqual({ ok: true, value: {} });
    }
    expect(mapWriteBundle).toHaveBeenCalledTimes(3);
  });

  it.each(["undo", "redo"])(
    "Map branch erase %s validates expectations before Native",
    async (origin) => {
      const mapWriteBundle = vi.fn().mockResolvedValue("{}");
      const { backend } = fakeBackend({
        mapWriteBundle: mapWriteBundle as never,
      });
      const base = {
        kind: "erase-ai-branch",
        origin,
        requestId: "request",
        sessionId: "session",
        eventUid: "event",
        projectId: "project",
        branchId: "branch",
        originalTransactionId: "transaction",
        undoJournalId: "journal",
        spanIds: [],
        stickyPositionIds: [],
        stickyIds: [],
      };
      const dispatch = (expected: object) =>
        dispatchInvoke(
          "map_write_bundle",
          { payload: { ...base, ...expected } },
          { backend, shell: {} },
        );
      await expect(dispatch({ stickies: [] })).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("version conflict"),
      });
      await expect(
        dispatch({
          stickies: [{ id: "sticky", title: null, body: 42 }],
          edges: [],
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("body"),
      });
      await expect(
        dispatch({
          stickies: [],
          edges: [
            {
              id: "edge",
              fromPositionId: "from",
              toPositionId: "to",
              forwardLabel: null,
            },
          ],
        }),
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining("backwardLabel"),
      });
      expect(mapWriteBundle).not.toHaveBeenCalled();
      await expect(dispatch({ stickies: [], edges: [] })).resolves.toEqual({
        ok: true,
        value: {},
      });
      expect(mapWriteBundle).toHaveBeenCalledExactlyOnceWith({
        ...base,
        stickies: [],
        edges: [],
      });
    },
  );

  it("scan_staging_project_publish は exact import-apply authority を要求する", async () => {
    const scanStagingProjectPublish = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ projectId: "project-1" }));
    const { backend } = fakeBackend({
      scanStagingProjectPublish: scanStagingProjectPublish as never,
    });

    await expect(
      dispatchInvoke(
        "scan_staging_project_publish",
        { payload: scanPublishIdentity() },
        { backend, shell: noShell },
      ),
    ).resolves.toEqual({ ok: true, value: { projectId: "project-1" } });
    expect(scanStagingProjectPublish).toHaveBeenCalledExactlyOnceWith(
      scanPublishIdentity(),
    );

    const rejected = await dispatchInvoke(
      "scan_staging_project_publish",
      {
        payload: {
          ...scanPublishIdentity("scan-publish-request-2"),
          origin: "human",
          authorityRoute: "human-direct",
          caller: "manual-wrapper",
        },
      },
      { backend, shell: noShell },
    );
    expect(rejected.ok).toBe(false);
    expect(scanStagingProjectPublish).toHaveBeenCalledOnce();
  });

  it("project_create は canonical identity と全Project入力を明示写像する", async () => {
    const projectResult = {
      id: "project-1",
      title: "Novel",
      language: "en",
      __writeReceipt: {
        changeEventUid: "project-event-1",
        maintenanceTransactionId: "project-transaction-1",
        undoJournalId: null,
      },
    };
    const projectCreate = vi
      .fn()
      .mockResolvedValue(JSON.stringify(projectResult));
    const { backend } = fakeBackend({ projectCreate: projectCreate as never });
    const payload = {
      projectId: "project-1",
      requestId: "project-request-1",
      sessionId: "project-session-1",
      eventUid: "project-event-1",
      origin: "human",
      authorityRoute: "human-direct",
      caller: "manual-wrapper",
      controls: [
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      title: "Novel",
      genre: null,
      pov: null,
      tense: null,
      language: "en",
      styleGuide: null,
      aiInstructions: null,
      outline: null,
      targetReaders: null,
      createdAt: "2026-08-13T00:00:00.000Z",
      updatedAt: "2026-08-13T00:00:00.000Z",
    };

    await expect(
      dispatchInvoke(
        "project_create",
        { payload },
        { backend, shell: noShell },
      ),
    ).resolves.toEqual({ ok: true, value: projectResult });
    expect(projectCreate).toHaveBeenCalledExactlyOnceWith(payload);

    const invalid = await dispatchInvoke(
      "project_create",
      { payload: { ...payload, undoJournalId: undefined } },
      { backend, shell: noShell },
    );
    expect(invalid.ok).toBe(false);
    expect(projectCreate).toHaveBeenCalledTimes(1);

    const unavailable = await dispatchInvoke(
      "project_create",
      { payload },
      { backend: fakeBackend().backend, shell: noShell },
    );
    expect(unavailable).toMatchObject({
      ok: false,
      error: expect.stringContaining("IPC_BACKEND_UNAVAILABLE"),
    });
  });

  it("project_create は sceneScopeDefault を無いか main-line だけ通す（SDEF/1 R12、DR-SDEF-28）", async () => {
    const projectCreate = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ id: "project-1" }));
    const { backend } = fakeBackend({ projectCreate: projectCreate as never });
    const payload = {
      projectId: "project-1",
      requestId: "project-request-1",
      sessionId: "project-session-1",
      eventUid: "project-event-1",
      origin: "human",
      authorityRoute: "human-direct",
      caller: "manual-wrapper",
      controls: [
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      title: "Novel",
      genre: null,
      pov: null,
      tense: null,
      language: "ja",
      styleGuide: null,
      aiInstructions: null,
      outline: null,
      targetReaders: null,
      createdAt: "2026-11-04T00:00:00.000Z",
      updatedAt: "2026-11-04T00:00:00.000Z",
    };
    const withDefault = { ...payload, sceneScopeDefault: "main-line" };
    await expect(
      dispatchInvoke(
        "project_create",
        { payload: withDefault },
        { backend, shell: noShell },
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(projectCreate).toHaveBeenLastCalledWith(withDefault);

    for (const value of [null, "", "any", "Main-Line", 1, { kind: "main" }]) {
      const env = await dispatchInvoke(
        "project_create",
        { payload: { ...payload, sceneScopeDefault: value } },
        { backend, shell: noShell },
      );
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringContaining("sceneScopeDefault"),
      });
    }
    expect(projectCreate).toHaveBeenCalledTimes(1);
  });

  it("map promotion bundles は relation/position の原子payloadを検証する", async () => {
    const mapWriteReceipt = {
      changeEventUid: "event-1",
      maintenanceTransactionId: "map-transaction-1",
      undoJournalId: "request-1",
    };
    const mapWriteBundle = vi
      .fn()
      .mockResolvedValue(JSON.stringify(mapWriteReceipt));
    const { backend } = fakeBackend({
      mapWriteBundle: mapWriteBundle as never,
    });
    const relationPayload = {
      kind: "promote-user-edge-to-codex-relation",
      projectId: "project-1",
      requestId: "request-1",
      sessionId: "session-1",
      eventUid: "event-1",
      boardId: "board-1",
      edgeId: "edge-1",
      relationId: "relation-1",
      fromCodexId: "codex-1",
      toCodexId: "codex-2",
      relationType: "mentor",
      label: "Mentor",
      reuseExistingRelation: false,
      createdAt: "now",
      updatedAt: "now",
    };
    await expect(
      dispatchInvoke(
        "map_write_bundle",
        { payload: relationPayload },
        { backend, shell: noShell },
      ),
    ).resolves.toEqual({ ok: true, value: mapWriteReceipt });
    expect(mapWriteBundle).toHaveBeenCalledExactlyOnceWith(relationPayload);

    const invalid = await dispatchInvoke(
      "map_write_bundle",
      {
        payload: { ...relationPayload, reuseExistingRelation: "false" },
      },
      { backend, shell: noShell },
    );
    expect(invalid.ok).toBe(false);
    expect(mapWriteBundle).toHaveBeenCalledTimes(1);

    const missingReplayLineage = await dispatchInvoke(
      "map_write_bundle",
      {
        payload: {
          ...relationPayload,
          requestId: "request-undo",
          eventUid: "event-undo",
          origin: "undo",
        },
      },
      { backend, shell: noShell },
    );
    expect(missingReplayLineage.ok).toBe(false);
    expect(mapWriteBundle).toHaveBeenCalledTimes(1);
  });

  it("renderer aggregate writes は不正payloadと旧nativeを拒否する", async () => {
    const authorshipReplaceLane = vi.fn();
    const invalid = await dispatchInvoke(
      "authorship_replace_lane",
      {
        payload: {
          lane: { kind: "node", nodeId: "scene-1" },
          spans: [
            {
              id: "span-1",
              fromPos: 3,
              toPos: 1,
              source: "invalid",
              model: null,
              timestamp: null,
              chatMsgId: null,
              traceId: null,
            },
          ],
        },
      },
      {
        backend: fakeBackend({
          authorshipReplaceLane: authorshipReplaceLane as never,
        }).backend,
        shell: noShell,
      },
    );
    expect(invalid.ok).toBe(false);
    expect(authorshipReplaceLane).not.toHaveBeenCalled();

    for (const command of [
      "authorship_replace_lane",
      "codex_rename_undo",
      "entity_tags_set",
      "project_delete",
      "scan_staging_project_create",
      "scan_staging_project_publish",
      "map_write_bundle",
    ]) {
      const oldNative = await dispatchInvoke(
        command,
        command === "authorship_replace_lane"
          ? {
              payload: { lane: { kind: "node", nodeId: "scene-1" }, spans: [] },
            }
          : command === "codex_rename_undo"
            ? {
                payload: {
                  projectId: "project-1",
                  updatedAt: "now",
                  updates: [],
                },
              }
            : command === "entity_tags_set"
              ? {
                  payload: {
                    entityKind: "snippet",
                    entityId: "snippet-1",
                    tagIds: [],
                    updatedAt: null,
                  },
                }
              : command === "scan_staging_project_create"
                ? {
                    payload: {
                      id: "project-1",
                      title: "Import",
                      language: "en",
                      createdAt: "now",
                    },
                  }
                : command === "scan_staging_project_publish"
                  ? { payload: scanPublishIdentity("scan-publish-unavailable") }
                  : command === "project_delete"
                    ? {
                        payload: mutationIdentity(
                          "project-delete-request-2",
                          "project-1",
                        ),
                      }
                    : {
                        payload: {
                          kind: "erase-ai-branch",
                          projectId: "project-1",
                          branchId: "branch-1",
                          spanIds: [],
                          stickyPositionIds: [],
                          stickyIds: [],
                        },
                      },
        { backend: fakeBackend().backend, shell: noShell },
      );
      expect(oldNative).toMatchObject({
        ok: false,
        error: expect.stringContaining("IPC_BACKEND_UNAVAILABLE"),
      });
    }
  });

  it("project_delete rejects an empty projectId before native dispatch", async () => {
    const projectDelete = vi.fn().mockResolvedValue(undefined);
    const { backend } = fakeBackend({
      projectDelete: projectDelete as never,
    });

    const env = await dispatchInvoke(
      "project_delete",
      { payload: { projectId: "" } },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    expect(projectDelete).not.toHaveBeenCalled();
  });

  it("project snapshot typed commands は集約payloadを明示写像する", async () => {
    const projectSnapshotCreate = vi.fn().mockResolvedValue(undefined);
    const projectSnapshotRestoreContext = vi.fn().mockResolvedValue(
      JSON.stringify({
        structural: true,
        liveTables: ["tree_nodes"],
        treeRows: [],
        codexRows: [],
        snippetRows: [],
        auxRows: [],
        contentRows: [],
        liveCodexIds: [],
        liveCodexPhaseIds: [],
        liveTreeNodeIds: [],
        liveSnippetIds: [],
        liveEventIds: [],
        liveCodexTagIds: [],
      }),
    );
    const projectSnapshotApplyRestore = vi.fn().mockResolvedValue(
      JSON.stringify({
        canonicalSequence: 12,
        changeEventUid: "change-1",
        maintenanceTransactionId: "maintenance-1",
      }),
    );
    const { backend } = fakeBackend({
      projectSnapshotCreate: projectSnapshotCreate as never,
      projectSnapshotRestoreContext: projectSnapshotRestoreContext as never,
      projectSnapshotApplyRestore: projectSnapshotApplyRestore as never,
    });
    const createPayload = {
      projectId: "project-1",
      snapshotId: "snapshot-1",
      name: "Before edit",
      description: null,
      createdAt: "2026-07-30T00:00:00.000Z",
      treeRows: [
        {
          snapshot_id: "snapshot-1",
          node_id: "scene-1",
          char_count: 1,
        },
      ],
      codexRows: [],
      snippetRows: [],
      versionIds: ["version-1"],
    };
    const created = await dispatchInvoke(
      "project_snapshot_create",
      { payload: createPayload },
      { backend, shell: noShell },
    );
    expect(projectSnapshotCreate).toHaveBeenCalledExactlyOnceWith(
      createPayload,
    );
    expect(created).toEqual({ ok: true, value: null });

    const context = await dispatchInvoke(
      "project_snapshot_restore_context",
      {
        projectId: "project-1",
        snapshotId: "snapshot-1",
        scopes: ["body", "map"],
      },
      { backend, shell: noShell },
    );
    expect(projectSnapshotRestoreContext).toHaveBeenCalledExactlyOnceWith(
      "project-1",
      "snapshot-1",
      ["body", "map"],
    );
    expect(context).toMatchObject({
      ok: true,
      value: { structural: true, liveTables: ["tree_nodes"] },
    });

    const applyPayload = {
      requestId: "snapshot-restore-request-1",
      sessionId: "session-1",
      projectId: "project-1",
      snapshotId: "snapshot-1",
      scopes: ["body"],
      inserts: [
        {
          table: "tree_nodes",
          row: { id: "scene-1", project_id: "project-1" },
          mode: "insert",
        },
      ],
    };
    const privatePlan = await dispatchInvoke(
      "project_snapshot_apply_restore",
      {
        payload: {
          ...applyPayload,
          inserts: [
            { table: "plot_thread_plans", row: { id: "p" }, mode: "replace" },
          ],
        },
      },
      { backend, shell: noShell },
    );
    expect(privatePlan.ok).toBe(false);
    expect(projectSnapshotApplyRestore).not.toHaveBeenCalled();
    const applied = await dispatchInvoke(
      "project_snapshot_apply_restore",
      { payload: applyPayload },
      { backend, shell: noShell },
    );
    expect(projectSnapshotApplyRestore).toHaveBeenCalledExactlyOnceWith(
      applyPayload,
    );
    expect(applied).toEqual({
      ok: true,
      value: {
        canonicalSequence: 12,
        changeEventUid: "change-1",
        maintenanceTransactionId: "maintenance-1",
      },
    });
  });

  it("project snapshot commands は不正scope/tableと旧nativeを拒否する", async () => {
    const projectSnapshotApplyRestore = vi.fn();
    const { backend } = fakeBackend({
      projectSnapshotApplyRestore: projectSnapshotApplyRestore as never,
    });
    const invalidScope = await dispatchInvoke(
      "project_snapshot_restore_context",
      {
        projectId: "project-1",
        snapshotId: "snapshot-1",
        scopes: ["everything"],
      },
      { backend, shell: noShell },
    );
    expect(invalidScope.ok).toBe(false);

    const invalidTable = await dispatchInvoke(
      "project_snapshot_apply_restore",
      {
        payload: {
          requestId: "snapshot-restore-request-1",
          sessionId: "session-1",
          projectId: "project-1",
          snapshotId: "snapshot-1",
          scopes: ["body"],
          inserts: [
            {
              table: "projects",
              row: { id: "project-2" },
              mode: "insert",
            },
          ],
        },
      },
      { backend, shell: noShell },
    );
    expect(invalidTable.ok).toBe(false);
    expect(projectSnapshotApplyRestore).not.toHaveBeenCalled();

    const missingAuthority = await dispatchInvoke(
      "project_snapshot_apply_restore",
      {
        payload: {
          projectId: "project-1",
          snapshotId: "snapshot-1",
          scopes: ["body"],
          inserts: [],
        },
      },
      { backend, shell: noShell },
    );
    expect(missingAuthority.ok).toBe(false);
    expect(projectSnapshotApplyRestore).not.toHaveBeenCalled();

    const oldNative = await dispatchInvoke(
      "project_snapshot_restore_context",
      {
        projectId: "project-1",
        snapshotId: "snapshot-1",
        scopes: ["body"],
      },
      { backend: fakeBackend().backend, shell: noShell },
    );
    expect(oldNative).toMatchObject({
      ok: false,
      error:
        "IPC_BACKEND_UNAVAILABLE: native method projectSnapshotRestoreContext",
    });
  });

  it("revision_scene_restore は scene authority payload を検証してNative結果をparseする", async () => {
    const revisionSceneRestore = vi.fn().mockResolvedValue(
      JSON.stringify({
        sceneId: "scene-1",
        revisionId: "revision-1",
        safetyRevisionId: "safety-1",
        version: 5,
        updatedAt: "2026-08-13T00:00:00.000Z",
        changeEventUid: "change-1",
        canonicalSequence: 9,
        maintenanceTransactionId: "maintenance-1",
        replayed: false,
      }),
    );
    const { backend } = fakeBackend({
      revisionSceneRestore: revisionSceneRestore as never,
    });
    const payload = {
      requestId: "restore-request-1",
      sessionId: "session-1",
      projectId: "project-1",
      entityType: "scene",
      entityId: "scene-1",
      revisionId: "revision-1",
      content: '{"type":"doc"}',
      currentContent: '{"type":"doc","content":[]}',
      expectedVersion: 4,
      charCount: 0,
      placedBeatPreview: null,
    };

    const result = await dispatchInvoke(
      "revision_scene_restore",
      { payload },
      { backend, shell: noShell },
    );

    expect(revisionSceneRestore).toHaveBeenCalledExactlyOnceWith(payload);
    expect(result).toMatchObject({
      ok: true,
      value: {
        sceneId: "scene-1",
        safetyRevisionId: "safety-1",
        canonicalSequence: 9,
      },
    });
  });

  it("revision_scene_restore は非scene・負のversion・未知field・旧nativeをfail-closedにする", async () => {
    const revisionSceneRestore = vi.fn();
    const { backend } = fakeBackend({
      revisionSceneRestore: revisionSceneRestore as never,
    });
    const payload = {
      requestId: "restore-request-1",
      sessionId: "session-1",
      projectId: "project-1",
      entityType: "scene",
      entityId: "scene-1",
      revisionId: "revision-1",
      content: '{"type":"doc"}',
      currentContent: '{"type":"doc","content":[]}',
      expectedVersion: 4,
      charCount: 0,
      placedBeatPreview: null,
    };
    for (const invalid of [
      { ...payload, entityType: "snippet" },
      { ...payload, expectedVersion: -1 },
      { ...payload, rendererSql: "UPDATE tree_nodes" },
    ]) {
      const result = await dispatchInvoke(
        "revision_scene_restore",
        { payload: invalid },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(revisionSceneRestore).not.toHaveBeenCalled();

    const unavailableBackend = fakeBackend().backend;
    const unavailable = await dispatchInvoke(
      "revision_scene_restore",
      { payload },
      {
        backend: {
          ...unavailableBackend,
          revisionSceneRestore: undefined,
        } as NapiBackendLike,
        shell: noShell,
      },
    );
    expect(unavailable).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "IPC_BACKEND_UNAVAILABLE: native method revisionSceneRestore",
      ),
    });
  });

  it("save_scene_body_bundle: typed snapshot を1 payloadで渡して結果をparseする", async () => {
    const { backend, calls } = fakeBackend();
    const setup = { id: "setup-1", foreshadowId: "fs-1", fromPos: 1, toPos: 2 };
    const payoff = {
      foreshadowId: "fs-2",
      fromPos: 1,
      toPos: 2,
      baseVersion: null,
    };
    const payload = {
      sceneId: "s1",
      projectId: "p1",
      requestId: "scene-request-1",
      sessionId: "scene-session-1",
      eventUid: "scene-event-1",
      origin: "human",
      timelapseSteps: [
        {
          stepType: "replace",
          from: 1,
          to: 1,
          slice: { content: [] },
        },
      ],
      includeSidecars: true,
      updatedAt: "2026-07-28T00:00:00.000Z",
      baseVersion: 4,
      contentJson: '{"type":"doc"}',
      charCount: 3,
      placedBeatPreview: null,
      unplacedBeatsDoc: "[]",
      unplacedBeatPreview: null,
      authorshipSpans: [],
      foreshadowSetups: [setup],
      foreshadowPayoffs: [payoff],
      foreshadowBaseVersions: {},
      annotationAnchors: [],
      beatMentions: [],
      beatPovOverrides: [],
      docContentSize: 2,
    };
    const env = await dispatchInvoke(
      "save_scene_body_bundle",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "saveSceneBodyBundle", args: [payload] }]);
    expect(env).toEqual({
      ok: true,
      value: {
        placedBeatPreview: null,
        unplacedBeatPreview: null,
        contentVersion: 2,
        contentUpdatedAt: "2026-07-28T00:00:00.000Z",
        dbTransactionCount: 1,
        foreshadowRows: [],
      },
    });

    for (const baseVersion of ["2", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      for (const invalidAnchors of [
        { foreshadowSetups: [{ ...setup, baseVersion }] },
        { foreshadowPayoffs: [{ ...payoff, baseVersion }] },
      ]) {
        const rejected = await dispatchInvoke(
          "save_scene_body_bundle",
          { payload: { ...payload, ...invalidAnchors } },
          { backend, shell: noShell },
        );
        expect(rejected).toMatchObject({
          ok: false,
          error: expect.stringContaining("baseVersion"),
        });
      }
    }
    expect(calls).toHaveLength(1);
  });

  describe("agent_revert_prose_stage", () => {
    const command = "agent_revert_prose_stage";
    const body = {
      sceneId: "s1",
      projectId: "p1",
      requestId: "revert-request-1",
      sessionId: "scene-session-1",
      eventUid: "revert-event-1",
      origin: "human",
      includeSidecars: true,
      updatedAt: "2026-07-28T00:00:00.000Z",
      baseVersion: 1,
      contentJson: '{"type":"doc"}',
      charCount: 0,
      docContentSize: 0,
      unplacedBeatsDoc: "[]",
      placedBeatPreview: null,
      unplacedBeatPreview: null,
      authorshipSpans: [],
      foreshadowSetups: [],
      foreshadowPayoffs: [],
      foreshadowBaseVersions: {},
      annotationAnchors: [],
      beatMentions: [],
      beatPovOverrides: [],
      timelapseDocStepCoverage: {
        eventUid: "undo-doc-step-1",
        sessionId: "scene-session-1",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
    };
    const payload = { stagingId: "stage-1", body };

    it("passes the validated bundle and parses the Native result", async () => {
      const result = { contentVersion: 2, dbTransactionCount: 1 };
      const agentRevertProseStage = vi.fn(async () => JSON.stringify(result));
      const backend = { ...fakeBackend().backend, agentRevertProseStage };
      await expect(
        dispatchInvoke(command, { payload }, { backend, shell: noShell }),
      ).resolves.toEqual({ ok: true, value: result });
      expect(agentRevertProseStage).toHaveBeenCalledExactlyOnceWith(payload);
    });

    it.each([
      ["stagingId", { payload: { ...payload, stagingId: "" } }],
      ["stagingId", { payload: { ...payload, stagingId: " \t" } }],
      [
        "origin",
        { payload: { ...payload, body: { ...body, origin: "ai-apply" } } },
      ],
      [
        "baseVersion",
        { payload: { ...payload, body: { ...body, baseVersion: undefined } } },
      ],
      ["authoritySessionId", { payload, authoritySessionId: "renderer" }],
      [
        "authoritySessionId",
        { payload: { ...payload, authoritySessionId: "renderer" } },
      ],
      [
        "authoritySessionId",
        {
          payload: {
            ...payload,
            body: { ...body, authoritySessionId: "renderer" },
          },
        },
      ],
    ])("rejects invalid %s before Native", async (key, args) => {
      const agentRevertProseStage = vi.fn();
      const backend = { ...fakeBackend().backend, agentRevertProseStage };
      await expect(
        dispatchInvoke(command, args, { backend, shell: noShell }),
      ).resolves.toMatchObject({
        ok: false,
        error: expect.stringContaining(key),
      });
      expect(agentRevertProseStage).not.toHaveBeenCalled();
    });

    it.each([
      { backend: null, detail: command },
      {
        backend: fakeBackend().backend,
        detail: "native method agentRevertProseStage",
      },
    ])(
      "reports backend unavailable for $detail",
      async ({ backend, detail }) => {
        await expect(
          dispatchInvoke(command, { payload }, { backend, shell: noShell }),
        ).resolves.toMatchObject({
          ok: false,
          error: `${IPC_BACKEND_UNAVAILABLE_MARKER} ${detail}`,
        });
      },
    );
  });

  describe("removedForeshadowMarks", () => {
    const body = {
      sceneId: "s1",
      projectId: "p1",
      requestId: "removed-request-1",
      sessionId: "scene-session-1",
      eventUid: "removed-event-1",
      origin: "human",
      includeSidecars: true,
      updatedAt: "2026-07-28T00:00:00.000Z",
      baseVersion: 0,
      contentJson: '{"type":"doc"}',
      charCount: 0,
      docContentSize: 0,
      unplacedBeatsDoc: "[]",
      placedBeatPreview: null,
      unplacedBeatPreview: null,
      authorshipSpans: [],
      foreshadowSetups: [],
      foreshadowPayoffs: [],
      foreshadowBaseVersions: {},
      annotationAnchors: [],
      beatMentions: [],
      beatPovOverrides: [],
    };
    const none = { setupIds: [], foreshadowIds: [] };
    const ids = (count: number) =>
      Array.from({ length: count }, (_, i) => `${i}`);
    const save = async (patch: Record<string, unknown>) => {
      const { backend, calls } = fakeBackend();
      const payload = { ...body, ...patch };
      const env = await dispatchInvoke(
        "save_scene_body_bundle",
        { payload },
        { backend, shell: noShell },
      );
      return { env, calls, payload };
    };

    it.each([
      ["欄が無い", {}],
      ["空の一覧", { removedForeshadowMarks: none }],
      [
        "上限ちょうど",
        {
          removedForeshadowMarks: {
            setupIds: ids(10_000),
            foreshadowIds: ["x".repeat(512)],
          },
        },
      ],
    ])("作者の保存は、そのまま native へ渡す：%s", async (_name, patch) => {
      const { env, calls, payload } = await save(patch);
      expect(env.ok).toBe(true);
      expect(calls).toEqual([
        { method: "saveSceneBodyBundle", args: [payload] },
      ]);
    });

    it.each([
      ["null", { removedForeshadowMarks: null }],
      ["配列", { removedForeshadowMarks: [] }],
      ["片方が無い", { removedForeshadowMarks: { setupIds: [] } }],
      ["知らない欄", { removedForeshadowMarks: { ...none, sceneId: "s2" } }],
      ["文字列でない", { removedForeshadowMarks: { ...none, setupIds: [1] } }],
      ["空の文字列", { removedForeshadowMarks: { ...none, setupIds: [""] } }],
      ["重複", { removedForeshadowMarks: { ...none, setupIds: ["a", "a"] } }],
      [
        "件数の上限を超える",
        { removedForeshadowMarks: { ...none, foreshadowIds: ids(10_001) } },
      ],
      [
        "長さの上限を超える",
        { removedForeshadowMarks: { ...none, setupIds: ["x".repeat(513)] } },
      ],
      ["AI の反映", { origin: "ai-apply", removedForeshadowMarks: none }],
      [
        "外部の file の場面",
        { includeSidecars: false, removedForeshadowMarks: none },
      ],
    ])("native の前に断る：%s", async (_name, patch) => {
      const { env, calls } = await save(patch);
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringMatching(
          /removedForeshadowMarks|foreshadowIds|sceneId/,
        ),
      });
      expect(calls).toEqual([]);
    });

    it.each([
      ["agent_apply_prose_stage", "agentApplyProseStage"],
      ["agent_revert_prose_stage", "agentRevertProseStage"],
    ])("%s は、作者の反映と取り消しでも受けない", async (command, method) => {
      const native = vi.fn();
      const env = await dispatchInvoke(
        command,
        {
          payload: {
            stagingId: "stage-1",
            body: { ...body, removedForeshadowMarks: none },
          },
        },
        {
          backend: { ...fakeBackend().backend, [method]: native },
          shell: noShell,
        },
      );
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringContaining("removedForeshadowMarks"),
      });
      expect(native).not.toHaveBeenCalled();
    });
  });

  describe("agent_apply_prose_stage", () => {
    const command = "agent_apply_prose_stage";
    const body = {
      sceneId: "s1",
      projectId: "p1",
      requestId: "apply-request-1",
      sessionId: "scene-session-1",
      eventUid: "apply-event-1",
      origin: "ai-apply",
      includeSidecars: true,
      updatedAt: "2026-07-28T00:00:00.000Z",
      baseVersion: 0,
      contentJson: '{"type":"doc"}',
      charCount: 0,
      docContentSize: 0,
      unplacedBeatsDoc: "[]",
      placedBeatPreview: null,
      unplacedBeatPreview: null,
      authorshipSpans: [],
      foreshadowSetups: [],
      foreshadowPayoffs: [],
      foreshadowBaseVersions: {},
      annotationAnchors: [],
      beatMentions: [],
      beatPovOverrides: [],
      timelapseDocStepCoverage: {
        eventUid: "doc-step-1",
        sessionId: "scene-session-1",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
    };
    const payload = { stagingId: "stage-1", body };

    it("passes the validated payload and parses the scene body bundle result", async () => {
      const result = {
        placedBeatPreview: null,
        unplacedBeatPreview: null,
        contentVersion: 1,
        contentUpdatedAt: body.updatedAt,
        dbTransactionCount: 1,
        foreshadowRows: [],
      };
      const agentApplyProseStage = vi.fn(async () => JSON.stringify(result));
      const backend = { ...fakeBackend().backend, agentApplyProseStage };
      const env = await dispatchInvoke(
        command,
        { payload },
        {
          backend,
          shell: noShell,
        },
      );
      expect(env).toEqual({ ok: true, value: result });
      expect(agentApplyProseStage).toHaveBeenCalledExactlyOnceWith(payload);

      // 作者の「反映」は、作者の保存と同じ human の出どころで通る。
      const manual = { ...payload, body: { ...body, origin: "human" } };
      await dispatchInvoke(
        command,
        { payload: manual },
        { backend, shell: noShell },
      );
      expect(agentApplyProseStage).toHaveBeenLastCalledWith(manual);
    });

    it.each([
      ["payload", []],
      ["stagingId", { ...payload, stagingId: undefined }],
      ["stagingId", { ...payload, stagingId: 42 }],
      ["stagingId", { ...payload, stagingId: " \t" }],
      ["body", { ...payload, body: [] }],
      [
        "authorshipSpans",
        { ...payload, body: { ...body, authorshipSpans: {} } },
      ],
      [
        "baseVersion",
        { ...payload, body: { ...body, baseVersion: undefined } },
      ],
      ["baseVersion", { ...payload, body: { ...body, baseVersion: -1 } }],
      ["origin", { ...payload, body: { ...body, origin: "restore" } }],
      [
        "timelapseDocStepCoverage",
        {
          ...payload,
          body: { ...body, timelapseSteps: [{ stepType: "replace" }] },
        },
      ],
    ])("rejects invalid %s before Native", async (key, invalidPayload) => {
      const agentApplyProseStage = vi.fn();
      const backend = { ...fakeBackend().backend, agentApplyProseStage };
      const env = await dispatchInvoke(
        command,
        { payload: invalidPayload },
        {
          backend,
          shell: noShell,
        },
      );
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringContaining(`\`${key}\``),
      });
      expect(agentApplyProseStage).not.toHaveBeenCalled();
    });

    it.each([
      { backend: null, detail: command },
      {
        backend: fakeBackend().backend,
        detail: "native method agentApplyProseStage",
      },
    ])(
      "reports backend unavailable for $detail",
      async ({ backend, detail }) => {
        const env = await dispatchInvoke(
          command,
          { payload },
          {
            backend,
            shell: noShell,
          },
        );
        expect(env).toMatchObject({
          ok: false,
          error: `${IPC_BACKEND_UNAVAILABLE_MARKER} ${detail}`,
        });
      },
    );
  });

  it("save_scene_body_bundle: caller identity 欠落は native 前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "save_scene_body_bundle",
      {
        payload: {
          sceneId: "s1",
          projectId: "p1",
          requestId: "",
          sessionId: "scene-session-1",
          eventUid: "scene-event-1",
          includeSidecars: true,
          updatedAt: "2026-07-28T00:00:00.000Z",
          contentJson: "{}",
          charCount: 0,
          placedBeatPreview: null,
          unplacedBeatsDoc: "[]",
          unplacedBeatPreview: null,
          authorshipSpans: [],
          foreshadowSetups: [],
          foreshadowPayoffs: [],
          foreshadowBaseVersions: {},
          annotationAnchors: [],
          beatMentions: [],
          beatPovOverrides: [],
          docContentSize: 2,
        },
      },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("save_scene_body_bundle: invalid baseVersion は native 呼び出し前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "save_scene_body_bundle",
      {
        payload: {
          sceneId: "s1",
          projectId: "p1",
          requestId: "scene-request-1",
          sessionId: "scene-session-1",
          eventUid: "scene-event-1",
          includeSidecars: true,
          updatedAt: "2026-07-28T00:00:00.000Z",
          baseVersion: -1,
          contentJson: "{}",
          charCount: 0,
          placedBeatPreview: null,
          unplacedBeatsDoc: "[]",
          unplacedBeatPreview: null,
          authorshipSpans: [],
          foreshadowSetups: [],
          foreshadowPayoffs: [],
          annotationAnchors: [],
          beatMentions: [],
          beatPovOverrides: [],
          docContentSize: 2,
        },
      },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("save_scene_body_bundle: malformed arrays are rejected before native", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "save_scene_body_bundle",
      {
        payload: {
          sceneId: "s1",
          projectId: "p1",
          requestId: "scene-request-1",
          sessionId: "scene-session-1",
          eventUid: "scene-event-1",
          includeSidecars: true,
          updatedAt: "2026-07-28T00:00:00.000Z",
          contentJson: "{}",
          charCount: 0,
          placedBeatPreview: null,
          unplacedBeatsDoc: "[]",
          unplacedBeatPreview: null,
          authorshipSpans: "not-an-array",
          foreshadowSetups: [],
          foreshadowPayoffs: [],
          annotationAnchors: [],
          beatMentions: [],
          beatPovOverrides: [],
          docContentSize: 2,
        },
      },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("save_scene_body_bundle: malformed nested sidecars are rejected before native", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "save_scene_body_bundle",
      {
        payload: {
          sceneId: "s1",
          projectId: "p1",
          requestId: "scene-request-1",
          sessionId: "scene-session-1",
          eventUid: "scene-event-1",
          includeSidecars: true,
          updatedAt: "2026-07-28T00:00:00.000Z",
          contentJson: "{}",
          charCount: 0,
          placedBeatPreview: null,
          unplacedBeatsDoc: "[]",
          unplacedBeatPreview: null,
          authorshipSpans: [
            {
              fromPos: 4,
              toPos: 2,
              source: "human",
              model: null,
              timestamp: null,
              chatMsgId: null,
              traceId: null,
            },
          ],
          foreshadowSetups: [],
          foreshadowPayoffs: [],
          annotationAnchors: [],
          beatMentions: [],
          beatPovOverrides: [],
          docContentSize: 2,
        },
      },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("timelapse document coverage: strict proof shape and content dependencies are enforced", async () => {
    const proof = {
      eventUid: "coverage-event-1",
      sessionId: "coverage-session-1",
      contentDigest: `sha256:${"a".repeat(64)}`,
    };
    const codexPayload = {
      ...mutationIdentity("coverage-proof-1"),
      content: "body",
    };
    const { backend, calls } = fakeBackend();

    const accepted = await dispatchInvoke(
      "codex_update",
      { payload: { ...codexPayload, timelapseDocStepCoverage: proof } },
      { backend, shell: noShell },
    );
    expect(accepted.ok).toBe(true);
    expect(calls).toHaveLength(1);
    calls.length = 0;

    const invalidProofs: readonly Record<string, unknown>[] = [
      { ...codexPayload, timelapseDocStepCoverage: null },
      {
        ...codexPayload,
        timelapseDocStepCoverage: { ...omitKey(proof, "sessionId") },
      },
      {
        ...codexPayload,
        timelapseDocStepCoverage: { ...proof, extra: "reject" },
      },
      {
        ...codexPayload,
        timelapseDocStepCoverage: {
          ...proof,
          eventUid: 42,
        },
      },
      {
        ...codexPayload,
        timelapseDocStepCoverage: {
          ...proof,
          contentDigest: `SHA256:${"a".repeat(64)}`,
        },
      },
      {
        ...omitKey(codexPayload, "content"),
        timelapseDocStepCoverage: proof,
      },
    ];
    for (const payload of invalidProofs) {
      const rejected = await dispatchInvoke(
        "codex_update",
        { payload },
        { backend, shell: noShell },
      );
      expect(rejected.ok).toBe(false);
    }
    expect(calls).toEqual([]);

    const treePayload = {
      ...mutationIdentity("coverage-tree-1"),
      nodeId: "scene-1",
      patch: { content: "body", charCount: 4 },
      baseVersion: 1,
      bumpVersion: true,
      updatedAt: "2026-08-12T00:00:00.000Z",
      timelapseDocStepCoverage: proof,
    };
    const treeAccepted = await dispatchInvoke(
      "tree_node_patch",
      { payload: treePayload },
      { backend, shell: noShell },
    );
    expect(treeAccepted.ok).toBe(true);
    expect(calls).toHaveLength(1);
    calls.length = 0;

    const treeMetadataOnly = {
      ...treePayload,
      patch: { title: "metadata-only" },
    };
    const treeRejected = await dispatchInvoke(
      "tree_node_patch",
      { payload: treeMetadataOnly },
      { backend, shell: noShell },
    );
    expect(treeRejected.ok).toBe(false);
    expect(calls).toEqual([]);

    const scenePayload = {
      sceneId: "scene-1",
      projectId: "p1",
      requestId: "scene-coverage-request-1",
      sessionId: "scene-coverage-session-1",
      eventUid: "scene-coverage-event-1",
      origin: "human",
      timelapseSteps: [{ stepType: "replace" }],
      timelapseDocStepCoverage: proof,
      includeSidecars: true,
      updatedAt: "2026-08-12T00:00:00.000Z",
      contentJson: "{}",
      charCount: 0,
      placedBeatPreview: null,
      unplacedBeatsDoc: "[]",
      unplacedBeatPreview: null,
      authorshipSpans: [],
      foreshadowSetups: [],
      foreshadowPayoffs: [],
      foreshadowBaseVersions: {},
      annotationAnchors: [],
      beatMentions: [],
      beatPovOverrides: [],
      docContentSize: 2,
    };
    const sceneRejected = await dispatchInvoke(
      "save_scene_body_bundle",
      { payload: scenePayload },
      { backend, shell: noShell },
    );
    expect(sceneRejected.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("runtime_performance_seed: owner tokenとtyped graphを1回のnative呼び出しへ写像する", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      fixtureId: "runtime-fixture",
      projectId: "default-project",
      treeNodes: [{}],
      mapBoard: { id: "board" },
      projectSetting: { key: "editor.tabState", value: "{}" },
      mapNodePositions: [],
      mapEdges: [],
      plotThreads: [],
      plotThreadSceneLinks: [],
      events: [],
      eventRelations: [],
      chatSession: null,
      chatMessages: [],
    };
    const env = await dispatchInvoke(
      "runtime_performance_seed",
      { ownerToken: "owner-token", payload },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([
      {
        method: "runtimePerformanceSeed",
        args: ["owner-token", payload],
      },
    ]);
    expect(env).toEqual({
      ok: true,
      value: {
        fixtureId: "runtime-fixture",
        insertedRowCount: 3,
        dbTransactionCount: 1,
        historySideEffectCount: 0,
      },
    });
  });

  it("runtime_performance_seed: token欠落とraw statement shapeをnative前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    for (const args of [
      { ownerToken: "", payload: {} },
      { ownerToken: "x".repeat(201), payload: {} },
      {
        ownerToken: "owner-token",
        payload: {
          fixtureId: "runtime-fixture",
          projectId: "default-project",
          statements: [{ sql: "INSERT INTO tree_nodes ..." }],
        },
      },
      {
        ownerToken: "owner-token",
        payload: {
          fixtureId: "runtime-fixture",
          projectId: "default-project",
          treeNodes: [{}],
          mapBoard: {},
          projectSetting: {},
          mapNodePositions: [],
          mapEdges: [],
          plotThreads: [],
          plotThreadSceneLinks: Array.from({ length: 6_001 }, () => ({})),
          events: [],
          eventRelations: [],
          chatSession: null,
          chatMessages: [],
        },
      },
    ]) {
      const env = await dispatchInvoke("runtime_performance_seed", args, {
        backend,
        shell: noShell,
      });
      expect(env.ok).toBe(false);
    }
    expect(calls).toEqual([]);
  });

  it("vacuum_database: renderer 引数を native へ渡さず null を返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "vacuum_database",
      { path: "/tmp/must-not-cross-the-boundary.db" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "vacuumDatabase", args: [] }]);
    expect(env).toEqual({ ok: true, value: null });
  });

  it("open_workspace: {path} → openWorkspace(path)", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "open_workspace",
      { path: "/tmp/ws" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "openWorkspace", args: ["/tmp/ws"] }]);
    expect(env).toEqual({
      ok: true,
      value: {
        status: "ready",
        workspace: {
          name: "ws",
          isExisting: true,
          workspaceId: "workspace-id",
        },
      },
    });
  });

  it("open_workspace: safe-mode outcome を discriminated union のまま返す", async () => {
    const { backend } = fakeBackend();
    Object.assign(backend, {
      openWorkspace: vi.fn().mockResolvedValue(
        JSON.stringify({
          status: "safe-mode",
          reason: "migration failed",
          candidates: [
            {
              id: "rc_migration_1",
              kind: "migration-snapshot",
              createdAt: "2026-08-10T00:00:00Z",
              schemaVersion: 27,
              appVersion: "0.1.0",
              sizeBytes: 123,
              checksumStatus: "verified",
            },
          ],
        }),
      ),
    });

    const env = await dispatchInvoke(
      "open_workspace",
      { path: "/tmp/ws" },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: {
        status: "safe-mode",
        reason: "migration failed",
        candidates: [
          {
            id: "rc_migration_1",
            kind: "migration-snapshot",
            createdAt: "2026-08-10T00:00:00Z",
            schemaVersion: 27,
            appVersion: "0.1.0",
            sizeBytes: 123,
            checksumStatus: "verified",
          },
        ],
      },
    });
  });

  it("import_web_editor_workspace: {handoffJson} → importWebEditorWorkspace(handoffJson)", async () => {
    const { backend } = fakeBackend();
    const importWebEditorWorkspace = vi.fn(async (_handoffJson: string) =>
      JSON.stringify({
        path: "/app-data/web-editor-workspace-1",
        projectId: "project-1",
      }),
    );
    Object.assign(backend, { importWebEditorWorkspace });
    const handoffJson = JSON.stringify({
      schemaVersion: "grimodex/web-editor-workspace-handoff/1",
      workspace: { title: "Web Editor draft" },
    });

    const env = await dispatchInvoke(
      "import_web_editor_workspace",
      { handoffJson },
      { backend, shell: noShell },
    );

    expect(importWebEditorWorkspace).toHaveBeenCalledExactlyOnceWith(
      handoffJson,
    );
    expect(env).toEqual({
      ok: true,
      value: {
        path: "/app-data/web-editor-workspace-1",
        projectId: "project-1",
      },
    });
  });

  it.each([
    {},
    { handoffJson: null },
    { handoffJson: 42 },
    { handoffJson: {} },
    { handoffJson: [] },
  ])(
    "import_web_editor_workspace: handoffJsonが文字列でなければnative呼出し前に拒否する: %j",
    async (args) => {
      const { backend } = fakeBackend();
      const importWebEditorWorkspace = vi.fn(
        async (_handoffJson: string) => undefined,
      );
      Object.assign(backend, { importWebEditorWorkspace });

      const env = await dispatchInvoke("import_web_editor_workspace", args, {
        backend,
        shell: noShell,
      });

      expect(env.ok).toBe(false);
      if (!env.ok) {
        expect(env.error).toContain(
          "invalid args `handoffJson` for command `import_web_editor_workspace`",
        );
      }
      expect(importWebEditorWorkspace).not.toHaveBeenCalled();
    },
  );

  it("import_web_editor_workspace: backend不在はcommand単位の明示エラー", async () => {
    const env = await dispatchInvoke(
      "import_web_editor_workspace",
      { handoffJson: "{}" },
      { backend: null, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} import_web_editor_workspace`,
    });
  });

  it("import_web_editor_workspace: 旧native bindingのmethod欠落も明示エラー", async () => {
    const { backend } = fakeBackend();
    const env = await dispatchInvoke(
      "import_web_editor_workspace",
      { handoffJson: "{}" },
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method importWebEditorWorkspace`,
    });
  });

  it("validate_workspace_path: boolean は parse せず素通し", async () => {
    const { backend } = fakeBackend();
    const env = await dispatchInvoke(
      "validate_workspace_path",
      { path: "/tmp/ws" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: true });
  });

  it("list_backups: native JSON を BackupInfo 配列へ戻す", async () => {
    const { backend } = fakeBackend();
    const listBackups = vi.fn().mockResolvedValue(
      JSON.stringify([
        {
          fileName: "grimodex-20260711-120000.db.gz",
          sizeBytes: 1234,
          modifiedMs: 1_752_232_400_000,
          format: "db.gz",
        },
      ]),
    );
    Object.assign(backend, { listBackups });

    const env = await dispatchInvoke(
      "list_backups",
      {},
      { backend, shell: noShell },
    );

    expect(listBackups).toHaveBeenCalledOnce();
    expect(env).toEqual({
      ok: true,
      value: [
        {
          fileName: "grimodex-20260711-120000.db.gz",
          sizeBytes: 1234,
          modifiedMs: 1_752_232_400_000,
          format: "db.gz",
        },
      ],
    });
  });

  it("restore_backup: 安全な fileName を位置引数へ写像し strict outcome を検証する", async () => {
    const { backend } = fakeBackend();
    const restoreBackup = vi.fn().mockResolvedValue(restoreOutcomeWire);
    Object.assign(backend, { restoreBackup });

    for (const fileName of [
      "grimodex-20260711-120000.db",
      "grimodex-20260711-120000.db.gz",
    ]) {
      const env = await dispatchInvoke(
        "restore_backup",
        { fileName },
        { backend, shell: noShell },
      );
      expect(env).toEqual({
        ok: true,
        value: {
          status: "restored",
          operationOutcome: "succeeded",
          contentEffect: "replaced",
          lifecycle: {
            schemaVersion: 1,
            revision: 4,
            status: "ready",
            bindingToken: "restore-token",
            activation: "ready",
          },
          activation: "ready",
        },
      });
    }

    expect(restoreBackup.mock.calls).toEqual([
      ["grimodex-20260711-120000.db"],
      ["grimodex-20260711-120000.db.gz"],
    ]);
  });

  it.each([
    undefined,
    null,
    42,
    "",
    "../grimodex-20260711-120000.db",
    "sub/grimodex-20260711-120000.db",
    "grimodex\\20260711-120000.db",
    "grimodex-../escape.db",
    "backup-20260711-120000.db",
    "grimodex-20260711-120000.db.tmp",
  ])(
    "restore_backup: 不正な fileName=%j はnativeを呼ばず拒否する",
    async (fileName) => {
      const { backend } = fakeBackend();
      const restoreBackup = vi.fn().mockResolvedValue(undefined);
      Object.assign(backend, { restoreBackup });

      const env = await dispatchInvoke(
        "restore_backup",
        { fileName },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      if (!env.ok) {
        expect(env.error).toContain(
          "invalid args `fileName` for command `restore_backup`",
        );
      }
      expect(restoreBackup).not.toHaveBeenCalled();
    },
  );

  it("list_recovery_candidates: native JSON を RecoveryCandidate 配列へ戻す", async () => {
    const { backend } = fakeBackend();
    const listRecoveryCandidates = vi.fn().mockResolvedValue(
      JSON.stringify([
        {
          id: "rc_auto_1",
          kind: "automatic-backup",
          createdAt: "2026-08-10T00:00:00Z",
          schemaVersion: null,
          appVersion: null,
          sizeBytes: 456,
          checksumStatus: "unverified",
        },
      ]),
    );
    Object.assign(backend, { listRecoveryCandidates });

    const env = await dispatchInvoke(
      "list_recovery_candidates",
      {},
      { backend, shell: noShell },
    );

    expect(listRecoveryCandidates).toHaveBeenCalledOnce();
    expect(env).toEqual({
      ok: true,
      value: [
        {
          id: "rc_auto_1",
          kind: "automatic-backup",
          createdAt: "2026-08-10T00:00:00Z",
          schemaVersion: null,
          appVersion: null,
          sizeBytes: 456,
          checksumStatus: "unverified",
        },
      ],
    });
  });

  it("verify_recovery_candidate: rc_ candidateId だけを native へ渡す", async () => {
    const { backend } = fakeBackend();
    const verifyRecoveryCandidate = vi.fn().mockResolvedValue(
      JSON.stringify({
        id: "rc_manual_1",
        kind: "manual-backup",
        createdAt: "2026-08-10T00:00:00Z",
        schemaVersion: 27,
        appVersion: "0.1.0",
        sizeBytes: 789,
        checksumStatus: "verified",
      }),
    );
    Object.assign(backend, { verifyRecoveryCandidate });

    const env = await dispatchInvoke(
      "verify_recovery_candidate",
      { candidateId: "rc_manual_1" },
      { backend, shell: noShell },
    );

    expect(verifyRecoveryCandidate).toHaveBeenCalledExactlyOnceWith(
      "rc_manual_1",
    );
    expect(env).toEqual({
      ok: true,
      value: {
        id: "rc_manual_1",
        kind: "manual-backup",
        createdAt: "2026-08-10T00:00:00Z",
        schemaVersion: 27,
        appVersion: "0.1.0",
        sizeBytes: 789,
        checksumStatus: "verified",
      },
    });
  });

  it("restore_recovery_candidate: rc_ candidateId を写像し unit を null にする", async () => {
    const { backend } = fakeBackend();
    const restoreRecoveryCandidate = vi.fn().mockResolvedValue(undefined);
    Object.assign(backend, { restoreRecoveryCandidate });

    const env = await dispatchInvoke(
      "restore_recovery_candidate",
      { candidateId: "rc_auto_1" },
      { backend, shell: noShell },
    );

    expect(restoreRecoveryCandidate).toHaveBeenCalledExactlyOnceWith(
      "rc_auto_1",
    );
    expect(env).toEqual({ ok: true, value: null });
  });

  it("safe-mode recovery は renderer 由来の filesystem path を candidateId として拒否する", async () => {
    const { backend } = fakeBackend();
    const verifyRecoveryCandidate = vi.fn().mockResolvedValue("{}");
    const restoreRecoveryCandidate = vi.fn().mockResolvedValue(undefined);
    Object.assign(backend, {
      verifyRecoveryCandidate,
      restoreRecoveryCandidate,
    });

    for (const [command, method] of [
      ["verify_recovery_candidate", verifyRecoveryCandidate],
      ["restore_recovery_candidate", restoreRecoveryCandidate],
    ] as const) {
      for (const candidateId of [
        undefined,
        null,
        42,
        "",
        "backup-1",
        "../rc_escape",
        "rc_/tmp/grimodex.db",
        "rc_..\\escape",
      ]) {
        const env = await dispatchInvoke(
          command,
          { candidateId },
          { backend, shell: noShell },
        );

        expect(env.ok).toBe(false);
        if (!env.ok) {
          expect(env.error).toContain(
            `invalid args \`candidateId\` for command \`${command}\``,
          );
        }
      }
      expect(method).not.toHaveBeenCalled();
    }
  });

  it("safe-mode recovery file commands は JSON encoded string を文字列へ戻す", async () => {
    const { backend } = fakeBackend();
    const quarantineLiveDatabase = vi
      .fn()
      .mockResolvedValue(JSON.stringify("grimodex-quarantine-1.db"));
    const exportSafeModeDiagnostics = vi
      .fn()
      .mockResolvedValue(JSON.stringify("/tmp/ws/safe-mode-diagnostics.json"));
    Object.assign(backend, {
      quarantineLiveDatabase,
      exportSafeModeDiagnostics,
    });

    await expect(
      dispatchInvoke(
        "quarantine_live_database",
        {},
        { backend, shell: noShell },
      ),
    ).resolves.toEqual({
      ok: true,
      value: "grimodex-quarantine-1.db",
    });
    await expect(
      dispatchInvoke(
        "export_safe_mode_diagnostics",
        {},
        { backend, shell: noShell },
      ),
    ).resolves.toEqual({
      ok: true,
      value: "/tmp/ws/safe-mode-diagnostics.json",
    });
  });

  it("safe-mode recovery command は backend 不在を command 単位で明示する", async () => {
    const env = await dispatchInvoke(
      "list_recovery_candidates",
      {},
      { backend: null, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} list_recovery_candidates`,
    });
  });

  it("get_global_settings: 引数なし、JSON parse 済みで返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "get_global_settings",
      {},
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "getGlobalSettings", args: [] }]);
    expect(env).toEqual({ ok: true, value: { uiScale: 100 } });
  });

  it("save_global_settings: unit 返りは null（Tauri ワイヤ同形）", async () => {
    const { backend, calls } = fakeBackend();
    const settings = { uiScale: 125 };
    const env = await dispatchInvoke(
      "save_global_settings",
      { settings },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "saveGlobalSettings", args: [settings] }]);
    expect(env).toEqual({ ok: true, value: null });
  });

  it("timelapse_append_batch: camelCase キーを位置引数へ明示写像", async () => {
    const { backend, calls } = fakeBackend();
    const events = [{ kind: "insert" }];
    const env = await dispatchInvoke(
      "timelapse_append_batch",
      {
        projectId: "p1",
        sessionId: "s1",
        events,
        expectedAuthorityInstanceId: "7",
      },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "timelapseAppendBatch", args: ["p1", "s1", events, "7"] },
    ]);
    expect(env).toEqual({
      ok: true,
      value: { insertedCount: 1, tailSequence: 2, tailHash: "h" },
    });
  });

  it("timelapse_append_batch: Native-owned coverage rows are rejected before dispatch", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "timelapse_append_batch",
      {
        projectId: "p1",
        sessionId: "renderer-session",
        events: [
          {
            eventUid: "forged-coverage",
            domain: "timelapse-internal",
            opType: "doc.step.coverage",
            entityType: "scene",
            entityId: "scene-1",
            payload: JSON.stringify({
              resultContentDigest: `sha256:${"0".repeat(64)}`,
            }),
          },
        ],
        expectedAuthorityInstanceId: "7",
      },
      { backend, shell: noShell },
    );

    if (env.ok) {
      throw new Error("expected public append to reject Native-owned coverage");
    }
    expect(env.error).toContain("TIMELAPSE_COVERAGE_RESERVED");
    expect(calls).toEqual([]);
  });

  it("timelapse_genesis_baselines_append: exact workspace-bound payloadを位置引数へ写像", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "timelapse_genesis_baselines_append",
      {
        expectedWorkspacePath: "/workspace/novel.gdx",
        projectId: "p1",
        kind: "scene",
        entityIds: ["scene-1", "scene-2", "scene-3", "scene-4"],
        anchorTimestamp: 1_800_000_000_000,
      },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "timelapseGenesisBaselinesAppend",
        args: [
          "/workspace/novel.gdx",
          "p1",
          "scene",
          ["scene-1", "scene-2", "scene-3", "scene-4"],
          1_800_000_000_000,
        ],
      },
    ]);
    expect(env).toEqual({
      ok: true,
      value: {
        insertedCount: 2,
        skippedExistingBaselineCount: 1,
        skippedExistingBodyStepCount: 1,
      },
    });
  });

  it.each([
    [
      "missing path",
      { projectId: "p1", kind: "scene", entityIds: ["s1"], anchorTimestamp: 1 },
    ],
    [
      "blank path",
      {
        expectedWorkspacePath: "",
        projectId: "p1",
        kind: "scene",
        entityIds: ["s1"],
        anchorTimestamp: 1,
      },
    ],
    [
      "unknown kind",
      {
        expectedWorkspacePath: "/workspace/a",
        projectId: "p1",
        kind: "chapter",
        entityIds: ["s1"],
        anchorTimestamp: 1,
      },
    ],
    [
      "empty ids",
      {
        expectedWorkspacePath: "/workspace/a",
        projectId: "p1",
        kind: "scene",
        entityIds: [],
        anchorTimestamp: 1,
      },
    ],
    [
      "duplicate ids",
      {
        expectedWorkspacePath: "/workspace/a",
        projectId: "p1",
        kind: "scene",
        entityIds: ["s1", "s1"],
        anchorTimestamp: 1,
      },
    ],
    [
      "too many ids",
      {
        expectedWorkspacePath: "/workspace/a",
        projectId: "p1",
        kind: "scene",
        entityIds: Array.from({ length: 65 }, (_, index) => `s${index}`),
        anchorTimestamp: 1,
      },
    ],
    [
      "negative timestamp",
      {
        expectedWorkspacePath: "/workspace/a",
        projectId: "p1",
        kind: "scene",
        entityIds: ["s1"],
        anchorTimestamp: -1,
      },
    ],
    [
      "unknown field",
      {
        expectedWorkspacePath: "/workspace/a",
        projectId: "p1",
        kind: "scene",
        entityIds: ["s1"],
        anchorTimestamp: 1,
        content: "renderer-owned",
      },
    ],
  ])("timelapse genesis rejects %s before Native", async (_label, args) => {
    const method = vi.fn();
    const { backend } = fakeBackend({
      timelapseGenesisBaselinesAppend: method,
    });

    const env = await dispatchInvoke(
      "timelapse_genesis_baselines_append",
      args,
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    expect(method).not.toHaveBeenCalled();
  });

  it("timelapse genesis reports backend version skew explicitly", async () => {
    const { backend } = fakeBackend({
      timelapseGenesisBaselinesAppend: undefined,
    });
    const env = await dispatchInvoke(
      "timelapse_genesis_baselines_append",
      {
        expectedWorkspacePath: "/workspace/a",
        projectId: "p1",
        kind: "snippet",
        entityIds: ["snippet-1"],
        anchorTimestamp: 1,
      },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error).toContain(IPC_BACKEND_UNAVAILABLE_MARKER);
      expect(env.error).toContain("timelapseGenesisBaselinesAppend");
    }
  });

  it("timelapse_body_baselines_append: identity-only batch and OCC tail are mapped", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "timelapse_body_baselines_append",
      {
        expectedWorkspacePath: "/workspace/novel.gdx",
        projectId: "p1",
        targets: [
          { kind: "scene", id: "s1" },
          { kind: "codex", id: "c1" },
        ],
        expectedAnchorSequence: 7,
      },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "timelapseBodyBaselinesAppend",
        args: [
          "/workspace/novel.gdx",
          "p1",
          [
            { kind: "scene", id: "s1" },
            { kind: "codex", id: "c1" },
          ],
          7,
        ],
      },
    ]);
    expect(env).toEqual({
      ok: true,
      value: {
        insertedCount: 2,
        skippedExistingCount: 1,
        anchorSequence: 7,
        anchorTimestamp: 1_800_000_000_000,
      },
    });
  });

  it.each([
    {
      targets: [{ kind: "scene", id: "s1", payload: "forged" }],
      expectedAnchorSequence: null,
    },
    {
      targets: [
        { kind: "scene", id: "s1" },
        { kind: "scene", id: "s1" },
      ],
      expectedAnchorSequence: null,
    },
    {
      targets: [{ kind: "scene", id: "s1" }],
      expectedAnchorSequence: -1,
    },
  ])(
    "timelapse body rejects forged target shape before Native: %j",
    async (input) => {
      const method = vi.fn();
      const { backend } = fakeBackend({ timelapseBodyBaselinesAppend: method });
      const env = await dispatchInvoke(
        "timelapse_body_baselines_append",
        {
          expectedWorkspacePath: "/workspace/novel.gdx",
          projectId: "p1",
          ...input,
        },
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid author controls and an absent Native implementation", async () => {
    const scope = { expectedWorkspacePath: "/workspace", projectId: "p" };
    const { backend } = fakeBackend();
    for (const [command, args] of [
      ["author_memory_settings_get", { ...scope, resourceId: "r" }],
      [
        "author_memory_setting_set",
        { ...scope, change: { key: "workingMemory", value: "yes" } },
      ],
      [
        "author_memory_setting_set",
        { ...scope, change: { key: "authorConsent", value: true } },
      ],
      [
        "author_memory_setting_set",
        { ...scope, change: { key: "memoryModel", value: " padded" } },
      ],
      [
        "author_memory_setting_set",
        { ...scope, change: { key: "memoryModel", value: "ok", extra: 1 } },
      ],
      ["author_memory_note_get", { projectId: "p" }],
      ["author_memory_note_set", { ...scope, note: 234 }],
      ["author_memory_note_set", scope],
      ["author_memory_observations_clear", { ...scope, threadId: "" }],
    ] as const) {
      expect(
        await dispatchInvoke(command, args, { backend, shell: noShell }),
      ).toMatchObject({
        ok: false,
        error: expect.stringMatching(/invalid/i),
      });
    }
    expect(
      await dispatchInvoke("author_memory_settings_get", scope, {
        backend,
        shell: noShell,
      }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("authorMemorySettingsGet"),
    });
  });

  it("timelapse_history_purge: exact workspace/project maps to atomic Native command", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "timelapse_history_purge",
      {
        expectedWorkspacePath: "/workspace/novel.gdx",
        projectId: "p1",
      },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "timelapseHistoryPurge",
        args: ["/workspace/novel.gdx", "p1"],
      },
    ]);
    expect(env).toEqual({
      ok: true,
      value: { deletedEventCount: 3, deletedSnapshotCount: 2 },
    });
  });

  it("timelapse_enabled_set: boolean flag is path-bound", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "timelapse_enabled_set",
      {
        expectedWorkspacePath: "/workspace/novel.gdx",
        projectId: "p1",
        enabled: false,
      },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "timelapseEnabledSet",
        args: ["/workspace/novel.gdx", "p1", false],
      },
    ]);
    expect(env).toEqual({ ok: true, value: { enabled: true } });
  });

  it("timelapse_layout_snapshot_record: only fixed payload scope reaches Native", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "timelapse_layout_snapshot_record",
      {
        expectedWorkspacePath: "/workspace/novel.gdx",
        projectId: "p1",
        payload: {
          layout: { regions: {} },
          activePresetId: null,
          hiddenStripePanels: ["chat"],
        },
        expectedAnchorSequence: 7,
      },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "timelapseLayoutSnapshotRecord",
        args: [
          "/workspace/novel.gdx",
          "p1",
          {
            layout: { regions: {} },
            activePresetId: null,
            hiddenStripePanels: ["chat"],
          },
          7,
        ],
      },
    ]);
    expect(env).toEqual({
      ok: true,
      value: {
        inserted: true,
        anchorSequence: 7,
        anchorTimestamp: 1_800_000_000_000,
      },
    });
  });

  it("timelapse layout rejects renderer-selected scope fields", async () => {
    const method = vi.fn();
    const { backend } = fakeBackend({
      timelapseLayoutSnapshotRecord: method,
    });
    const env = await dispatchInvoke(
      "timelapse_layout_snapshot_record",
      {
        expectedWorkspacePath: "/workspace/novel.gdx",
        projectId: "p1",
        payload: {
          layout: { regions: {} },
          domain: "forged",
        },
        expectedAnchorSequence: null,
      },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(method).not.toHaveBeenCalled();
  });

  it("tree_node_patch: optional content eventを同じtyped payloadへ保持する", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      projectId: "p1",
      requestId: "tree-patch-request-1",
      sessionId: "external-product-journey",
      eventUid: "external-event-1",
      origin: "human",
      authorityRoute: "human-direct",
      caller: "manual-wrapper",
      controls: [
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      nodeId: "scene-1",
      patch: { content: '{"type":"doc"}', charCount: 4 },
      baseVersion: 3,
      bumpVersion: true,
      updatedAt: "2026-08-12T00:00:00.000Z",
      changeEvent: {
        eventUid: "external-event-1",
        sessionId: "external-product-journey",
        timestamp: 1_786_492_800_000,
      },
    };
    const env = await dispatchInvoke(
      "tree_node_patch",
      { payload },
      { backend, shell: noShell },
    );

    expect(calls).toContainEqual({ method: "treeNodePatch", args: [payload] });
    expect(env).toEqual({
      ok: true,
      value: { id: "node-1", projectId: "p1", version: 1 },
    });

    for (const invalidPayload of [
      { ...payload, baseVersion: undefined },
      { ...payload, bumpVersion: false },
      { ...payload, patch: { title: "not content" } },
      {
        ...payload,
        changeEvent: { ...payload.changeEvent, timestamp: -1 },
      },
    ]) {
      const rejected = await dispatchInvoke(
        "tree_node_patch",
        { payload: invalidPayload },
        { backend, shell: noShell },
      );
      expect(rejected.ok).toBe(false);
    }
  });

  describe("tree_node_patch expectedFields", () => {
    const payload = {
      ...mutationIdentity("tree-patch-expected-fields"),
      nodeId: "scene-1",
      patch: { title: "A" },
      bumpVersion: false,
      updatedAt: "2026-12-08T00:00:00Z",
    };

    const beats = {
      ...payload,
      patch: { unplacedBeatsDoc: "[]", unplacedBeatPreview: null },
      baseVersion: 0,
      bumpVersion: true,
      expectedFields: {
        liveSceneFileBacked: false,
        sceneIncarnationId: "inc-1",
      },
    };

    it.each([false, true])(
      "passes the live scene condition through to Native (file backed: %s)",
      async (liveSceneFileBacked) => {
        const { backend, calls } = fakeBackend();
        const guarded = {
          ...beats,
          expectedFields: { ...beats.expectedFields, liveSceneFileBacked },
        };
        expect(
          await dispatchInvoke(
            "tree_node_patch",
            { payload: guarded },
            { backend, shell: noShell },
          ),
        ).toMatchObject({ ok: true });
        expect(calls).toEqual([{ method: "treeNodePatch", args: [guarded] }]);
      },
    );

    it.each([
      { expectedFields: { liveSceneFileBacked: false } },
      { expectedFields: { sceneIncarnationId: "inc-1" } },
      { expectedFields: { ...beats.expectedFields, sceneIncarnationId: "" } },
      { expectedFields: { ...beats.expectedFields, sceneIncarnationId: null } },
      { expectedFields: { ...beats.expectedFields, sceneIncarnationId: 42 } },
      {
        expectedFields: { ...beats.expectedFields, liveSceneFileBacked: null },
      },
      {
        expectedFields: {
          ...beats.expectedFields,
          liveSceneFileBacked: "false",
        },
      },
      { baseVersion: undefined },
      { baseVersion: -1 },
      { bumpVersion: false },
      { patch: { title: "other" } },
      { patch: { ...beats.patch, content: "other" } },
      { patch: { unplacedBeatsDoc: "[]" } },
      { patch: { unplacedBeatPreview: null } },
      { patch: { ...beats.patch, unplacedBeatsDoc: "{}" } },
      { patch: { ...beats.patch, unplacedBeatsDoc: "[" } },
      { patch: { ...beats.patch, unplacedBeatsDoc: [] } },
      { patch: { ...beats.patch, unplacedBeatPreview: 0 } },
    ])(
      "rejects an invalid guarded beat patch (%j) before Native",
      async (invalid) => {
        const { backend, calls } = fakeBackend();
        expect(
          await dispatchInvoke(
            "tree_node_patch",
            { payload: { ...beats, ...invalid } },
            { backend, shell: noShell },
          ),
        ).toMatchObject({ ok: false });
        expect(calls).toHaveLength(0);
      },
    );

    it("passes optional text expectations through to Native", async () => {
      const { backend, calls } = fakeBackend();
      const guarded = {
        ...payload,
        expectedFields: { title: "B", synopsis: null, intent: "" },
      };
      expect(
        await dispatchInvoke(
          "tree_node_patch",
          { payload: guarded },
          {
            backend,
            shell: noShell,
          },
        ),
      ).toMatchObject({ ok: true });
      expect(calls).toContainEqual({
        method: "treeNodePatch",
        args: [guarded],
      });
    });

    it.each([
      [{ status: "draft" }],
      [{ title: 1 }],
      [{ synopsis: false }],
      [{ intent: [] }],
      [{ title: undefined }],
      [[]],
      [null],
    ])(
      "rejects invalid expectedFields (%j) before Native",
      async (expectedFields) => {
        const { backend, calls } = fakeBackend();
        expect(
          await dispatchInvoke(
            "tree_node_patch",
            {
              payload: { ...payload, expectedFields },
            },
            { backend, shell: noShell },
          ),
        ).toMatchObject({
          ok: false,
          error: expect.stringContaining("expectedFields"),
        });
        expect(calls).toHaveLength(0);
      },
    );
  });

  describe("tree_node_create contextMode", () => {
    const note = {
      ...mutationIdentity("tree-note-mode"),
      id: "note-1",
      nodeType: "note",
      title: "Note",
      sortOrder: "a0",
      content: "{}",
    };
    const create = async (payload: Record<string, unknown>) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "tree_node_create",
        { payload },
        { backend, shell: noShell },
      );
      return { ok: env.ok, calls };
    };

    it.each(["hidden", "suppress", "mentioned", "always"])(
      "passes %s of a new note to the native writer unchanged",
      async (contextMode) => {
        const payload = { ...note, contextMode };
        const { ok, calls } = await create(payload);
        expect(ok).toBe(true);
        expect(calls).toContainEqual({
          method: "treeNodeCreate",
          args: [payload],
        });
      },
    );

    it.each([
      ["a scene", { nodeType: "scene", contextMode: "suppress" }],
      ["a folder", { nodeType: "folder", contextMode: "suppress" }],
      ["an unknown mode", { contextMode: "other" }],
      ["an empty mode", { contextMode: "" }],
      ["a null mode", { contextMode: null }],
      ["an undefined mode", { contextMode: undefined }],
      ["a mode that is not a string", { contextMode: ["suppress"] }],
    ])("rejects %s before the native writer", async (_label, change) => {
      expect(await create({ ...note, ...change })).toEqual({
        ok: false,
        calls: [],
      });
    });
  });

  describe("tree_node_create restoreState (DR-UND-1)", () => {
    const undoIdentity = {
      ...mutationIdentity("tree-undo-create-1"),
      origin: "undo",
      authorityRoute: "history-replay",
      caller: "undo-redo-command",
      controls: [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      originalTransactionId: "transaction-1",
      undoJournalId: "journal-1",
    };
    const node = {
      id: "scene-1",
      nodeType: "scene",
      title: "Scene",
      sortOrder: "a0",
      parentId: null,
      content: "{}",
    };
    const restoreState = {
      intent: "goal",
      storyTimeOrder: "b3",
      storyTimeLabel: null,
      povCharacterId: "pov-1",
      contextMode: "hidden",
      unplacedBeatsDoc: "[]",
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    it("passes a valid restoreState of an undo to the native writer unchanged", async () => {
      const { backend, calls } = fakeBackend();
      const payload = { ...undoIdentity, ...node, restoreState };
      const env = await dispatchInvoke(
        "tree_node_create",
        { payload },
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(true);
      expect(calls).toContainEqual({
        method: "treeNodeCreate",
        args: [payload],
      });
    });

    const chronicle = {
      chronicleStartTime: 100,
      chronicleStartMinute: 540,
      chronicleStartGranularity: "time",
      chronicleEndTime: 101,
      chronicleEndGranularity: "day",
      chroniclePrecision: "approx",
    };

    it("accepts the chronicle keys as one valid group, a coarse minute and an equal end", async () => {
      const { backend } = fakeBackend();
      for (const state of [
        chronicle,
        // a non-canonical row that existed (none with a day) comes back too
        {
          chronicleStartTime: 5,
          chronicleStartGranularity: "none",
          chronicleEndTime: 5,
          chronicleEndGranularity: "none",
          chroniclePrecision: "unknown",
        },
        {
          chronicleStartTime: 5,
          chronicleStartMinute: 30,
          chronicleStartGranularity: "day",
          chronicleEndTime: 5,
          chronicleEndGranularity: "day",
          chroniclePrecision: "exact",
        },
      ]) {
        const ok = await dispatchInvoke(
          "tree_node_create",
          { payload: { ...undoIdentity, ...node, restoreState: state } },
          { backend, shell: noShell },
        );
        expect(ok.ok).toBe(true);
      }
    });

    it.each([
      ["a time without a minute", { ...chronicle, chronicleStartMinute: null }],
      ["a minute out of range", { ...chronicle, chronicleStartMinute: 1440 }],
      [
        "an end before the start",
        { ...chronicle, chronicleEndTime: 99, chronicleEndGranularity: "day" },
      ],
    ])(
      "accepts an inconsistent legacy range (%s): the Undo puts back the row that existed",
      async (_label, state) => {
        const { backend } = fakeBackend();
        const ok = await dispatchInvoke(
          "tree_node_create",
          { payload: { ...undoIdentity, ...node, restoreState: state } },
          { backend, shell: noShell },
        );
        expect(ok.ok).toBe(true);
      },
    );

    it.each([
      ["a day alone", { chronicleStartTime: 5 }],
      [
        "a group without precision",
        {
          chronicleStartGranularity: "none",
          chronicleEndGranularity: "none",
        },
      ],
      ["a string day", { ...chronicle, chronicleStartTime: "5" }],
      ["a fractional day", { ...chronicle, chronicleStartTime: 1.5 }],
      [
        "an unsafe day",
        { ...chronicle, chronicleStartTime: Number.MAX_SAFE_INTEGER + 1 },
      ],
      [
        "an unknown granularity",
        { ...chronicle, chronicleEndGranularity: "century" },
      ],
      ["an unknown precision", { ...chronicle, chroniclePrecision: "roughly" }],
    ])("rejects a chronicle group with %s", async (_label, state) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "tree_node_create",
        { payload: { ...undoIdentity, ...node, restoreState: state } },
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(false);
      expect(calls).toEqual([]);
    });

    it("accepts every documented key and nothing else", async () => {
      const { backend } = fakeBackend();
      const all = Object.fromEntries(
        TREE_NODE_RESTORE_STATE_KEYS.map((key) => [key, null]),
      );
      const ok = await dispatchInvoke(
        "tree_node_create",
        { payload: { ...undoIdentity, ...node, restoreState: all } },
        { backend, shell: noShell },
      );
      expect(ok.ok).toBe(true);
      expect([...TREE_NODE_RESTORE_STATE_KEYS].sort()).toEqual(
        [
          "aliases",
          "chronicleEndGranularity",
          "chronicleEndMinute",
          "chronicleEndTime",
          "chroniclePrecision",
          "chronicleStartGranularity",
          "chronicleStartMinute",
          "chronicleStartTime",
          "contextMode",
          "createdAt",
          "excludedAliases",
          "intent",
          "locationId",
          "placedBeatPreview",
          "povCharacterId",
          "storyTimeLabel",
          "storyTimeOrder",
          "unplacedBeatPreview",
          "unplacedBeatsDoc",
        ].sort(),
      );
    });

    it.each([
      [
        "a human create",
        { ...mutationIdentity("tree-human-1"), ...node, restoreState },
      ],
      ["a redo", { ...undoIdentity, ...node, origin: "redo", restoreState }],
      [
        "an unknown key",
        { ...undoIdentity, ...node, restoreState: { bogus: "x" } },
      ],
      [
        "archivedAt",
        { ...undoIdentity, ...node, restoreState: { archivedAt: null } },
      ],
      [
        "a number for a string key",
        { ...undoIdentity, ...node, restoreState: { intent: 5 } },
      ],
      [
        "an undefined value",
        { ...undoIdentity, ...node, restoreState: { intent: undefined } },
      ],
      [
        "a non-object restoreState",
        { ...undoIdentity, ...node, restoreState: "x" },
      ],
      [
        "a contextMode beside restoreState",
        {
          ...undoIdentity,
          ...node,
          nodeType: "note",
          contextMode: "hidden",
          restoreState,
        },
      ],
      ["an array restoreState", { ...undoIdentity, ...node, restoreState: [] }],
      ["a null restoreState", { ...undoIdentity, ...node, restoreState: null }],
    ])("rejects %s before the native writer", async (_label, payload) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "tree_node_create",
        { payload },
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(false);
      expect(calls).toEqual([]);
    });
  });

  it("AI audit commands: workspace identityと型検証済みイベントをnativeへ写像する", async () => {
    const { backend, calls } = fakeBackend();
    const events = [
      {
        eventId: "event-1",
        executionId: "execution-1",
        operationId: "operation-1",
        parentExecutionId: null,
        pathId: "chat.direct",
        eventType: "request.prepared",
        timestamp: 1_700_000_000_000,
        payload: {
          captureState: "complete",
          credentialsExcluded: true,
          request: { messages: [] },
        },
      },
    ];
    const append = await dispatchInvoke(
      "ai_audit_append_batch",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/novel",
        events,
      },
      { backend, shell: noShell },
    );
    const read = await dispatchInvoke(
      "ai_audit_read_snapshot",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/novel",
        afterSequence: 0,
        highWaterSequence: 2,
        limit: 500,
      },
      { backend, shell: noShell },
    );
    const verify = await dispatchInvoke(
      "ai_audit_verify",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/novel",
        highWaterSequence: 2,
      },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([
      {
        method: "aiAuditAppendBatch",
        args: ["/workspaces/novel", "p1", events],
      },
      {
        method: "aiAuditReadSnapshot",
        args: ["/workspaces/novel", "p1", 0, 2, 500],
      },
      {
        method: "aiAuditVerify",
        args: ["/workspaces/novel", "p1", 2],
      },
    ]);
    expect(append).toEqual({
      ok: true,
      value: {
        insertedCount: 2,
        tailSequence: 2,
        tailHash: "audit-h",
      },
    });
    expect(read).toMatchObject({
      ok: true,
      value: { highWaterSequence: 2, highWaterHash: "audit-h" },
    });
    expect(verify).toMatchObject({ ok: true, value: { ok: true } });
  });

  it("ai_audit_append_batch: allowlist外eventTypeとcredential-bearing payloadを拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const base = {
      eventId: "event-1",
      executionId: "execution-1",
      operationId: "operation-1",
      parentExecutionId: null,
      pathId: "chat.direct",
      timestamp: 1_700_000_000_000,
      payload: { captureState: "complete", credentialsExcluded: true },
    };

    const forbiddenPayloads = [
      { authorization: "Bearer secret" },
      { request: { headers: { Authorization: "Bearer secret" } } },
      { request: { options: { apiKey: "secret" } } },
      { request: { options: { API_KEY: "secret" } } },
      { request: { headers: { "x-api-key": "secret" } } },
      { request: { headers: { Cookie: "session=secret" } } },
      { request: { headers: { "Set-Cookie": "session=secret" } } },
      { request: { process: { env: { TOKEN: "secret" } } } },
      { request: { auditMetadata: { apiKey: "secret" } } },
      { request: { context: { apiKey: "legacy-secret" } } },
    ];
    const events = [
      { ...base, eventType: "arbitrary.event" },
      ...forbiddenPayloads.map((forbidden) => ({
        ...base,
        eventType: "request.prepared",
        payload: {
          captureState: "complete",
          credentialsExcluded: true,
          ...forbidden,
        },
      })),
    ];

    for (const event of events) {
      const result = await dispatchInvoke(
        "ai_audit_append_batch",
        {
          projectId: "p1",
          expectedWorkspacePath: "/workspaces/novel",
          events: [event],
        },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it("ai_audit_append_batch: NIR-1 local生成の予約path IDとID namespaceをbatchごと拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const base = {
      eventId: "event-1",
      executionId: "execution-1",
      operationId: "operation-1",
      parentExecutionId: null,
      pathId: "chat.direct",
      eventType: "execution.started",
      timestamp: 1_700_000_000_000,
      payload: { captureState: "complete", credentialsExcluded: true },
    };
    const reserved = "nir1-local-generation:execution:attempt-1";
    const bad: Array<[string, Record<string, unknown>]> = [
      ["pathId", { pathId: "nir1_local_generation_writing" }],
      ["pathId", { pathId: "nir1_local_generation_review" }],
      ["pathId", { pathId: " NIR1_LOCAL_GENERATION_REVIEW\t" }],
      ["eventId", { eventId: reserved }],
      ["executionId", { executionId: reserved }],
      ["operationId", { operationId: "nir1-local-generation:operation:a" }],
      ["parentExecutionId", { parentExecutionId: reserved }],
      ["executionId", { executionId: "  NIR1-Local-Generation:x" }],
    ];
    for (const [field, override] of bad) {
      // 先頭の正当な event があっても、途中の1件で batch 全体を拒否する。
      const result = await dispatchInvoke(
        "ai_audit_append_batch",
        {
          projectId: "p1",
          expectedWorkspacePath: "/workspaces/novel",
          events: [base, { ...base, eventId: "event-2", ...override }],
        },
        { backend, shell: noShell },
      );
      expect(result.ok, field).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain(`events[1].${field}`);
      }
    }
    expect(calls).toHaveLength(0);

    // 予約に近いだけの ID と、既存の正例は変わらない。
    const ok = await dispatchInvoke(
      "ai_audit_append_batch",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/novel",
        events: [
          base,
          {
            ...base,
            eventId: "nir1-local-gen:event-2",
            executionId: "xnir1-local-generation:1",
            pathId: "nir1_local_generation_writing2",
          },
        ],
      },
      { backend, shell: noShell },
    );
    expect(ok.ok).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("ai_audit_append_batch: AI-visible tool schemaとuser contentのcredential同名キーはexactに保持する", async () => {
    const aiAuditAppendBatch = vi
      .fn()
      .mockResolvedValue('{"insertedCount":1,"tailSequence":1,"tailHash":"h"}');
    const { backend } = fakeBackend({
      aiAuditAppendBatch: aiAuditAppendBatch as never,
    });
    const event = {
      eventId: "event-visible-content",
      executionId: "execution-1",
      operationId: "operation-1",
      parentExecutionId: null,
      pathId: "chat.direct",
      eventType: "request.prepared",
      timestamp: 1_700_000_000_000,
      payload: {
        captureState: "complete",
        credentialsExcluded: true,
        request: {
          messages: [
            {
              role: "user",
              content: {
                apiKey: "this is fictional manuscript content",
                env: "a story setting",
              },
            },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "inspect_request",
                parameters: {
                  type: "object",
                  properties: {
                    headers: { type: "string" },
                    "x-api-key": { type: "string" },
                  },
                },
              },
            },
          ],
          modelVisibleContext: {
            apiKey: "fictional contextual key",
            authentication: "fictional contextual oath",
          },
        },
      },
    };

    const result = await dispatchInvoke(
      "ai_audit_append_batch",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/novel",
        events: [event],
      },
      { backend, shell: noShell },
    );

    expect(result.ok).toBe(true);
    expect(aiAuditAppendBatch).toHaveBeenCalledWith("/workspaces/novel", "p1", [
      event,
    ]);

    const diagnosticResult = await dispatchInvoke(
      "ai_audit_append_batch",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/novel",
        events: [
          {
            ...event,
            eventId: "event-runtime-diagnostic",
            eventType: "response.partial",
            payload: {
              captureState: "complete",
              response: {
                runtimeDiagnostic: {
                  content: { authentication: "must not persist" },
                },
              },
            },
          },
        ],
      },
      { backend, shell: noShell },
    );
    expect(diagnosticResult.ok).toBe(false);
  });

  it("ai_audit_append_batch: redaction record schemaを固定する", async () => {
    const aiAuditAppendBatch = vi
      .fn()
      .mockResolvedValue('{"insertedCount":1,"tailSequence":1,"tailHash":"h"}');
    const { backend } = fakeBackend({
      aiAuditAppendBatch: aiAuditAppendBatch as never,
    });
    const base = {
      eventId: "event-redacted",
      executionId: "execution-1",
      operationId: "operation-1",
      parentExecutionId: null,
      pathId: "chat.direct",
      eventType: "execution.failed",
      timestamp: 1_700_000_000_000,
    };
    const validRedaction = {
      path: "error.message",
      category: "credential",
      ruleId: "transport-bearer-v1",
      originalSha256: "a".repeat(64),
      originalByteLength: 19,
      placeholder: "[REDACTED:credential]",
      reversible: false,
    };

    const valid = await dispatchInvoke(
      "ai_audit_append_batch",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/novel",
        events: [
          {
            ...base,
            payload: {
              captureState: "redacted",
              error: { message: "[REDACTED:credential]" },
              redactions: [validRedaction],
            },
          },
        ],
      },
      { backend, shell: noShell },
    );
    expect(valid.ok).toBe(true);

    for (const invalidRedaction of [
      { ...validRedaction, originalByteLength: -1 },
      { ...validRedaction, originalSha256: "A".repeat(64) },
      { ...validRedaction, reversible: true },
      { ...validRedaction, originalLength: 19 },
    ]) {
      const result = await dispatchInvoke(
        "ai_audit_append_batch",
        {
          projectId: "p1",
          expectedWorkspacePath: "/workspaces/novel",
          events: [
            {
              ...base,
              eventId: crypto.randomUUID(),
              payload: {
                captureState: "redacted",
                redactions: [invalidRedaction],
              },
            },
          ],
        },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
  });

  it("ime_export_refresh: workspace identityを含む引数を位置引数へ写像し Status DTO を parse する", async () => {
    const { backend, calls } = fakeBackend();
    const options = {
      mode: "auto",
      excludeHidden: true,
      includeProfile: false,
    };
    const env = await dispatchInvoke(
      "ime_export_refresh",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/a",
        options,
      },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([
      {
        method: "imeExportRefresh",
        args: ["p1", "/workspaces/a", options],
      },
    ]);
    expect(env).toEqual({ ok: true, value: IME_EXPORT_STATUS_VALUE });
  });

  it("ime_export_set_active_project: projectId の string / null を保持し Status DTO を parse する", async () => {
    const { backend, calls } = fakeBackend();
    const active = await dispatchInvoke(
      "ime_export_set_active_project",
      {
        projectId: "p1",
        expectedWorkspacePath: "/workspaces/a",
        mode: "auto",
      },
      { backend, shell: noShell },
    );
    const inactive = await dispatchInvoke(
      "ime_export_set_active_project",
      { projectId: null, expectedWorkspacePath: null, mode: "off" },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([
      {
        method: "imeExportSetActiveProject",
        args: ["p1", "/workspaces/a", "auto"],
      },
      { method: "imeExportSetActiveProject", args: [null, null, "off"] },
    ]);
    const status = { ok: true, value: IME_EXPORT_STATUS_VALUE };
    expect(active).toEqual(status);
    expect(inactive).toEqual(status);
  });

  it("ime_export_set_active_project: projectId は null / string 以外を拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "ime_export_set_active_project",
      { projectId: 42, expectedWorkspacePath: "/workspaces/a", mode: "auto" },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error).toContain(
        "invalid args `projectId` for command `ime_export_set_active_project`",
      );
    }
    expect(calls).toHaveLength(0);
  });

  it("ime_export_get_status: {mode} を写像し Status DTO を parse する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "ime_export_get_status",
      { mode: "auto" },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([{ method: "imeExportGetStatus", args: ["auto"] }]);
    expect(env).toEqual({ ok: true, value: IME_EXPORT_STATUS_VALUE });
  });

  it("ime_export_clear_all / remove_project: unit 返りは null（Tauri ワイヤ同形）", async () => {
    const { backend, calls } = fakeBackend();
    const clear = await dispatchInvoke(
      "ime_export_clear_all",
      {},
      { backend, shell: noShell },
    );
    const remove = await dispatchInvoke(
      "ime_export_remove_project",
      { projectId: "p1", expectedWorkspacePath: "/workspaces/a" },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([
      { method: "imeExportClearAll", args: [] },
      {
        method: "imeExportRemoveProject",
        args: ["p1", "/workspaces/a"],
      },
    ]);
    expect(clear).toEqual({ ok: true, value: null });
    expect(remove).toEqual({ ok: true, value: null });
  });

  it("trash_bin_create: {payload}（struct 内 camelCase）を素通しし作成行を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    // Tauri 実装（trash_bin.rs）は payload struct の中身を serde rename_all の
    // camelCase で受ける — アダプタはキー変換せずそのまま渡すことが契約。
    const payload = {
      id: "trash-request-1",
      projectId: "p1",
      kind: "text-fragment",
      subKind: "text-fragment",
      originSceneId: null,
      originCodexId: null,
      previewText: "消した文字屑",
      previewMeta: null,
      payload: '{"text":"…"}',
      charCount: 6,
      isInteresting: false,
      deletedAt: "2026-07-10T00:00:00.000Z",
    };
    const env = await dispatchInvoke(
      "trash_bin_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "trashBinCreate", args: [payload] }]);
    expect(env).toEqual({
      ok: true,
      value: { id: "t1", preview_text: "消した文字屑" },
    });
  });

  it("trash_bin_restore: request/session/project authority payload を素通しし結果を parse する", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "restore-request-1",
      sessionId: "session-1",
      projectId: "p1",
      itemId: "t1",
      boardIdOverride: null,
      dropX: null,
      dropY: null,
    };
    const env = await dispatchInvoke(
      "trash_bin_restore",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "trashBinRestore", args: [payload] }]);
    expect(env).toEqual({
      ok: true,
      value: { newId: "restored-scene:t1", brokenLinks: [] },
    });
  });

  it("trash_bin_restore: 版の上限の知らせには整合する総数と復元数だけを添える", async () => {
    const { backend } = fakeBackend();
    const limit = { kind: "versions", reason: "limit", count: 1 };
    const valid = { ...limit, versionCounts: { total: 3, restored: 2 } };
    const trashBinRestore = async () =>
      JSON.stringify({
        skippedLinks: [
          valid,
          { ...limit, versionCounts: { total: 1, restored: 2 } },
          { ...limit, versionCounts: { total: 3, restored: -1 } },
        ],
      });
    const payload = {
      requestId: "r",
      sessionId: "s",
      projectId: "p",
      itemId: "t",
    };
    expect(
      await dispatchInvoke(
        "trash_bin_restore",
        { payload },
        { backend: { ...backend, trashBinRestore }, shell: noShell },
      ),
    ).toEqual({ ok: true, value: { skippedLinks: [valid, limit, limit] } });
  });

  it("trash_bin_restore: payload 欠落は invalid args で backend を呼ばない", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "trash_bin_restore",
      {},
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("trash_bin_restore: authority identity欠落と非finite座標を拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const missingSession = await dispatchInvoke(
      "trash_bin_restore",
      {
        payload: {
          requestId: "restore-request-1",
          projectId: "p1",
          itemId: "t1",
        },
      },
      { backend, shell: noShell },
    );
    const invalidCoordinate = await dispatchInvoke(
      "trash_bin_restore",
      {
        payload: {
          requestId: "restore-request-1",
          sessionId: "session-1",
          projectId: "p1",
          itemId: "t1",
          dropX: Number.NaN,
        },
      },
      { backend, shell: noShell },
    );
    expect(missingSession.ok).toBe(false);
    expect(invalidCoordinate.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("trash_bin_list: {projectId, limit} → 位置引数、行配列を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "trash_bin_list",
      { projectId: "p1", limit: 50 },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "trashBinList", args: ["p1", 50] }]);
    expect(env).toEqual({
      ok: true,
      value: [{ id: "t1", preview_text: "消した文字屑" }],
    });
  });

  it("trash_bin_list: limit 省略 / null は Option<i64> の None（undefined）に落ちる", async () => {
    const { backend, calls } = fakeBackend();
    await dispatchInvoke(
      "trash_bin_list",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "trash_bin_list",
      { projectId: "p1", limit: null },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "trashBinList", args: ["p1", undefined] },
      { method: "trashBinList", args: ["p1", undefined] },
    ]);
  });

  it("trash_bin_delete / trash_bin_clear_all: unit 返りは null（Tauri ワイヤ同形）", async () => {
    const { backend, calls } = fakeBackend();
    const del = await dispatchInvoke(
      "trash_bin_delete",
      { id: "t1" },
      { backend, shell: noShell },
    );
    const clear = await dispatchInvoke(
      "trash_bin_clear_all",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "trashBinDelete", args: ["t1"] },
      { method: "trashBinClearAll", args: ["p1"] },
    ]);
    expect(del).toEqual({ ok: true, value: null });
    expect(clear).toEqual({ ok: true, value: null });
  });

  it("trash_bin_prune: camelCase キーを位置引数へ明示写像し残件数を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "trash_bin_prune",
      { projectId: "p1", retentionDays: 60, maxCount: 10000 },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "trashBinPrune", args: ["p1", 60, 10000] },
    ]);
    expect(env).toEqual({ ok: true, value: 42 });
  });

  it("trash_bin_prune: 数値キー欠落は invalid args エラー envelope（backend は呼ばれない）", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "trash_bin_prune",
      { projectId: "p1", retentionDays: "60", maxCount: 10000 },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error).toContain(
        "invalid args `retentionDays` for command `trash_bin_prune`",
      );
    }
    expect(calls).toHaveLength(0);
  });

  it("必須キー欠落は invalid args エラー envelope（backend は呼ばれない）", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "open_workspace",
      {},
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error).toContain(
        "invalid args `path` for command `open_workspace`",
      );
    }
    expect(calls).toHaveLength(0);
  });

  it("napi コマンド表が揃っている（Electron移行 + IME Phase 2）", () => {
    expect(Object.keys(NAPI_COMMANDS).sort()).toEqual([
      "abort_chat_stream",
      "abort_inline_ai_stream",
      "abort_post_effect_run",
      "activate_license",
      "agent_accept_prose_stage",
      "agent_apply_prose_stage",
      "agent_apply_undo_journal",
      "agent_chronicle_bulk_mutate",
      "agent_codex_create",
      "agent_codex_delete",
      "agent_codex_mutate",
      "agent_codex_update",
      "agent_discard_prose_stage",
      "agent_event_create",
      "agent_event_delete",
      "agent_event_relation_add",
      "agent_event_relation_remove",
      "agent_event_set_participants",
      "agent_event_update",
      "agent_foreshadow_create",
      "agent_foreshadow_update",
      "agent_propose_scene_body",
      "agent_revert_prose_stage",
      "agent_scene_event_link",
      "agent_scene_event_link_batch",
      "agent_scene_event_set_kind",
      "agent_scene_event_unlink",
      "agent_snippet_create",
      "agent_write_bundle",
      "ai_audit_append_batch",
      "ai_audit_read_snapshot",
      "ai_audit_verify",
      "ai_tree_dialog_apply",
      "ai_tree_plan_apply",
      "ai_tree_plan_undo",
      "author_declaration_summary",
      "author_memory_note_get",
      "author_memory_note_set",
      "author_memory_observations_clear",
      "author_memory_setting_set",
      "author_memory_settings_get",
      "authorship_replace_lane",
      "cancel_current_chat_input",
      "capture_current_chat_input",
      "chat_agent_ir_select",
      "chat_index_message",
      "chat_index_status",
      "chat_message_metadata_record",
      "chat_message_search",
      "chat_messages_delete",
      "chat_project_history_clear",
      "chat_reindex_all",
      "chat_session_delete",
      "chat_session_rename",
      "chronicle_ai_event_list",
      "chronicle_bulk_mutate",
      "chronicle_event_record_comparison",
      "chronicle_temporal_inputs_read",
      "codex_create",
      "codex_delete",
      "codex_index_entry",
      "codex_index_status",
      "codex_match_text",
      "codex_mutate",
      "codex_rebuild_matcher",
      "codex_reindex_all",
      "codex_relation_extraction_record_ids",
      "codex_rename_apply",
      "codex_rename_undo",
      "codex_semantic_search",
      "codex_state_history_list",
      "codex_update",
      "db_execute",
      "db_execute_batch",
      "deactivate_license",
      "editor_sticky_create",
      "editor_sticky_delete",
      "editor_sticky_list",
      "editor_sticky_update",
      "entity_tags_set",
      "event_create",
      "event_delete",
      "event_get_version",
      "event_participants_set",
      "event_relation_add",
      "event_relation_remove",
      "event_set_participants",
      "event_update",
      "events_index_entry",
      "events_index_status",
      "events_reindex_all",
      "events_semantic_search",
      "export_safe_mode_diagnostics",
      "extract_codex_candidates",
      "extract_codex_entity_seeds",
      "foreshadow_create",
      "foreshadow_delete",
      "foreshadow_get",
      "foreshadow_get_chapter_stats",
      "foreshadow_get_scene_context",
      "foreshadow_get_scene_info",
      "foreshadow_get_setup",
      "foreshadow_link_codex",
      "foreshadow_list_by_codex_entry",
      "foreshadow_list_linked_codex",
      "foreshadow_list_open_for_context",
      "foreshadow_list_with_labels",
      "foreshadow_load_anchors_for_scene",
      "foreshadow_resolve_orphan",
      "foreshadow_save_anchors_for_scene",
      "foreshadow_set_setup_strength",
      "foreshadow_setup_create_ai",
      "foreshadow_unlink_codex",
      "foreshadow_update",
      "foreshadow_update_setup",
      "fts_optimize",
      "fts_rebuild",
      "fts_rebuild_en",
      "fts_search",
      "get_ai_settings",
      "get_global_settings",
      "get_license_state",
      "get_narrative_backfill_status",
      "identity_correction_extraction_apply",
      "identity_correction_resolve_surfaces",
      "identity_correction_rule_create",
      "identity_correction_rule_reapply",
      "identity_correction_rule_retire",
      "identity_correction_rule_supersede",
      "identity_correction_rules_list",
      "ime_export_clear_all",
      "ime_export_get_status",
      "ime_export_refresh",
      "ime_export_remove_project",
      "ime_export_set_active_project",
      "impact_review_baseline_update_visibility",
      "import_web_editor_workspace",
      "integrity_check",
      "lint_ignore_copy",
      "lint_ignore_create",
      "lint_ignore_delete",
      "lint_ignore_list",
      "lint_ignore_list_scene",
      "lint_ignore_move",
      "lint_term_dictionary_delete",
      "lint_term_dictionary_insert",
      "lint_term_dictionary_list",
      "lint_term_dictionary_set_enabled",
      "lint_term_dictionary_update",
      "lint_text",
      "list_ai_models",
      "list_annotations_for_project",
      "list_annotations_for_scene",
      "list_backups",
      "list_post_effect_runs",
      "list_recovery_candidates",
      "list_scene_lens_for_project",
      "list_system_fonts",
      "map_write_bundle",
      "narrative_author_order_cancel",
      "narrative_author_order_create",
      "narrative_author_order_list",
      "narrative_extraction_append_decision",
      "narrative_extraction_append_human_decision",
      "narrative_extraction_append_revision",
      "narrative_extraction_apply_commit",
      "narrative_extraction_cancel_run",
      "narrative_extraction_capture_workspace_binding",
      "narrative_extraction_chronicle_bulk_approve",
      "narrative_extraction_claim_task",
      "narrative_extraction_codex_carryover_source",
      "narrative_extraction_create_human_derived_revision",
      "narrative_extraction_create_run",
      "narrative_extraction_discard_unreadable_d4_proposal",
      "narrative_extraction_fail_task",
      "narrative_extraction_finish_task",
      "narrative_extraction_get_commit_status",
      "narrative_extraction_get_run",
      "narrative_extraction_get_run_review_bundle",
      "narrative_extraction_is_run_resumable_for_review",
      "narrative_extraction_list_chronicle_task_resume_candidates",
      "narrative_extraction_list_redecidable_proposals",
      "narrative_extraction_list_resumable_runs",
      "narrative_extraction_list_scene_proposals",
      "narrative_extraction_prepare_commit",
      "narrative_extraction_reapprove_applied_proposals",
      "narrative_extraction_redo_commit",
      "narrative_extraction_resolve_codex_catalog_revision",
      "narrative_extraction_revise_and_decide",
      "narrative_extraction_revise_and_decide_as_human",
      "narrative_extraction_save_proposal_set",
      "narrative_extraction_set_human_field_lock",
      "narrative_extraction_undo_commit",
      "narrative_maintenance_attention_clear",
      "narrative_maintenance_attention_set",
      "narrative_maintenance_health_summary",
      "narrative_maintenance_inbox_list",
      "narrative_maintenance_stale_proposal_count",
      "narrative_maintenance_stale_proposal_scenes",
      "narrative_runtime_policy_get",
      "narrative_runtime_policy_set",
      "narrative_scene_body_declaration_declare",
      "narrative_scene_body_declaration_revoke",
      "narrative_scene_body_declaration_state",
      "narrative_scene_scope_read",
      "narrative_scene_scope_registry_update",
      "narrative_scene_scope_update",
      "narrative_scope_project_default_read",
      "narrative_scope_project_default_update",
      "narrative_structure_health_decide",
      "narrative_structure_health_detail",
      "narrative_structure_health_list",
      "nir1_change_review_read",
      "nir1_entity_relation_approved_codex_filter",
      "nir1_entity_relation_bulk_review_list",
      "nir1_entity_relation_revision_create",
      "nir1_entity_relation_revision_prepare",
      "nir1_entity_relation_revision_read",
      "nir1_entity_relation_revision_read_current",
      "nir1_entity_relation_revision_restore",
      "nir1_evidence_qualify",
      "nir1_local_conversation_create",
      "nir1_local_conversation_list",
      "nir1_local_conversation_read",
      "nir1_local_generation_cancel",
      "nir1_local_generation_continue",
      "nir1_local_generation_start",
      "nir1_pack_context",
      "open_workspace",
      "plot_thread_branch_create",
      "plot_thread_branch_delete",
      "plot_thread_branch_update",
      "plot_thread_create",
      "plot_thread_delete",
      "plot_thread_delete_snapshot",
      "plot_thread_link_create",
      "plot_thread_link_delete",
      "plot_thread_link_update",
      "plot_thread_list",
      "plot_thread_list_links",
      "plot_thread_move_marker_bundle",
      "plot_thread_plan_attach",
      "plot_thread_plan_create",
      "plot_thread_plan_delete",
      "plot_thread_plan_delete_snapshot",
      "plot_thread_plan_detach",
      "plot_thread_plan_list",
      "plot_thread_plan_restore_snapshot",
      "plot_thread_plan_update",
      "plot_thread_restore_snapshot",
      "plot_thread_update",
      "project_calendar_upsert",
      "project_create",
      "project_delete",
      "project_patch",
      "project_snapshot_apply_restore",
      "project_snapshot_create",
      "project_snapshot_delete",
      "project_snapshot_restore_context",
      "quarantine_live_database",
      "rebuild_narrative_derived_state",
      "related_scenes_begin",
      "related_scenes_continue",
      "related_scenes_graph_continue",
      "related_scenes_release",
      "repair_integrity",
      "repair_narrative_dependency_declarations",
      "reply_to_annotation",
      "restore_backup",
      "restore_recovery_candidate",
      "retire_current_chat_input",
      "retry_narrative_legacy_backfill",
      "revalidate_license",
      "revision_create",
      "revision_prune",
      "revision_scene_restore",
      "runtime_performance_seed",
      "save_ai_settings",
      "save_global_settings",
      "save_post_effect_annotations",
      "save_scene_body_bundle",
      "scan_staging_project_create",
      "scan_staging_project_publish",
      "scene_event_link",
      "scene_event_link_batch",
      "scene_event_unlink",
      "seed_sample_workspace",
      "segment_bunsetsu",
      "semantic_cancel_background",
      "semantic_chunk_context",
      "semantic_debug_dump",
      "semantic_download_model",
      "semantic_index_scene",
      "semantic_index_status",
      "semantic_reindex_all",
      "semantic_reranker_shadow_score",
      "semantic_search",
      "send_agent_message",
      "send_chat_message",
      "send_chat_message_stream",
      "send_inline_ai_stream",
      "snippet_create",
      "snippet_delete",
      "snippet_update",
      "start_post_effect_run",
      "start_post_effect_run_multi",
      "temporal_scene_patch",
      "test_ai_connection",
      "timelapse_append_batch",
      "timelapse_body_baselines_append",
      "timelapse_enabled_set",
      "timelapse_genesis_baselines_append",
      "timelapse_history_purge",
      "timelapse_layout_snapshot_record",
      "trash_bin_clear_all",
      "trash_bin_create",
      "trash_bin_delete",
      "trash_bin_list",
      "trash_bin_prune",
      "trash_bin_restore",
      "tree_node_create",
      "tree_node_delete",
      "tree_node_patch",
      "update_annotation_status",
      "vacuum_database",
      "validate_workspace_path",
      "verify_narrative_dependency_graph",
      "verify_recovery_candidate",
    ]);
  });

  describe("Gate C2 Run Kind Policy commands", () => {
    it("verify_narrative_dependency_graph: projectId だけの payload を native adapter へ渡す", async () => {
      const verifyNarrativeDependencyGraph = vi
        .fn()
        .mockResolvedValue(
          '{"runId":"run-verify-1","semanticEpochId":"epoch-1","reportDigest":"sha256:report","report":{"totalEdges":2,"edgeIdsWithMissingSource":[],"duplicateEdgeKeys":[],"edgeIdsWithCrossProjectConsumer":[],"edgeIdsWithMalformedKeys":[],"edgeStateIdsOutsideCurrentEpoch":[],"findingObservationIdsOutsideCurrentEpoch":[],"duplicateEdgeIdsToDeactivate":[]}}',
        ) as never;
      const { backend } = fakeBackend({ verifyNarrativeDependencyGraph });
      const payload = { projectId: "project-1" };
      const env = await dispatchInvoke(
        "verify_narrative_dependency_graph",
        { payload },
        { backend, shell: noShell },
      );
      expect(verifyNarrativeDependencyGraph).toHaveBeenCalledWith(payload);
      // Verify now runs under a real Run so `dependency-repair` can prove
      // which Verify result its sealed plan came from -- the report is
      // nested under the Run identity rather than being the whole response.
      expect(env).toMatchObject({
        ok: true,
        value: {
          runId: "run-verify-1",
          reportDigest: "sha256:report",
          report: { totalEdges: 2 },
        },
      });
    });

    it("verify_narrative_dependency_graph は malformed payload と backend skew を明示拒否する", async () => {
      const { backend, calls } = fakeBackend();
      for (const payload of [null, [], "payload", {}, { projectId: "" }]) {
        const result = await dispatchInvoke(
          "verify_narrative_dependency_graph",
          { payload },
          { backend, shell: noShell },
        );
        expect(result.ok).toBe(false);
      }
      expect(calls).toHaveLength(0);

      const unavailable = await dispatchInvoke(
        "verify_narrative_dependency_graph",
        { payload: { projectId: "project-1" } },
        { backend: null, shell: noShell },
      );
      expect(unavailable).toMatchObject({
        ok: false,
        error: `${IPC_BACKEND_UNAVAILABLE_MARKER} verify_narrative_dependency_graph`,
      });

      const missingMethod = await dispatchInvoke(
        "verify_narrative_dependency_graph",
        { payload: { projectId: "project-1" } },
        {
          backend: { ...backend, verifyNarrativeDependencyGraph: undefined },
          shell: noShell,
        },
      );
      expect(missingMethod).toMatchObject({
        ok: false,
        error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method verifyNarrativeDependencyGraph`,
      });
    });

    it("rebuild_narrative_derived_state: projectId だけの payload を native adapter へ渡す", async () => {
      const rebuildNarrativeDerivedState = vi
        .fn()
        .mockResolvedValue(
          '{"outcome":"ran","runId":"run-1","consumersEvaluated":1,"edgesEvaluated":3}',
        ) as never;
      const { backend } = fakeBackend({ rebuildNarrativeDerivedState });
      const payload = { projectId: "project-1" };
      const env = await dispatchInvoke(
        "rebuild_narrative_derived_state",
        { payload },
        { backend, shell: noShell },
      );
      expect(rebuildNarrativeDerivedState).toHaveBeenCalledWith(payload);
      expect(env).toMatchObject({
        ok: true,
        value: { outcome: "ran", runId: "run-1" },
      });
    });

    it("rebuild_narrative_derived_state は malformed payload と backend skew を明示拒否する", async () => {
      const { backend } = fakeBackend();
      const invalid = await dispatchInvoke(
        "rebuild_narrative_derived_state",
        { payload: { projectId: "" } },
        { backend, shell: noShell },
      );
      expect(invalid.ok).toBe(false);

      const unavailable = await dispatchInvoke(
        "rebuild_narrative_derived_state",
        { payload: { projectId: "project-1" } },
        { backend: null, shell: noShell },
      );
      expect(unavailable).toMatchObject({
        ok: false,
        error: `${IPC_BACKEND_UNAVAILABLE_MARKER} rebuild_narrative_derived_state`,
      });
    });

    it("get_narrative_backfill_status: projectId だけの payload を native adapter へ渡す", async () => {
      const getNarrativeBackfillStatus = vi
        .fn()
        .mockResolvedValue(
          '{"runId":"run-1","status":"completed","createdAt":"2026-08-15T00:00:00.000Z","startedAt":"2026-08-15T00:00:00.000Z","completedAt":"2026-08-15T00:01:00.000Z"}',
        ) as never;
      const { backend } = fakeBackend({ getNarrativeBackfillStatus });
      const payload = { projectId: "project-1" };
      const env = await dispatchInvoke(
        "get_narrative_backfill_status",
        { payload },
        { backend, shell: noShell },
      );
      expect(getNarrativeBackfillStatus).toHaveBeenCalledWith(payload);
      expect(env).toMatchObject({ ok: true, value: { status: "completed" } });
    });

    it("get_narrative_backfill_status は null（未実行）を素通しする", async () => {
      const { backend } = fakeBackend({
        getNarrativeBackfillStatus: vi.fn().mockResolvedValue("null") as never,
      });
      const env = await dispatchInvoke(
        "get_narrative_backfill_status",
        { payload: { projectId: "project-1" } },
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: null });
    });

    it("retry_narrative_legacy_backfill: projectId だけの payload を native adapter へ渡す", async () => {
      const retryNarrativeLegacyBackfill = vi
        .fn()
        .mockResolvedValue('{"outcome":"alreadyRun","runId":"run-1"}') as never;
      const { backend } = fakeBackend({ retryNarrativeLegacyBackfill });
      const payload = { projectId: "project-1" };
      const env = await dispatchInvoke(
        "retry_narrative_legacy_backfill",
        { payload },
        { backend, shell: noShell },
      );
      expect(retryNarrativeLegacyBackfill).toHaveBeenCalledWith(payload);
      expect(env).toMatchObject({
        ok: true,
        value: { outcome: "alreadyRun" },
      });
    });

    it("retry_narrative_legacy_backfill は backend 不在を明示拒否する", async () => {
      const unavailable = await dispatchInvoke(
        "retry_narrative_legacy_backfill",
        { payload: { projectId: "project-1" } },
        { backend: null, shell: noShell },
      );
      expect(unavailable).toMatchObject({
        ok: false,
        error: `${IPC_BACKEND_UNAVAILABLE_MARKER} retry_narrative_legacy_backfill`,
      });
    });

    it("repair_narrative_dependency_declarations: apply 省略時は requestId/actorId 付き preview payload を渡す", async () => {
      const repairNarrativeDependencyDeclarations = vi
        .fn()
        .mockResolvedValue(
          '{"mode":"preview","plan":{"verifyRunId":"verify-1","semanticEpochId":"epoch-1","edgeIdsToDeactivate":[],"digest":"sha256:abc"}}',
        ) as never;
      const { backend } = fakeBackend({
        repairNarrativeDependencyDeclarations,
      });
      const env = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: REPAIR_DEPENDENCY_PREVIEW_PAYLOAD },
        { backend, shell: noShell },
      );
      expect(repairNarrativeDependencyDeclarations).toHaveBeenCalledWith(
        REPAIR_DEPENDENCY_PREVIEW_PAYLOAD,
      );
      expect(env).toMatchObject({ ok: true, value: { mode: "preview" } });
    });

    it("repair_narrative_dependency_declarations は requestId/actorId を preview でも必須とする", async () => {
      const repairNarrativeDependencyDeclarations = vi
        .fn()
        .mockResolvedValue('{"mode":"preview","plan":null}') as never;
      const { backend } = fakeBackend({
        repairNarrativeDependencyDeclarations,
      });
      const valid = REPAIR_DEPENDENCY_PREVIEW_PAYLOAD;
      const invalidPayloads: unknown[] = [
        null,
        [],
        "payload",
        {},
        omitKey(valid, "requestId"),
        omitKey(valid, "actorId"),
        omitKey(valid, "projectId"),
        omitKey(valid, "verifyRunId"),
        { ...valid, requestId: "" },
        { ...valid, requestId: 1 },
        { ...valid, requestId: null },
        { ...valid, requestId: {} },
        { ...valid, actorId: "" },
        { ...valid, actorId: 42 },
        { ...valid, actorId: null },
        { ...valid, actorId: [] },
        { ...valid, extra: true },
      ];

      for (const payload of invalidPayloads) {
        const result = await dispatchInvoke(
          "repair_narrative_dependency_declarations",
          { payload },
          { backend, shell: noShell },
        );
        expect(result.ok).toBe(false);
      }
      expect(repairNarrativeDependencyDeclarations).not.toHaveBeenCalled();

      const missingRequestId = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: omitKey(valid, "requestId") },
        { backend, shell: noShell },
      );
      expect(missingRequestId).toMatchObject({
        ok: false,
        error:
          "invalid args `requestId` for command `repair_narrative_dependency_declarations`: expected a string",
      });

      const emptyActorId = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: { ...valid, actorId: "" } },
        { backend, shell: noShell },
      );
      expect(emptyActorId).toMatchObject({
        ok: false,
        error:
          "invalid args `actorId` for command `repair_narrative_dependency_declarations`: expected a non-empty string",
      });

      const unknownField = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: { ...valid, setBy: "actor-1" } },
        { backend, shell: noShell },
      );
      expect(unknownField).toMatchObject({
        ok: false,
        error:
          "invalid args `setBy` for command `repair_narrative_dependency_declarations`: unknown field",
      });
    });

    it("repair_narrative_dependency_declarations: apply=true には planDigest/leaseOwner を必須とする", async () => {
      const repairNarrativeDependencyDeclarations = vi
        .fn()
        .mockResolvedValue('{"mode":"applied","outcome":null}') as never;
      const { backend } = fakeBackend({
        repairNarrativeDependencyDeclarations,
      });
      const base = REPAIR_DEPENDENCY_PREVIEW_PAYLOAD;
      const missingBoth = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: { ...base, apply: true } },
        { backend, shell: noShell },
      );
      expect(missingBoth.ok).toBe(false);

      const missingLeaseOwner = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        {
          payload: { ...base, apply: true, planDigest: "sha256:abc" },
        },
        { backend, shell: noShell },
      );
      expect(missingLeaseOwner.ok).toBe(false);

      const missingIdentity = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: omitKey(REPAIR_DEPENDENCY_APPLY_PAYLOAD, "actorId") },
        { backend, shell: noShell },
      );
      expect(missingIdentity.ok).toBe(false);
      expect(repairNarrativeDependencyDeclarations).not.toHaveBeenCalled();
    });

    it("repair_narrative_dependency_declarations: apply=true で planDigest/leaseOwner が揃っていれば実行する", async () => {
      const repairNarrativeDependencyDeclarations = vi
        .fn()
        .mockResolvedValue(
          '{"mode":"applied","outcome":{"edgesDeactivated":1,"backupArtifactPath":"/tmp/backup.db"}}',
        ) as never;
      const { backend } = fakeBackend({
        repairNarrativeDependencyDeclarations,
      });
      const env = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: REPAIR_DEPENDENCY_APPLY_PAYLOAD },
        { backend, shell: noShell },
      );
      expect(repairNarrativeDependencyDeclarations).toHaveBeenCalledWith(
        REPAIR_DEPENDENCY_APPLY_PAYLOAD,
      );
      expect(env).toMatchObject({ ok: true, value: { mode: "applied" } });
    });

    it("repair_narrative_dependency_declarations: 同じ requestId の再送も native へそのまま渡す（idempotent replay は native 側の判定）", async () => {
      const repairNarrativeDependencyDeclarations = vi
        .fn()
        .mockResolvedValue(
          '{"mode":"applied","outcome":{"edgesDeactivated":1,"backupArtifactPath":"/tmp/backup.db"}}',
        ) as never;
      const { backend } = fakeBackend({
        repairNarrativeDependencyDeclarations,
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const env = await dispatchInvoke(
          "repair_narrative_dependency_declarations",
          { payload: REPAIR_DEPENDENCY_APPLY_PAYLOAD },
          { backend, shell: noShell },
        );
        expect(env).toMatchObject({ ok: true, value: { mode: "applied" } });
      }
      expect(repairNarrativeDependencyDeclarations).toHaveBeenCalledTimes(2);
      expect(repairNarrativeDependencyDeclarations).toHaveBeenNthCalledWith(
        2,
        REPAIR_DEPENDENCY_APPLY_PAYLOAD,
      );
    });

    it("repair_narrative_dependency_declarations はドメインエラーマーカーをそのまま伝播する", async () => {
      const { backend } = fakeBackend({
        repairNarrativeDependencyDeclarations: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "NEX_REPAIR_EPOCH_MISMATCH: sealed plan's Semantic Epoch is no longer current",
            ),
          ) as never,
      });
      const env = await dispatchInvoke(
        "repair_narrative_dependency_declarations",
        { payload: REPAIR_DEPENDENCY_APPLY_PAYLOAD },
        { backend, shell: noShell },
      );
      expect(env).toMatchObject({
        ok: false,
        error:
          "NEX_REPAIR_EPOCH_MISMATCH: sealed plan's Semantic Epoch is no longer current",
      });
    });
  });

  describe("Semantic reranker shadow score command", () => {
    const args = {
      requestId: "request-1",
      expectedWorkspacePath: "/workspace/project-1",
      projectId: "project-1",
      auditPathId: "semantic_reranker_shadow",
      language: "ja",
      userMessage: "灯台の約束",
      sceneTail: "海霧の向こうで鐘が鳴った。",
      candidates: [
        {
          candidateId: "scene-a:0:10",
          text: "灯台の鐘を聞いた。",
        },
      ],
    };

    it("validated top-30 pair requestをnative位置引数へ写像してJSONをparseする", async () => {
      const method = vi.fn().mockResolvedValue(
        JSON.stringify({
          schemaVersion: 1,
          scores: [{ candidateId: "scene-a:0:10", score: 1.25 }],
        }),
      );
      const { backend } = fakeBackend({
        semanticRerankerShadowScore: method,
      });

      const env = await dispatchInvoke("semantic_reranker_shadow_score", args, {
        backend,
        shell: noShell,
      });

      expect(env).toMatchObject({
        ok: true,
        value: {
          schemaVersion: 1,
          scores: [{ candidateId: "scene-a:0:10", score: 1.25 }],
        },
      });
      expect(method).toHaveBeenCalledExactlyOnceWith(args);
    });

    it.each([
      { ...args, language: "fr" },
      { ...args, auditPathId: "semantic_unknown" },
      { ...args, userMessage: "", sceneTail: "" },
      { ...args, candidates: [] },
      {
        ...args,
        candidates: Array.from({ length: 31 }, (_, index) => ({
          candidateId: `scene-${index}:0:10`,
          text: "candidate",
        })),
      },
      {
        ...args,
        candidates: [{ candidateId: "scene-a:0:10", text: "" }],
      },
    ])("invalid requestをnativeへ渡さない: %#", async (invalidArgs) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        semanticRerankerShadowScore: method,
      });

      const env = await dispatchInvoke(
        "semantic_reranker_shadow_score",
        invalidArgs,
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    });
  });

  describe("maintenance health summary", () => {
    it("passes only projectId to native and parses the response", async () => {
      const summary = {
        proposalsChecked: 2,
        proposalsStale: 1,
        staleBreakdown: {
          stale: 1,
          "source-missing": 0,
          "anchor-mismatch": 0,
          "read-set-drift": 0,
          unknown: 0,
        },
        maintenanceStopped: 3,
        unrecognized: 0,
      };
      const method = vi.fn().mockResolvedValue(JSON.stringify(summary));
      const { backend } = fakeBackend({
        narrativeMaintenanceHealthSummary: method,
      });
      const env = await dispatchInvoke(
        "narrative_maintenance_health_summary",
        { payload: { projectId: "project-1" } },
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: summary });
      expect(method).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1",
      });
    });

    it.each([
      {},
      { payload: {} },
      { payload: { projectId: "" } },
      { payload: { projectId: 7 } },
      { payload: { projectId: "p", extra: true } },
    ])("rejects invalid args before native call: %j", async (args) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        narrativeMaintenanceHealthSummary: method,
      });
      const env = await dispatchInvoke(
        "narrative_maintenance_health_summary",
        args,
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    });

    it("returns backend unavailable for an older native binding", async () => {
      const { backend } = fakeBackend();
      delete (backend as Partial<NapiBackendLike>)
        .narrativeMaintenanceHealthSummary;
      const env = await dispatchInvoke(
        "narrative_maintenance_health_summary",
        { payload: { projectId: "p" } },
        { backend, shell: noShell },
      );
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "native method narrativeMaintenanceHealthSummary",
        ),
      });
    });
  });

  describe("maintenance stale proposal count", () => {
    it("projectId を渡し count を parse する", async () => {
      const method = vi.fn().mockResolvedValue('{"count":7}');
      const { backend } = fakeBackend({
        narrativeMaintenanceStaleProposalCount: method,
      });
      const env = await dispatchInvoke(
        "narrative_maintenance_stale_proposal_count",
        { payload: { projectId: "project-1" } },
        { backend, shell: noShell },
      );
      expect(env).toEqual({ ok: true, value: { count: 7 } });
      expect(method).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1",
      });
    });

    it.each([
      {},
      { payload: {} },
      { payload: { projectId: "" } },
      { payload: { projectId: 7 } },
    ])("不正な projectId は native 呼出し前に拒否する: %j", async (args) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        narrativeMaintenanceStaleProposalCount: method,
      });
      const env = await dispatchInvoke(
        "narrative_maintenance_stale_proposal_count",
        args,
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    });

    it("旧 native binding では backend unavailable を返す", async () => {
      const { backend } = fakeBackend();
      delete (backend as Partial<NapiBackendLike>)
        .narrativeMaintenanceStaleProposalCount;
      const env = await dispatchInvoke(
        "narrative_maintenance_stale_proposal_count",
        { payload: { projectId: "project-1" } },
        { backend, shell: noShell },
      );
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "native method narrativeMaintenanceStaleProposalCount",
        ),
      });
    });
  });

  describe("maintenance stale proposal scenes", () => {
    it("passes the bounded page arguments to native and parses the response", async () => {
      const method = vi
        .fn()
        .mockResolvedValue('{"scenes":[],"withoutSceneCount":2}');
      const { backend } = fakeBackend({
        narrativeMaintenanceStaleProposalScenes: method,
      });
      const env = await dispatchInvoke(
        "narrative_maintenance_stale_proposal_scenes",
        {
          payload: {
            projectId: "project-1",
            cursor: "scene-100",
            limit: 201,
          },
        },
        { backend, shell: noShell },
      );
      expect(env).toEqual({
        ok: true,
        value: { scenes: [], withoutSceneCount: 2 },
      });
      expect(method).toHaveBeenCalledExactlyOnceWith({
        projectId: "project-1",
        cursor: "scene-100",
        limit: 201,
      });
    });

    it.each([
      {},
      { payload: {} },
      { payload: { projectId: "" } },
      { payload: { projectId: 7 } },
      { payload: { projectId: "p", cursor: "" } },
      { payload: { projectId: "p", cursor: " " } },
      { payload: { projectId: "p", cursor: "x".repeat(257) } },
      { payload: { projectId: "p", limit: 0 } },
      { payload: { projectId: "p", limit: -1 } },
      { payload: { projectId: "p", limit: 1.5 } },
      { payload: { projectId: "p", limit: "10" } },
      { payload: { projectId: "p", extra: true } },
    ])("rejects invalid args before native call: %j", async (args) => {
      const method = vi.fn();
      const { backend } = fakeBackend({
        narrativeMaintenanceStaleProposalScenes: method,
      });
      const env = await dispatchInvoke(
        "narrative_maintenance_stale_proposal_scenes",
        args,
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(false);
      expect(method).not.toHaveBeenCalled();
    });

    it("accepts a cursor at the UTF-8 byte limit", async () => {
      const method = vi
        .fn()
        .mockResolvedValue('{"scenes":[],"withoutSceneCount":0}');
      const { backend } = fakeBackend({
        narrativeMaintenanceStaleProposalScenes: method,
      });
      const cursor = "x".repeat(256);
      const env = await dispatchInvoke(
        "narrative_maintenance_stale_proposal_scenes",
        { payload: { projectId: "p", cursor } },
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(true);
      expect(method).toHaveBeenCalledExactlyOnceWith({
        projectId: "p",
        cursor,
      });
    });

    it("returns backend unavailable for an older native binding", async () => {
      const { backend } = fakeBackend();
      delete (backend as Partial<NapiBackendLike>)
        .narrativeMaintenanceStaleProposalScenes;
      const env = await dispatchInvoke(
        "narrative_maintenance_stale_proposal_scenes",
        { payload: { projectId: "p" } },
        { backend, shell: noShell },
      );
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          "native method narrativeMaintenanceStaleProposalScenes",
        ),
      });
    });
  });

  describe("License Phase 3e コマンド", () => {
    const commandCases = [
      ["get_license_state", "getLicenseState", {}],
      ["activate_license", "activateLicense", { key: "GRIM-KEY-1234" }],
      ["revalidate_license", "revalidateLicense", {}],
      ["deactivate_license", "deactivateLicense", {}],
    ] as const;

    it("get_license_stateをmain-TS shell commandとして登録しない", () => {
      expect(SHELL_COMMAND_NAMES).not.toContain("get_license_state");
    });

    it("get_license_stateは引数なしでnativeを呼び、JSON DTOをparseする", async () => {
      const { backend, methods } = fakeLicenseBackend();

      const env = await dispatchInvoke(
        "get_license_state",
        {},
        {
          backend,
          shell: noShell,
        },
      );

      expect(env).toEqual({ ok: true, value: LICENSED_LICENSE_STATE });
      expect(methods.getLicenseState).toHaveBeenCalledExactlyOnceWith();
    });

    it("activate_licenseはkeyを位置引数へ写像し、JSON DTOをparseする", async () => {
      const { backend, methods } = fakeLicenseBackend();

      const env = await dispatchInvoke(
        "activate_license",
        { key: "GRIM-KEY-1234" },
        { backend, shell: noShell },
      );

      expect(env).toEqual({ ok: true, value: LICENSED_LICENSE_STATE });
      expect(methods.activateLicense).toHaveBeenCalledExactlyOnceWith(
        "GRIM-KEY-1234",
      );
    });

    it.each([
      ["revalidate_license", "revalidateLicense", LICENSED_LICENSE_STATE],
      ["deactivate_license", "deactivateLicense", TRIAL_LICENSE_STATE],
    ] as const)(
      "%sはbackendへ引数を渡さず、JSON DTOをparseする",
      async (cmd, methodName, expectedState) => {
        const { backend, methods } = fakeLicenseBackend();

        const env = await dispatchInvoke(
          cmd,
          { ignoredExtraArg: true },
          { backend, shell: noShell },
        );

        expect(env).toEqual({ ok: true, value: expectedState });
        expect(methods[methodName]).toHaveBeenCalledExactlyOnceWith();
      },
    );

    it.each([
      ["activate_license", { key: "GRIM-KEY-1234" }, LICENSED_LICENSE_STATE],
      ["revalidate_license", {}, LICENSED_LICENSE_STATE],
      ["deactivate_license", {}, TRIAL_LICENSE_STATE],
    ] as const)(
      "%s成功時は返却DTOをlicense:state_changedとして全窓broadcastへ渡す",
      async (cmd, args, expectedState) => {
        const { backend } = fakeLicenseBackend();
        const broadcast = vi.fn();

        const env = await dispatchInvoke(cmd, args, {
          backend,
          shell: noShell,
          broadcast,
        });

        expect(env).toEqual({ ok: true, value: expectedState });
        expect(broadcast).toHaveBeenCalledExactlyOnceWith(
          "license:state_changed",
          expectedState,
        );
      },
    );

    it("get_license_stateはreadだけなのでbroadcastしない", async () => {
      const { backend } = fakeLicenseBackend();
      const broadcast = vi.fn();

      await dispatchInvoke(
        "get_license_state",
        {},
        {
          backend,
          shell: noShell,
          broadcast,
        },
      );

      expect(broadcast).not.toHaveBeenCalled();
    });

    it("全窓broadcast失敗は成功済みlicense mutationをinvoke失敗へ反転しない", async () => {
      const { backend } = fakeLicenseBackend();
      const broadcast = vi.fn(() => {
        throw new Error("SECRET_NOVEL_SENTINEL");
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const env = await dispatchInvoke(
        "activate_license",
        { key: "GRIM-KEY-1234" },
        { backend, shell: noShell, broadcast },
      );

      expect(env).toEqual({ ok: true, value: LICENSED_LICENSE_STATE });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("license:state_changed broadcast failed"),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(
        "SECRET_NOVEL_SENTINEL",
      );
      warn.mockRestore();
    });

    it("手動revalidate失敗時も現在DTOをbroadcastして全窓のstaleConfirmedを同期する", async () => {
      const { backend, methods } = fakeLicenseBackend();
      methods.revalidateLicense.mockRejectedValueOnce(
        new Error("Polar unavailable"),
      );
      methods.getLicenseState.mockResolvedValueOnce(
        JSON.stringify(STALE_LICENSE_STATE),
      );
      const broadcast = vi.fn();

      const env = await dispatchInvoke(
        "revalidate_license",
        {},
        {
          backend,
          shell: noShell,
          broadcast,
        },
      );

      expect(env).toEqual({ ok: false, error: "Polar unavailable" });
      expect(methods.getLicenseState).toHaveBeenCalledExactlyOnceWith();
      expect(broadcast).toHaveBeenCalledExactlyOnceWith(
        "license:state_changed",
        STALE_LICENSE_STATE,
      );
    });

    it.each([{}, { key: null }, { key: 42 }, { key: [] }])(
      "activate_licenseは必須keyがstringでなければnative呼出し前に拒否する: %j",
      async (args) => {
        const { backend, methods } = fakeLicenseBackend();

        const env = await dispatchInvoke("activate_license", args, {
          backend,
          shell: noShell,
        });

        expect(env.ok).toBe(false);
        if (!env.ok) {
          expect(env.error).toContain(
            "invalid args `key` for command `activate_license`",
          );
        }
        expect(methods.activateLicense).not.toHaveBeenCalled();
      },
    );

    it.each(commandCases)(
      "%sは旧native bindingで%sが無ければ明示的なbackend unavailableを返す",
      async (cmd, methodName, args) => {
        const { backend } = fakeBackend();

        const env = await dispatchInvoke(cmd, args, {
          backend,
          shell: noShell,
        });

        expect(env).toMatchObject({
          ok: false,
          error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method ${methodName}`,
        });
      },
    );

    it.each(commandCases)(
      "%sはbackend自体がnullならcommand単位のbackend unavailableを返す",
      async (cmd, _methodName, args) => {
        const env = await dispatchInvoke(cmd, args, {
          backend: null,
          shell: noShell,
        });

        expect(env).toMatchObject({
          ok: false,
          error: `${IPC_BACKEND_UNAVAILABLE_MARKER} ${cmd}`,
        });
      },
    );
  });

  it("codex_rebuild_matcher は {entries} を素通しし照合器の鍵を返す", async () => {
    const { backend, calls } = fakeBackend();
    const entries = [
      {
        id: "c1",
        name: "太郎",
        entryType: "character",
        aliases: [],
        excludedAliases: [],
      },
    ];
    const env = await dispatchInvoke(
      "codex_rebuild_matcher",
      { entries },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: "m1" });
    expect(calls).toEqual([{ method: "codexRebuildMatcher", args: [entries] }]);
  });

  it("codex_match_text は鍵の無い呼び出しを native へ渡さない", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "codex_match_text",
      { text: "太郎は走った", excludeEntryIds: [] },
      { backend, shell: noShell },
    );
    expect(env).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it("codex_match_text は text + excludeEntryIds を写像し matches を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "codex_match_text",
      { text: "太郎は走った", excludeEntryIds: ["c2"], matcherKey: "m1" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: true,
      value: [
        {
          entryId: "c1",
          entryName: "太郎",
          entryType: "character",
          from: 0,
          to: 2,
        },
      ],
    });
    expect(calls).toEqual([
      { method: "codexMatchText", args: ["太郎は走った", ["c2"], "m1"] },
    ]);
  });

  const stateHistoryArgs = (overrides: Record<string, unknown> = {}) => ({
    projectId: "p1",
    entryId: "c1",
    includeDeleted: false,
    limit: 10,
    cursor: null,
    ...overrides,
  });

  it("codex_state_history_list は正しい引数を写像し、戻りを parse して返す（DR-M3-68）", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "codex_state_history_list",
      stateHistoryArgs({ limit: 100, cursor: "a".repeat(4096) }),
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: { items: [], nextCursor: null } });
    expect(calls).toEqual([
      {
        method: "codexStateHistoryList",
        args: ["p1", "c1", false, 100, "a".repeat(4096)],
      },
    ]);
  });

  it("codex_state_history_list は limit・cursor・includeDeleted の不正を native へ渡さず拒否する（丸めない）", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["limit 0", { limit: 0 }],
      ["limit 101", { limit: 101 }],
      ["limit 1.5", { limit: 1.5 }],
      ['limit "5"', { limit: "5" }],
      ["limit null", { limit: null }],
      ["limit missing", { limit: undefined }],
      ["cursor 4097 bytes", { cursor: "a".repeat(4097) }],
      ["cursor 4098 bytes (multibyte)", { cursor: "あ".repeat(1366) }],
      ["cursor number", { cursor: 5 }],
      ["cursor missing", { cursor: undefined }],
      ['includeDeleted "false"', { includeDeleted: "false" }],
      ["includeDeleted missing", { includeDeleted: undefined }],
    ];
    for (const [label, overrides] of cases) {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "codex_state_history_list",
        stateHistoryArgs(overrides),
        { backend, shell: noShell },
      );
      expect(env, label).toMatchObject({ ok: false });
      expect(calls, label).toEqual([]);
    }
  });

  it("codex_state_history_list の id は valid_state_id と同じ入力で同じ結果になる（DR-M3-68）", async () => {
    const accepted = ["a", "a b", "​", "a".repeat(256), "あ".repeat(85)];
    const rejected = [
      "",
      " a",
      "a ",
      "a\u0001",
      "あ".repeat(86),
      "a".repeat(257),
      "　a",
      "a　",
      "\ud800",
    ];
    for (const id of [...accepted, ...rejected]) {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "codex_state_history_list",
        stateHistoryArgs({ projectId: id, entryId: id }),
        { backend, shell: noShell },
      );
      const label = JSON.stringify(id);
      if (accepted.includes(id)) {
        expect(env, label).toMatchObject({ ok: true });
        expect(calls, label).toHaveLength(1);
      } else {
        expect(env, label).toMatchObject({ ok: false });
        expect(calls, label).toEqual([]);
      }
    }
  });

  it("codex_state_history_list は契約の空白の全 26 符号位置を、単独・先頭・末尾で拒否する（src の一覧と突き合わせる）", async () => {
    for (const codePoint of CONTRACT_WHITESPACE_CODE_POINTS) {
      const whitespace = String.fromCodePoint(codePoint);
      const label = `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
      for (const id of [whitespace, `${whitespace}c`, `c${whitespace}`]) {
        const { backend, calls } = fakeBackend();
        const env = await dispatchInvoke(
          "codex_state_history_list",
          stateHistoryArgs({ entryId: id }),
          { backend, shell: noShell },
        );
        expect(env, `${label} ${JSON.stringify(id)}`).toMatchObject({
          ok: false,
        });
        expect(calls, label).toEqual([]);
      }
      // 内側の空白は有効なデータ。ただし Cc（U+0009〜U+000D・U+0085）は制御文字として拒否する。
      const { backend, calls } = fakeBackend();
      const inner = await dispatchInvoke(
        "codex_state_history_list",
        stateHistoryArgs({ entryId: `c${whitespace}c` }),
        { backend, shell: noShell },
      );
      const isControl = /\p{Cc}/u.test(whitespace);
      expect(inner.ok, `${label} inner`).toBe(!isControl);
      expect(calls, `${label} inner`).toHaveLength(isControl ? 0 : 1);
    }
  });

  it("codex_state_history_list reports native backend version skew explicitly", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "codex_state_history_list",
      stateHistoryArgs(),
      {
        backend: { ...backend, codexStateHistoryList: undefined },
        shell: noShell,
      },
    );
    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method codexStateHistoryList`,
    });
    expect(calls).toEqual([]);
  });

  it("codex_relation_extraction_record_ids は projectId を写像し番号の配列を返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "codex_relation_extraction_record_ids",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: [] });
    expect(calls).toEqual([
      { method: "codexRelationExtractionRecordIds", args: ["p1"] },
    ]);
  });

  it("codex_relation_extraction_record_ids は不正な projectId と backend 不在を拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const invalid = await dispatchInvoke(
      "codex_relation_extraction_record_ids",
      { projectId: " " },
      { backend, shell: noShell },
    );
    const unavailable = await dispatchInvoke(
      "codex_relation_extraction_record_ids",
      { projectId: "p1" },
      {
        backend: { ...backend, codexRelationExtractionRecordIds: undefined },
        shell: noShell,
      },
    );
    expect(invalid).toMatchObject({ ok: false });
    expect(unavailable).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });

  it("chronicle_event_record_comparison は projectId・eventId を写像し、null を parse して返す（DR-SRA1-S6-9）", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "chronicle_event_record_comparison",
      { projectId: "p1", eventId: "e1" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: null });
    expect(calls).toEqual([
      {
        method: "chronicleEventRecordComparison",
        args: ["p1", "e1"],
      },
    ]);
  });

  it("chronicle_event_record_comparison は空や欠けた projectId・eventId を native へ渡さず拒否する", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["projectId empty", { projectId: "", eventId: "e1" }],
      ["eventId empty", { projectId: "p1", eventId: "" }],
      ["projectId missing", { eventId: "e1" }],
      ["eventId number", { projectId: "p1", eventId: 5 }],
    ];
    for (const [label, args] of cases) {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "chronicle_event_record_comparison",
        args,
        { backend, shell: noShell },
      );
      expect(env, label).toMatchObject({ ok: false });
      expect(calls, label).toEqual([]);
    }
  });

  it("chronicle_event_record_comparison は履歴の id の規則に合わない projectId・eventId を native へ渡さず拒否する", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["projectId leading space", { projectId: " p1", eventId: "e1" }],
      ["projectId trailing space", { projectId: "p1 ", eventId: "e1" }],
      ["eventId only whitespace", { projectId: "p1", eventId: "   " }],
      ["eventId control character", { projectId: "p1", eventId: "e1\u0007" }],
      ["projectId lone surrogate", { projectId: "\uD800", eventId: "e1" }],
      ["eventId over 256 bytes", { projectId: "p1", eventId: "e".repeat(257) }],
    ];
    for (const [label, args] of cases) {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "chronicle_event_record_comparison",
        args,
        { backend, shell: noShell },
      );
      expect(env, label).toMatchObject({ ok: false });
      expect(calls, label).toEqual([]);
    }
  });

  it("chronicle_event_record_comparison は 256 バイトちょうどの eventId を通す", async () => {
    const { backend, calls } = fakeBackend();
    const eventId = "e".repeat(256);
    const env = await dispatchInvoke(
      "chronicle_event_record_comparison",
      { projectId: "p1", eventId },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: null });
    expect(calls).toEqual([
      { method: "chronicleEventRecordComparison", args: ["p1", eventId] },
    ]);
  });

  it("chronicle_event_record_comparison reports native backend version skew explicitly", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "chronicle_event_record_comparison",
      { projectId: "p1", eventId: "e1" },
      {
        backend: { ...backend, chronicleEventRecordComparison: undefined },
        shell: noShell,
      },
    );
    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method chronicleEventRecordComparison`,
    });
    expect(calls).toEqual([]);
  });

  it("chronicle_ai_event_list は projectId を写像し、一覧を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "chronicle_ai_event_list",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: [] });
    expect(calls).toEqual([{ method: "chronicleAiEventList", args: ["p1"] }]);
  });

  it("chronicle_ai_event_list は id の規則に合わない projectId を native へ渡さず拒否する", async () => {
    for (const args of [{}, { projectId: "" }, { projectId: " p1" }]) {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke("chronicle_ai_event_list", args, {
        backend,
        shell: noShell,
      });
      expect(env, JSON.stringify(args)).toMatchObject({ ok: false });
      expect(calls, JSON.stringify(args)).toEqual([]);
    }
  });

  it("extract_codex_candidates は projectId + minCount を写像し候補を parse する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "extract_codex_candidates",
      { projectId: "p1", minCount: 2 },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: [
        {
          surface: "京都",
          lemma: "京都",
          count: 2,
          firstSceneId: "s1",
          context: "京都へ行った。",
        },
      ],
    });
    expect(calls).toEqual([
      { method: "extractCodexCandidates", args: ["p1", 2] },
    ]);
  });

  it("extract_codex_candidates の minCount 省略は undefined として写像する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "extract_codex_candidates",
      { projectId: "p1" },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(true);
    expect(calls).toEqual([
      { method: "extractCodexCandidates", args: ["p1", undefined] },
    ]);
  });

  it.each([-1, 1.5, "2", Number.NaN, Number.POSITIVE_INFINITY])(
    "extract_codex_candidates は不正な minCount=%j を native 前に拒否する",
    async (minCount) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "extract_codex_candidates",
        { projectId: "p1", minCount },
        { backend, shell: noShell },
      );

      expect(env).toEqual({
        ok: false,
        error:
          "invalid args `minCount` for command `extract_codex_candidates`: expected an unsigned integer or null",
      });
      expect(calls).toHaveLength(0);
    },
  );

  const validEntitySeedRequest = () => ({
    schemaVersion: 1,
    normalizerVersion: "gdx-canonical-text/1",
    language: "ja",
    minimumOccurrenceCount: 1,
    sources: [
      {
        sourceRef: "S000001",
        documentRef: "D000001",
        documentRange: { start: 0, end: 9 },
        text: "🎉京都へ行った。",
      },
    ],
  });

  it("extract_codex_entity_seeds はCanonical Source View requestを検証してnativeへ写像する", async () => {
    const { backend, calls } = fakeBackend();
    const request = validEntitySeedRequest();
    const env = await dispatchInvoke(
      "extract_codex_entity_seeds",
      { request },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: expect.objectContaining({
        schemaVersion: 1,
        seeds: [expect.objectContaining({ seedId: "CES1-deadbeef" })],
      }),
    });
    expect(calls).toEqual([
      { method: "extractCodexEntitySeeds", args: [request] },
    ]);
  });

  it.each([
    ["unknown top-level field", { extra: true }],
    ["unknown schema", { schemaVersion: 2 }],
    ["invalid minimum", { minimumOccurrenceCount: 0 }],
  ])(
    "extract_codex_entity_seeds は%sをnative前に拒否する",
    async (_label, patch) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "extract_codex_entity_seeds",
        { request: { ...validEntitySeedRequest(), ...patch } },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(calls).toHaveLength(0);
    },
  );

  it("extract_codex_entity_seeds は重複SourceRefをnative前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const source = validEntitySeedRequest().sources[0];
    const env = await dispatchInvoke(
      "extract_codex_entity_seeds",
      {
        request: {
          ...validEntitySeedRequest(),
          sources: [source, { ...source }],
        },
      },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it.each([
    {
      documentRange: { start: 0, end: 8 },
      text: "🎉京都へ行った。",
    },
    {
      documentRange: { start: 0, end: 1 },
      text: "\ud800",
    },
    {
      documentRange: { start: 0, end: 0 },
      text: "",
      extra: true,
    },
  ])(
    "extract_codex_entity_seeds は不正source %# をnative前に拒否する",
    async (sourcePatch) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "extract_codex_entity_seeds",
        {
          request: {
            ...validEntitySeedRequest(),
            sources: [
              {
                ...validEntitySeedRequest().sources[0],
                ...sourcePatch,
              },
            ],
          },
        },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(calls).toHaveLength(0);
    },
  );

  it("extract_codex_entity_seeds は8 MiB超payloadをnative前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const text = "語".repeat(3_000_000);
    const env = await dispatchInvoke(
      "extract_codex_entity_seeds",
      {
        request: {
          ...validEntitySeedRequest(),
          sources: [
            {
              ...validEntitySeedRequest().sources[0],
              documentRange: { start: 0, end: text.length },
              text,
            },
          ],
        },
      },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("extract_codex_entity_seeds は8 MiB超responseをJSON parse前に拒否する", async () => {
    const oversizedWire = JSON.stringify({
      schemaVersion: 1,
      seeds: [],
      padding: "x".repeat(8 * 1024 * 1024),
    });
    const { backend } = fakeBackend({
      extractCodexEntitySeeds: () => Promise.resolve(oversizedWire),
    });

    const env = await dispatchInvoke(
      "extract_codex_entity_seeds",
      validEntitySeedRequest(),
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: "entity seed response exceeds the 8 MiB wire budget",
    });
  });

  it("lint_text は引数を写像し LintResponse を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "lint_text",
      {
        blocks: [{ id: "b1", text: "テスト。" }],
        language: "ja",
        scope: "paragraph",
        config: {},
        disables: [],
      },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: { diagnostics: [] } });
    expect(calls).toEqual([
      {
        method: "lintText",
        args: [[{ id: "b1", text: "テスト。" }], "ja", "paragraph", {}, []],
      },
    ]);
  });

  it("lint_text の LintError（{type,data} JSON reason）は errorValue へ復元される", async () => {
    const reason = '{"type":"InvalidLanguage","data":"fr"}';
    const { backend } = fakeBackend({
      lintText: () => Promise.reject(new Error(reason)),
    } as never);
    const env = await dispatchInvoke(
      "lint_text",
      { blocks: [], language: "fr", scope: "paragraph", config: {} },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    if (!env.ok) {
      expect(env.error).toBe(reason);
      expect(env.errorValue).toEqual({ type: "InvalidLanguage", data: "fr" });
    }
  });

  it("lint_text の非 JSON エラー（引数検証等）は従来どおり文字列ワイヤのまま", async () => {
    const { backend } = fakeBackend({
      lintText: () => Promise.reject(new Error("invalid blocks: boom")),
    } as never);
    const env = await dispatchInvoke(
      "lint_text",
      { blocks: [], language: "ja", scope: "paragraph", config: {} },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: false, error: "invalid blocks: boom" });
  });

  it("segment_bunsetsu / list_system_fonts は JSON 文字列を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const seg = await dispatchInvoke(
      "segment_bunsetsu",
      { text: "走れメロス" },
      { backend, shell: noShell },
    );
    expect(seg).toEqual({
      ok: true,
      value: [{ start: 0, end: 3, surface: "走れ" }],
    });
    const fonts = await dispatchInvoke(
      "list_system_fonts",
      {},
      { backend, shell: noShell },
    );
    expect(fonts).toEqual({ ok: true, value: ["Noto Sans JP"] });
    expect(calls).toEqual([
      { method: "segmentBunsetsu", args: ["走れメロス"] },
      { method: "listSystemFonts", args: [] },
    ]);
  });

  it("fts_search は camelCase 引数を写像し、JSON 文字列を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "fts_search",
      { projectId: "p1", query: "唯一無二", scope: "scenes", limit: 10 },
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: true,
      value: [{ sourceType: "scene", id: "s1" }],
    });
    expect(calls).toEqual([
      { method: "ftsSearch", args: ["p1", "唯一無二", "scenes", 10] },
    ]);
  });

  it("unit 返りの fts_optimize / fts_rebuild / fts_rebuild_en は null を resolve する", async () => {
    for (const cmd of ["fts_optimize", "fts_rebuild", "fts_rebuild_en"]) {
      const { backend } = fakeBackend();
      const env = await dispatchInvoke(cmd, {}, { backend, shell: noShell });
      expect(env).toEqual({ ok: true, value: null });
    }
  });

  it("integrity_check / repair_integrity はレポート object を返す", async () => {
    const { backend, calls } = fakeBackend();
    const check = await dispatchInvoke(
      "integrity_check",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    expect(check).toEqual({ ok: true, value: { orphans: 0 } });
    const payload = {
      projectId: "p1",
      requestId: "repair-request-1",
      sessionId: "repair-session-1",
      eventUid: "repair-event-1",
      occurredAt: "2026-08-13T10:00:00.000Z",
    };
    const repair = await dispatchInvoke(
      "repair_integrity",
      { payload },
      { backend, shell: noShell },
    );
    expect(repair).toEqual({ ok: true, value: { repaired: 0 } });
    expect(calls).toEqual([
      { method: "integrityCheck", args: ["p1"] },
      { method: "repairIntegrity", args: [payload] },
    ]);
  });

  it("repair_integrity は canonical identity が欠けた payload を backend 前で拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const result = await dispatchInvoke(
      "repair_integrity",
      { payload: { projectId: "p1" } },
      { backend, shell: noShell },
    );
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  // plot_threads 8 コマンド（Phase 3 バッチ1）。payload / patch は素通し、
  // id / projectId はスカラ写像、unit 返りは null、生行/配列は parse して返す。
  it("plot_thread_create: {payload} 素通し、生行 snake_case を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("plot-create"),
      name: "糸",
      color: null,
      description: null,
      sortOrder: "a0",
    };
    const env = await dispatchInvoke(
      "plot_thread_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "plotThreadCreate", args: [payload] }]);
    expect(env).toEqual({
      ok: true,
      value: { id: "pt1", project_id: "p1", name: "糸" },
    });
  });

  it("plot_thread_update / link_update: {id, patch} を位置引数へ写像し行を parse", async () => {
    const { backend, calls } = fakeBackend();
    const patch = {
      ...mutationIdentity("plot-update"),
      name: "改名",
      description: null,
      baseVersion: 3,
    };
    const upd = await dispatchInvoke(
      "plot_thread_update",
      { id: "pt1", patch },
      { backend, shell: noShell },
    );
    const linkPatch = {
      ...mutationIdentity("plot-link-update"),
      threadId: "pt2",
      baseVersion: 4,
    };
    const linkUpd = await dispatchInvoke(
      "plot_thread_link_update",
      { id: "pl1", patch: linkPatch },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "plotThreadUpdate", args: ["pt1", patch] },
      { method: "plotThreadLinkUpdate", args: ["pl1", linkPatch] },
    ]);
    expect(upd).toEqual({ ok: true, value: { id: "pt1", name: "改名" } });
    expect(linkUpd).toEqual({
      ok: true,
      value: { id: "pl1", thread_id: "pt2" },
    });
  });

  it("plot nullable patches preserve explicit null across the IPC contract", async () => {
    const { backend, calls } = fakeBackend();
    const threadPatch = {
      ...mutationIdentity("plot-nullable-update"),
      color: null,
      description: null,
      baseVersion: 5,
    };
    const linkPatch = {
      ...mutationIdentity("plot-nullable-link-update"),
      note: null,
      sortOrder: null,
      baseVersion: 8,
    };

    await dispatchInvoke(
      "plot_thread_update",
      { id: "pt-nullable", patch: threadPatch },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "plot_thread_link_update",
      { id: "pl-nullable", patch: linkPatch },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([
      {
        method: "plotThreadUpdate",
        args: ["pt-nullable", threadPatch],
      },
      {
        method: "plotThreadLinkUpdate",
        args: ["pl-nullable", linkPatch],
      },
    ]);
  });

  it("plot_thread_list / list_links: {projectId} → 位置引数、行配列を parse", async () => {
    const { backend, calls } = fakeBackend();
    const list = await dispatchInvoke(
      "plot_thread_list",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    const links = await dispatchInvoke(
      "plot_thread_list_links",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "plotThreadList", args: ["p1"] },
      { method: "plotThreadListLinks", args: ["p1"] },
    ]);
    expect(list).toEqual({ ok: true, value: [{ id: "pt1", name: "糸" }] });
    expect(links).toEqual({
      ok: true,
      value: [{ id: "pl1", thread_id: "pt1" }],
    });
  });

  it("plot_thread_delete / link_delete: Native receipt を parse する", async () => {
    const { backend, calls } = fakeBackend();
    const deletePayload = {
      ...mutationIdentity("plot-delete"),
      id: "pt1",
      baseVersion: 3,
    };
    const del = await dispatchInvoke(
      "plot_thread_delete",
      { payload: deletePayload },
      { backend, shell: noShell },
    );
    const linkDeletePayload = {
      ...mutationIdentity("plot-link-delete"),
      id: "pl1",
      baseVersion: 4,
    };
    const linkDel = await dispatchInvoke(
      "plot_thread_link_delete",
      { payload: linkDeletePayload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "plotThreadDelete", args: [deletePayload] },
      { method: "plotThreadLinkDelete", args: [linkDeletePayload] },
    ]);
    expect(del).toEqual({
      ok: true,
      value: {
        id: "pt1",
        deleted: true,
        maintenanceTransactionId: "plot-delete-tx",
      },
    });
    expect(linkDel).toEqual({
      ok: true,
      value: {
        id: "pl1",
        deleted: true,
        maintenanceTransactionId: "plot-link-delete-tx",
      },
    });
  });

  it("plot_thread_link_create: {payload} 素通し、作成行を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("plot-link-create"),
      threadId: "pt1",
      nodeId: "s1",
      phaseType: "introduce",
      note: null,
      sortOrder: null,
    };
    const env = await dispatchInvoke(
      "plot_thread_link_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "plotThreadLinkCreate", args: [payload] },
    ]);
    expect(env).toEqual({
      ok: true,
      value: { id: "pl1", thread_id: "pt1", node_id: "s1" },
    });
  });

  it("plot_thread_plan は作者・版・段階・位置と結び先を検査する", async () => {
    const write = vi.fn(async () => "{}");
    const { backend } = fakeBackend({
      plotThreadPlanCreate: write,
      plotThreadPlanUpdate: write,
      plotThreadPlanDelete: write,
      plotThreadPlanAttach: write,
      plotThreadPlanDetach: write,
    });
    const plan = {
      id: "p",
      threadId: "t",
      note: "",
      phaseType: null,
      sortOrder: "a0",
    };
    const identity = bindCanonicalAuthorityContext(
      mutationIdentity("plan"),
      "human-direct",
    );
    const send = (command: string, fields: Record<string, unknown>) =>
      dispatchInvoke(
        `plot_thread_plan_${command}`,
        { payload: { ...identity, ...fields } },
        { backend, shell: noShell },
      );
    for (const fields of [
      { plan, origin: "ai-apply" },
      { plan, authorityRoute: "history-replay" },
      { plan, caller: "mcp" },
      { plan: { ...plan, phaseType: "other" } },
      { plan: { ...plan, afterNodeId: 1 } },
      { plan: { ...plan, afterNodeId: "" } },
      { plan: { ...plan, after_node_id: "s" } },
    ])
      expect((await send("create", fields)).ok).toBe(false);
    expect((await send("update", { plan })).ok).toBe(false);
    expect((await send("delete", { id: "p", baseVersion: -1 })).ok).toBe(false);
    const attachment = { plan, baseVersion: 0, nodeId: "s" };
    for (const op of ["attach", "detach"]) {
      for (const invalid of [
        { nodeId: "" },
        { baseVersion: -1 },
        { origin: "ai-apply" },
        { caller: "mcp" },
      ]) {
        expect(
          (await send(op, { ...attachment, attachRequestId: "r", ...invalid }))
            .ok,
        ).toBe(false);
      }
    }
    expect((await send("detach", attachment)).ok).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect((await send("create", { plan })).ok).toBe(true);
    expect(
      (await send("create", { plan: { ...plan, afterNodeId: "s" } })).ok,
    ).toBe(true);
    expect(
      (
        await send("update", {
          plan: { ...plan, afterNodeId: null },
          baseVersion: 0,
        })
      ).ok,
    ).toBe(true);
    expect((await send("delete", { id: "p", baseVersion: 1 })).ok).toBe(true);
    expect((await send("attach", attachment)).ok).toBe(true);
    expect(
      (await send("detach", { ...attachment, attachRequestId: "r" })).ok,
    ).toBe(true);
    expect(write).toHaveBeenCalledTimes(6);
    expect(
      await dispatchInvoke(
        "plot_thread_plan_list",
        { projectId: "p1" },
        { backend: null, shell: noShell },
      ),
    ).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} plot_thread_plan_list`,
    });
  });

  it("plot_thread_branch_create: typed payload を native adapter へ渡し行を parse する", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("plot-branch-create"),
      id: "pb1",
      fromThreadId: "pt1",
      toThreadId: "pt2",
      atNodeId: "s1",
      kind: "branch",
    };
    const env = await dispatchInvoke(
      "plot_thread_branch_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "plotThreadBranchCreate", args: [payload] },
    ]);
    expect(env).toEqual({
      ok: true,
      value: {
        id: "pb1",
        project_id: "p1",
        from_thread_id: "pt1",
        to_thread_id: "pt2",
        at_node_id: "s1",
        kind: "branch",
      },
    });
  });

  it("plot_thread_branch_create は payload 欠落と backend/version skew を明示拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const invalid = await dispatchInvoke(
      "plot_thread_branch_create",
      {},
      { backend, shell: noShell },
    );
    expect(invalid.ok).toBe(false);
    expect(calls).toHaveLength(0);

    const unavailable = await dispatchInvoke(
      "plot_thread_branch_create",
      { payload: {} },
      { backend: null, shell: noShell },
    );
    expect(unavailable).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} plot_thread_branch_create`,
    });

    const missingMethod = await dispatchInvoke(
      "plot_thread_branch_create",
      { payload: {} },
      {
        backend: {
          ...backend,
          plotThreadBranchCreate: undefined,
        },
        shell: noShell,
      },
    );
    expect(missingMethod).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method plotThreadBranchCreate`,
    });
  });

  it("plot_thread_branch_create は malformed nested payload を main で拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const valid = {
      ...mutationIdentity("plot-branch-create-valid"),
      fromThreadId: "pt1",
      toThreadId: "pt2",
      atNodeId: "s1",
      kind: "branch",
    };
    const invalidPayloads: unknown[] = [
      null,
      [],
      "payload",
      {},
      { ...valid, id: "" },
      { ...valid, id: null },
      { ...valid, projectId: "" },
      { ...valid, fromThreadId: 1 },
      { ...valid, toThreadId: undefined },
      { ...valid, atNodeId: [] },
      { ...valid, kind: "fork" },
    ];

    for (const payload of invalidPayloads) {
      const result = await dispatchInvoke(
        "plot_thread_branch_create",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);

    const withoutOptionalId = await dispatchInvoke(
      "plot_thread_branch_create",
      { payload: valid },
      { backend, shell: noShell },
    );
    expect(withoutOptionalId.ok).toBe(true);
    expect(calls).toEqual([
      { method: "plotThreadBranchCreate", args: [valid] },
    ]);
  });

  it("plot_thread_move_marker_bundle は deep-validated atomic payload だけを native adapter へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const markerBefore = {
      id: "pl1",
      threadId: "pt1",
      nodeId: "s1",
      phaseType: "turn",
      note: null,
      sortOrder: null,
      version: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    const markerAfter = {
      ...markerBefore,
      threadId: "pt2",
      nodeId: "s2",
      version: 1,
      updatedAt: "2026-01-03T00:00:00.000Z",
    };
    const branchAfter = {
      id: "pb1",
      projectId: "p1",
      fromThreadId: "pt1",
      toThreadId: "pt2",
      atNodeId: "s2",
      kind: "branch",
      version: 0,
      createdAt: "2026-01-03T00:00:00.000Z",
      updatedAt: "2026-01-03T00:00:00.000Z",
    };
    const payload = {
      ...mutationIdentity("move-1"),
      markerBefore,
      markerAfter,
      branchTransitions: [{ before: null, after: branchAfter }],
    };
    const moved = await dispatchInvoke(
      "plot_thread_move_marker_bundle",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "plotThreadMoveMarkerBundle", args: [payload] },
    ]);
    expect(moved).toMatchObject({
      ok: true,
      value: {
        id: "move-1",
        marker: { id: "pl1", threadId: "pt2" },
        __idempotency: { entityPresent: true },
      },
    });

    calls.length = 0;
    for (const invalid of [
      { ...payload, requestId: "" },
      {
        ...payload,
        markerAfter: { ...markerAfter, id: "different" },
      },
      {
        ...payload,
        branchTransitions: [{ before: null, after: null }],
      },
      {
        ...payload,
        branchTransitions: [
          { before: null, after: branchAfter },
          { before: null, after: branchAfter },
        ],
      },
      {
        ...payload,
        branchTransitions: [
          {
            before: null,
            after: { ...branchAfter, projectId: "other" },
          },
        ],
      },
    ]) {
      const result = await dispatchInvoke(
        "plot_thread_move_marker_bundle",
        { payload: invalid },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);

    const unavailable = await dispatchInvoke(
      "plot_thread_move_marker_bundle",
      { payload },
      {
        backend: { ...backend, plotThreadMoveMarkerBundle: undefined },
        shell: noShell,
      },
    );
    expect(unavailable).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method plotThreadMoveMarkerBundle`,
    });
  });

  it("plot snapshot restore/delete は deep-validated payload を native adapter へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const restorePayload = {
      ...mutationIdentity("restore-1"),
      thread: {
        id: "pt1",
        projectId: "p1",
        name: "thread",
        color: null,
        description: null,
        sortOrder: "a0",
        startNodeId: null,
        endNodeId: null,
        version: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
      links: [],
      branches: [],
    };
    const deletePayload = {
      ...mutationIdentity("delete-1"),
      link: {
        id: "link-1",
        threadId: "pt1",
        nodeId: "scene-1",
        phaseType: "turn",
        note: "marker",
        sortOrder: "a0",
        version: 0,
        createdAt: "2026-01-01T01:00:00.000Z",
        updatedAt: "2026-01-02T01:00:00.000Z",
      },
      branches: [
        {
          id: "branch-1",
          projectId: "p1",
          fromThreadId: "source",
          toThreadId: "pt1",
          atNodeId: "scene-1",
          kind: "branch",
          version: 0,
          createdAt: "2026-01-01T02:00:00.000Z",
          updatedAt: "2026-01-02T02:00:00.000Z",
        },
      ],
    };

    const restored = await dispatchInvoke(
      "plot_thread_restore_snapshot",
      { payload: restorePayload },
      { backend, shell: noShell },
    );
    const deleted = await dispatchInvoke(
      "plot_thread_delete_snapshot",
      { payload: deletePayload },
      { backend, shell: noShell },
    );

    expect(calls).toEqual([
      { method: "plotThreadRestoreSnapshot", args: [restorePayload] },
      { method: "plotThreadDeleteSnapshot", args: [deletePayload] },
    ]);
    expect(restored).toMatchObject({
      ok: true,
      value: {
        id: "restore-1",
        __idempotency: { entityPresent: true },
      },
    });
    expect(deleted).toMatchObject({
      ok: true,
      value: {
        id: "delete-1",
        deleted: true,
        __idempotency: { entityPresent: true },
      },
    });
  });

  it("plot snapshot commands reject empty row identity/timestamps and malformed delete rows in main", async () => {
    const { backend, calls } = fakeBackend();
    const validThread = {
      id: "pt1",
      projectId: "p1",
      name: "thread",
      color: null,
      description: null,
      sortOrder: "a0",
      startNodeId: null,
      endNodeId: null,
      version: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    const invalidRestorePayloads = [
      null,
      {},
      {
        ...mutationIdentity("restore-invalid-id"),
        thread: { ...validThread, id: "" },
        links: [],
        branches: [],
      },
      {
        ...mutationIdentity("restore-invalid-timestamp"),
        thread: { ...validThread, createdAt: "" },
        links: [],
        branches: [],
      },
      {
        ...mutationIdentity("restore-empty"),
        thread: null,
        links: [],
        branches: [],
      },
    ];
    for (const payload of invalidRestorePayloads) {
      const result = await dispatchInvoke(
        "plot_thread_restore_snapshot",
        { payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    const validLink = {
      id: "link",
      threadId: "pt1",
      nodeId: "scene",
      phaseType: "turn",
      note: null,
      sortOrder: null,
      version: 0,
      createdAt: "2026-01-01T01:00:00.000Z",
      updatedAt: "2026-01-02T01:00:00.000Z",
    };
    const validBranch = {
      id: "branch",
      projectId: "p1",
      fromThreadId: "source",
      toThreadId: "pt1",
      atNodeId: "scene",
      kind: "branch",
      version: 0,
      createdAt: "2026-01-01T02:00:00.000Z",
      updatedAt: "2026-01-02T02:00:00.000Z",
    };
    const invalidDeletes = [
      { link: { ...validLink, id: "" }, branches: [] },
      { link: { ...validLink, updatedAt: "" }, branches: [] },
      {
        link: validLink,
        branches: [{ ...validBranch, createdAt: "" }],
      },
      { link: validLink, branches: [validBranch, validBranch] },
      { link: validLink, branches: "branch" },
    ];
    for (const invalid of invalidDeletes) {
      const result = await dispatchInvoke(
        "plot_thread_delete_snapshot",
        {
          payload: {
            ...mutationIdentity("delete-invalid"),
            ...invalid,
          },
        },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it("plot snapshot commands report native backend version skew", async () => {
    const { backend } = fakeBackend();
    const restore = await dispatchInvoke(
      "plot_thread_restore_snapshot",
      {
        payload: {
          ...mutationIdentity("restore"),
          thread: null,
          links: [
            {
              id: "link",
              threadId: "thread",
              nodeId: "scene",
              phaseType: "turn",
              note: null,
              sortOrder: null,
              version: 0,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-02T00:00:00.000Z",
            },
          ],
          branches: [],
        },
      },
      {
        backend: { ...backend, plotThreadRestoreSnapshot: undefined },
        shell: noShell,
      },
    );
    const deleted = await dispatchInvoke(
      "plot_thread_delete_snapshot",
      {
        payload: {
          ...mutationIdentity("delete"),
          link: {
            id: "link",
            threadId: "thread",
            nodeId: "scene",
            phaseType: "turn",
            note: null,
            sortOrder: null,
            version: 0,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-02T00:00:00.000Z",
          },
          branches: [],
        },
      },
      {
        backend: { ...backend, plotThreadDeleteSnapshot: undefined },
        shell: noShell,
      },
    );
    expect(restore).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method plotThreadRestoreSnapshot`,
    });
    expect(deleted).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method plotThreadDeleteSnapshot`,
    });
  });

  it("plot_thread_update: id 欠落は invalid args エラー（backend は呼ばれない）", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "plot_thread_update",
      { patch: {} },
      { backend, shell: noShell },
    );
    expect(calls).toHaveLength(0);
    expect(env.ok).toBe(false);
  });

  it.each([
    [
      "plot_thread_update",
      {
        id: "pt1",
        patch: { ...mutationIdentity("missing-thread-version"), name: "stale" },
      },
    ],
    [
      "plot_thread_delete",
      {
        payload: {
          ...mutationIdentity("missing-thread-delete-version"),
          id: "pt1",
        },
      },
    ],
    [
      "plot_thread_link_update",
      {
        id: "pl1",
        patch: { ...mutationIdentity("missing-link-version"), note: "stale" },
      },
    ],
    [
      "plot_thread_link_delete",
      {
        payload: {
          ...mutationIdentity("missing-link-delete-version"),
          id: "pl1",
        },
      },
    ],
    [
      "plot_thread_branch_update",
      {
        id: "pb1",
        patch: {
          ...mutationIdentity("missing-branch-version"),
          atNodeId: "s2",
        },
      },
    ],
    [
      "plot_thread_branch_delete",
      {
        payload: {
          ...mutationIdentity("missing-branch-delete-version"),
          id: "pb1",
        },
      },
    ],
  ] as const)(
    "%s requires a baseVersion before calling native",
    async (command, args) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(command, args, {
        backend,
        shell: noShell,
      });
      expect(calls).toHaveLength(0);
      expect(env).toMatchObject({ ok: false });
      if (!env.ok) expect(env.error).toContain("baseVersion");
    },
  );

  it("identity correction rules carry cannot-link-surface through writes and current-list reads", async () => {
    const row = {
      id: "rule-revision-1",
      project_id: "p1",
      kind: "cannot-link-surface",
      reason: "spelling",
    };
    const create = vi.fn(async () => JSON.stringify(row));
    const supersede = vi.fn(async () => JSON.stringify(row));
    const retire = vi.fn(async () => JSON.stringify(row));
    const list = vi.fn(async () => JSON.stringify([row]));
    const { backend } = fakeBackend({
      identityCorrectionRuleCreate: create,
      identityCorrectionRuleSupersede: supersede,
      identityCorrectionRuleRetire: retire,
      identityCorrectionRulesList: list,
    });
    const fields = {
      kind: "cannot-link-surface",
      scopeKind: "any",
      surfaceText: "Mika",
      entryId: "entry-1",
    };
    const createPayload = {
      ...mutationIdentity("rule-create"),
      sessionId: "writer-session",
      writerSessionId: "writer-session",
      // Main binds this to renderer writes with an authority route.
      authoritySessionId: "authority-session",
      fields,
      context: { sessionId: "writer-session" },
    };

    expect(
      await dispatchInvoke(
        "identity_correction_rule_create",
        { payload: createPayload },
        { backend, shell: noShell },
      ),
    ).toEqual({ ok: true, value: row });
    expect(
      await dispatchInvoke(
        "identity_correction_rule_supersede",
        {
          previousRevisionId: "rule-revision-1",
          payload: {
            ...createPayload,
            ...mutationIdentity("rule-supersede"),
            sessionId: "writer-session",
          },
        },
        { backend, shell: noShell },
      ),
    ).toEqual({ ok: true, value: row });
    const retirePayload = {
      ...mutationIdentity("rule-retire"),
      sessionId: "writer-session",
      writerSessionId: "writer-session",
      previousRevisionId: "rule-revision-2",
      authoritySessionId: "authority-session",
      context: { sessionId: "writer-session" },
    };
    expect(
      await dispatchInvoke(
        "identity_correction_rule_retire",
        { payload: retirePayload },
        { backend, shell: noShell },
      ),
    ).toEqual({ ok: true, value: row });
    expect(
      await dispatchInvoke(
        "identity_correction_rules_list",
        { projectId: "p1" },
        { backend, shell: noShell },
      ),
    ).toEqual({ ok: true, value: [row] });

    expect(create).toHaveBeenCalledWith(createPayload);
    expect(supersede).toHaveBeenCalledWith(
      "rule-revision-1",
      expect.objectContaining({ fields }),
    );
    expect(retire).toHaveBeenCalledWith(retirePayload);
    expect(list).toHaveBeenCalledWith("p1");
  });

  it.each([
    "identity_correction_rule_create",
    "identity_correction_rule_supersede",
    "identity_correction_rule_retire",
  ] as const)("%s rejects a mismatched context sessionId", async (command) => {
    const create = vi.fn(async () => "{}");
    const supersede = vi.fn(async () => "{}");
    const retire = vi.fn(async () => "{}");
    const { backend } = fakeBackend({
      identityCorrectionRuleCreate: create,
      identityCorrectionRuleSupersede: supersede,
      identityCorrectionRuleRetire: retire,
    });
    const payload = {
      ...mutationIdentity(command),
      sessionId: "writer-session",
      writerSessionId: "writer-session",
      context: { sessionId: "different-session" },
      ...(command === "identity_correction_rule_retire"
        ? { previousRevisionId: "rule-revision-1" }
        : { fields: { kind: "must-link-surface", scopeKind: "any" } }),
    };
    const args =
      command === "identity_correction_rule_supersede"
        ? { previousRevisionId: "rule-revision-1", payload }
        : { payload };
    const result = await dispatchInvoke(command, args, {
      backend,
      shell: noShell,
    });

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("context.sessionId");
    expect(create).not.toHaveBeenCalled();
    expect(supersede).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
  });

  it("identity correction rules reject invalid and unknown nested arguments", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("rule-invalid"),
      fields: {
        kind: "must-link-surface",
        scopeKind: false,
      },
      context: { sessionId: "writer-session" },
    };
    const invalid = await dispatchInvoke(
      "identity_correction_rule_create",
      { payload },
      { backend, shell: noShell },
    );
    const unknownPayload = await dispatchInvoke(
      "identity_correction_rule_create",
      { payload: { ...payload, unexpected: "no" } },
      { backend, shell: noShell },
    );
    const unknownField = await dispatchInvoke(
      "identity_correction_rule_create",
      {
        payload: {
          ...payload,
          fields: { kind: "must-link-surface", scopeKind: "any", extra: true },
        },
      },
      { backend, shell: noShell },
    );
    const unknownContext = await dispatchInvoke(
      "identity_correction_rule_create",
      {
        payload: {
          ...payload,
          fields: { kind: "must-link-surface", scopeKind: "any" },
          context: { sessionId: "writer-session", extra: true },
        },
      },
      { backend, shell: noShell },
    );
    const unknownListArg = await dispatchInvoke(
      "identity_correction_rules_list",
      { projectId: "p1", unexpected: true },
      { backend, shell: noShell },
    );
    expect(invalid).toMatchObject({ ok: false });
    expect(unknownPayload).toMatchObject({ ok: false });
    expect(unknownField).toMatchObject({ ok: false });
    expect(unknownContext).toMatchObject({ ok: false });
    expect(unknownListArg).toMatchObject({ ok: false });
    expect(calls).toHaveLength(0);
  });

  it("identity correction rules report backend unavailable for an older binding", async () => {
    const { backend } = fakeBackend();
    const result = await dispatchInvoke(
      "identity_correction_rules_list",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("IPC_BACKEND_UNAVAILABLE");
  });

  it("identity correction surface resolution validates exact keys and all input bounds", async () => {
    const wire = {
      resolutions: [
        {
          byScene: [{ sceneId: "scene-1", outcome: { kind: "none" } }],
          excludedEntries: [
            { entryId: "entry-1", ruleRevisionId: "exclusion-1" },
          ],
        },
      ],
      unmatchedRuleCounts: { deletedEntry: 0, otherProjectEntry: 0 },
    };
    const resolve = vi.fn(async () => JSON.stringify(wire));
    const { backend } = fakeBackend({
      identityCorrectionResolveSurfaces: resolve,
    });
    const valid = {
      projectId: "p1",
      inputs: [{ surface: "Mika", sceneIds: ["scene-1"] }],
    };

    expect(
      await dispatchInvoke("identity_correction_resolve_surfaces", valid, {
        backend,
        shell: noShell,
      }),
    ).toEqual({ ok: true, value: wire });
    expect(resolve).toHaveBeenCalledWith("p1", valid.inputs);

    for (const args of [
      { ...valid, unexpected: true },
      { ...valid, inputs: [{ ...valid.inputs[0], extra: true }] },
      { ...valid, inputs: [{ surface: "", sceneIds: [] }] },
      { ...valid, inputs: [{ surface: "x".repeat(513), sceneIds: [] }] },
      {
        ...valid,
        inputs: [{ surface: "x", sceneIds: Array(2_001).fill("s") }],
      },
      { ...valid, inputs: Array(2_001).fill(valid.inputs[0]) },
    ]) {
      const result = await dispatchInvoke(
        "identity_correction_resolve_surfaces",
        args,
        { backend, shell: noShell },
      );
      expect(result).toMatchObject({ ok: false });
    }
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("passes the Native Codex identity review flags through the review bundle", async () => {
    const flags = {
      identityRuleBound: false,
      identityRuleChanged: false,
      identityRuleExcluded: true,
      identityRuleExclusionApplied: true,
    } satisfies CodexEntityIdentityReviewFlags;
    const wire = {
      runId: "run-1",
      projectId: "project-1",
      artifacts: [],
      stageReceipts: [],
      proposalSet: { proposalSetId: "set-1" },
      proposals: [
        { proposalId: "proposal-1", kind: "codex.entity.bind", ...flags },
      ],
    };
    const read = vi.fn(async () => JSON.stringify(wire));
    const { backend } = fakeBackend({
      narrativeExtractionGetRunReviewBundle: read,
    });
    const payload = { runId: wire.runId, projectId: wire.projectId };

    expect(
      await dispatchInvoke(
        "narrative_extraction_get_run_review_bundle",
        { payload },
        { backend, shell: noShell },
      ),
    ).toEqual({ ok: true, value: wire });
    expect(read).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it("identity correction extraction application maps only bounded Native writer inputs", async () => {
    const result = {
      items: [
        {
          proposalId: "proposal-1",
          outcome: "applied",
          revisionId: "revision-2",
          reconciliationEnvelopeDigest: "digest-2",
        },
        { proposalId: "proposal-2", outcome: "unchanged" },
        { proposalId: "proposal-3", outcome: "conflict" },
        { proposalId: "proposal-4", outcome: "scene-split" },
        { proposalId: "proposal-5", outcome: "unchanged" },
      ],
      outcomeCounts: {
        applied: 1,
        unchanged: 2,
        conflict: 1,
        "scene-split": 1,
        stale: 0,
      },
    };
    const apply = vi.fn(async () => JSON.stringify(result));
    const { backend } = fakeBackend({
      identityCorrectionExtractionApply: apply,
    });
    const applied = {
      proposalId: "proposal-1",
      expectedRevisionId: "revision-1",
      surface: "Mira",
      sceneIds: ["scene-1"],
      ruleRevisionIds: ["rule-revision-1"],
      outcome: "applied",
      reasonCode: "rule-bound",
      payloadJson: { value: "reconciled" },
      inheritReconciliationEnvelope: {
        parentRevisionId: "revision-1",
        expectedEnvelopeDigest: "expected-digest",
      },
    };
    const unchanged = {
      proposalId: "proposal-2",
      expectedRevisionId: "revision-3",
      surface: "Mira",
      sceneIds: ["scene-1"],
      ruleRevisionIds: ["rule-revision-2"],
      outcome: "unchanged",
      reasonCode: "already-bound",
    };
    const conflict = {
      proposalId: "proposal-3",
      expectedRevisionId: "revision-4",
      surface: "Mira",
      sceneIds: ["scene-1"],
      ruleRevisionIds: ["rule-revision-3"],
      outcome: "conflict",
      reasonCode: "rule-conflict",
    };
    const sceneSplit = {
      proposalId: "proposal-4",
      expectedRevisionId: "revision-5",
      surface: "Mira",
      sceneIds: ["scene-1"],
      ruleRevisionIds: ["rule-revision-4"],
      outcome: "scene-split",
      reasonCode: "scene-split",
      excludedRuleRevisionIds: ["exclusion-2"],
    };
    const excluded = {
      ...unchanged,
      proposalId: "proposal-5",
      ruleRevisionIds: ["exclusion-1"],
      reasonCode: "surface-entry-excluded",
    };
    const args = {
      projectId: "p1",
      runId: "run-1",
      items: [applied, unchanged, conflict, sceneSplit, excluded],
    };

    expect(
      await dispatchInvoke("identity_correction_extraction_apply", args, {
        backend,
        shell: noShell,
      }),
    ).toEqual({ ok: true, value: result });
    expect(apply).toHaveBeenCalledWith(args);

    for (const invalidArgs of [
      { ...args, unexpected: true },
      { ...args, items: [{ ...unchanged, unexpected: true }] },
      { ...args, items: [{ ...unchanged, outcome: "stale" }] },
      { ...args, items: [{ ...unchanged, outcome: "unsupported" }] },
      { ...args, items: [{ ...unchanged, reasonCode: "rule-bound" }] },
      { ...args, items: [{ ...excluded, outcome: "conflict" }] },
      { ...args, items: [{ ...excluded, payloadJson: {} }] },
      {
        ...args,
        items: [{ ...excluded, excludedRuleRevisionIds: ["exclusion-2"] }],
      },
      {
        ...args,
        items: [
          {
            ...sceneSplit,
            excludedRuleRevisionIds: sceneSplit.ruleRevisionIds,
          },
        ],
      },
      {
        ...args,
        items: [
          {
            ...sceneSplit,
            excludedRuleRevisionIds: Array.from(
              { length: 16 },
              (_, i) => `exclusion-${i}`,
            ),
          },
        ],
      },
      { ...args, items: [{ ...unchanged, ruleRevisionIds: [] }] },
      { ...args, items: [{ ...unchanged, ruleRevisionIds: [""] }] },
      {
        ...args,
        items: [{ ...unchanged, ruleRevisionIds: Array(17).fill("r") }],
      },
      { ...args, items: [unchanged, unchanged] },
      { ...args, items: [{ ...unchanged, surface: "" }] },
      { ...args, items: [{ ...unchanged, surface: "x".repeat(513) }] },
      { ...args, items: [{ ...unchanged, sceneIds: "scene-1" }] },
      { ...args, items: [{ ...unchanged, sceneIds: [""] }] },
      { ...args, items: [{ ...unchanged, sceneIds: Array(2_001).fill("s") }] },
      {
        ...args,
        items: [
          {
            proposalId: applied.proposalId,
            expectedRevisionId: applied.expectedRevisionId,
            surface: applied.surface,
            sceneIds: applied.sceneIds,
            ruleRevisionIds: applied.ruleRevisionIds,
            outcome: applied.outcome,
            reasonCode: applied.reasonCode,
            inheritReconciliationEnvelope:
              applied.inheritReconciliationEnvelope,
          },
        ],
      },
      {
        ...args,
        items: [
          {
            proposalId: applied.proposalId,
            expectedRevisionId: applied.expectedRevisionId,
            surface: applied.surface,
            sceneIds: applied.sceneIds,
            ruleRevisionIds: applied.ruleRevisionIds,
            outcome: applied.outcome,
            reasonCode: applied.reasonCode,
            payloadJson: applied.payloadJson,
          },
        ],
      },
      {
        ...args,
        items: [
          {
            ...applied,
            inheritReconciliationEnvelope: {
              ...applied.inheritReconciliationEnvelope,
              parentRevisionId: "other-revision",
            },
          },
        ],
      },
      {
        ...args,
        items: [
          {
            ...applied,
            inheritReconciliationEnvelope: {
              ...applied.inheritReconciliationEnvelope,
              unexpected: true,
            },
          },
        ],
      },
      { ...args, items: [{ ...applied, payloadJson: [] }] },
      {
        ...args,
        items: [{ ...applied, payloadJson: { body: "x".repeat(256 * 1024) } }],
      },
      { ...args, items: [{ ...unchanged, payloadJson: {} }] },
      { ...args, items: Array(2_001).fill(unchanged) },
    ]) {
      const invalid = await dispatchInvoke(
        "identity_correction_extraction_apply",
        invalidArgs,
        { backend, shell: noShell },
      );
      expect(invalid).toMatchObject({ ok: false });
    }
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("identity correction rule reapplication validates its exact Native payload", async () => {
    const result = {
      counts: {
        bound: 1,
        unbound: 13,
        restored: 2,
        unchanged: 3,
        conflict: 4,
        sceneSplit: 5,
        stale: 6,
        authorEdited: 7,
        heldByAuthor: 8,
        approved: 9,
        relatedDecided: 10,
        entryUnavailable: 11,
        unsupported: 12,
      },
    };
    const reapply = vi.fn(async () => JSON.stringify(result));
    const { backend } = fakeBackend({
      identityCorrectionRuleReapply: reapply,
    });
    const args = { projectId: "project-1", ruleRevisionId: "rule-r2" };
    expect(
      await dispatchInvoke("identity_correction_rule_reapply", args, {
        backend,
        shell: noShell,
      }),
    ).toEqual({ ok: true, value: result });
    expect(reapply).toHaveBeenCalledWith(args);

    for (const invalidArgs of [
      { ...args, extra: true },
      { ...args, projectId: "" },
      { ...args, ruleRevisionId: "" },
      { projectId: "project-1" },
    ]) {
      expect(
        await dispatchInvoke("identity_correction_rule_reapply", invalidArgs, {
          backend,
          shell: noShell,
        }),
      ).toMatchObject({ ok: false });
    }
    expect(reapply).toHaveBeenCalledTimes(1);
  });

  // ── foreshadow 20 コマンド（Phase 3 バッチ1） ──────────────────────────
  it("foreshadow_create / update / delete: payload・id+patch 写像、unit→null", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("foreshadow-request-1"),
      id: "foreshadow-request-1",
      title: "伏線",
      intent: null,
    };
    const created = await dispatchInvoke(
      "foreshadow_create",
      { payload },
      { backend, shell: noShell },
    );
    const patch = {
      ...mutationIdentity("foreshadow-update"),
      baseVersion: 0,
      title: "改名",
      intent: null,
    };
    const updated = await dispatchInvoke(
      "foreshadow_update",
      { id: "f1", patch },
      { backend, shell: noShell },
    );
    const deletePayload = {
      ...mutationIdentity("foreshadow-delete"),
      id: "f1",
      baseVersion: 1,
    };
    const deleted = await dispatchInvoke(
      "foreshadow_delete",
      { payload: deletePayload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "foreshadowCreate", args: [payload] },
      { method: "foreshadowUpdate", args: ["f1", patch] },
      {
        method: "foreshadowDelete",
        args: [deletePayload],
      },
    ]);
    expect(created).toEqual({
      ok: true,
      value: { id: "f1", project_id: "p1", title: "伏線" },
    });
    expect(updated).toEqual({
      ok: true,
      value: { id: "f1", project_id: "p1", title: "改名", version: 1 },
    });
    expect(deleted).toEqual({
      ok: true,
      value: {
        entityId: "f1",
        projectId: "p1",
        version: 1,
        changeEventUid: "ce1",
        undoJournalId: "uj1",
        maintenanceTransactionId: "foreshadow-delete-tx",
      },
    });
  });

  it("foreshadow の read 系: projectId / sceneId / chapterId / codexEntryId を写像し struct を parse", async () => {
    const { backend, calls } = fakeBackend();
    await dispatchInvoke(
      "foreshadow_list_with_labels",
      { projectId: "p1" },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "foreshadow_get_scene_info",
      { sceneId: "s1" },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "foreshadow_get_scene_context",
      { sceneId: "s1" },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "foreshadow_list_by_codex_entry",
      { codexEntryId: "c1" },
      { backend, shell: noShell },
    );
    const stats = await dispatchInvoke(
      "foreshadow_get_chapter_stats",
      { chapterId: "ch1" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "foreshadowListWithLabels", args: ["p1"] },
      { method: "foreshadowGetSceneInfo", args: ["s1"] },
      { method: "foreshadowGetSceneContext", args: ["s1"] },
      { method: "foreshadowListByCodexEntry", args: ["c1"] },
      { method: "foreshadowGetChapterStats", args: ["ch1"] },
    ]);
    expect(stats.ok).toBe(true);
  });

  it("foreshadow_get_setup / get: setupId・id を写像し行 or {foreshadow,setups} を parse", async () => {
    const { backend, calls } = fakeBackend();
    const setup = await dispatchInvoke(
      "foreshadow_get_setup",
      { setupId: "su1" },
      { backend, shell: noShell },
    );
    const detail = await dispatchInvoke(
      "foreshadow_get",
      { id: "f1" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "foreshadowGetSetup", args: ["su1"] },
      { method: "foreshadowGet", args: ["f1"] },
    ]);
    expect(setup).toEqual({ ok: true, value: { id: "su1", is_orphan: 0 } });
    expect(detail).toEqual({
      ok: true,
      value: { foreshadow: { id: "f1" }, setups: [] },
    });
  });

  it("foreshadow_link_codex / unlink_codex: foreshadowId+codexId 写像、unit→null", async () => {
    const { backend, calls } = fakeBackend();
    const linkPayload = {
      ...mutationIdentity("foreshadow-link"),
      foreshadowId: "f1",
      codexId: "c1",
      baseVersion: 0,
    };
    const link = await dispatchInvoke(
      "foreshadow_link_codex",
      { payload: linkPayload },
      { backend, shell: noShell },
    );
    const unlinkPayload = {
      ...mutationIdentity("foreshadow-unlink"),
      foreshadowId: "f1",
      codexId: "c1",
      baseVersion: 1,
    };
    await dispatchInvoke(
      "foreshadow_unlink_codex",
      { payload: unlinkPayload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "foreshadowLinkCodex", args: [linkPayload] },
      { method: "foreshadowUnlinkCodex", args: [unlinkPayload] },
    ]);
    expect(link).toEqual({
      ok: true,
      value: { id: "f1", project_id: "p1", version: 1 },
    });
  });

  it("foreshadow_set_setup_strength: mandatory payload は文字列と null を保持する", async () => {
    const { backend, calls } = fakeBackend();
    const strongPayload = {
      ...mutationIdentity("foreshadow-strength-set"),
      setupId: "su1",
      strength: "critical",
      baseVersion: 0,
    };
    await dispatchInvoke(
      "foreshadow_set_setup_strength",
      { payload: strongPayload },
      { backend, shell: noShell },
    );
    const clearPayload = {
      ...mutationIdentity("foreshadow-strength-clear"),
      setupId: "su1",
      strength: null,
      baseVersion: 1,
    };
    await dispatchInvoke(
      "foreshadow_set_setup_strength",
      { payload: clearPayload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "foreshadowSetSetupStrength",
        args: [strongPayload],
      },
      {
        method: "foreshadowSetSetupStrength",
        args: [clearPayload],
      },
    ]);
  });

  it("foreshadow_setup_create_ai: 12 個の flat 引数オブジェクトをそのまま渡す", async () => {
    const { backend, calls } = fakeBackend();
    const args = {
      ...mutationIdentity("foreshadow-setup-create"),
      id: "su1",
      foreshadowId: "f1",
      baseVersion: 0,
      sceneId: "s1",
      fromPos: 3,
      toPos: 7,
      kind: "designated_existing",
      strength: null,
      aiStrength: null,
      attribution: "ai",
      aiRationale: null,
      aiReasoning: null,
      lastEvaluatedAt: 1783664540830,
    };
    const env = await dispatchInvoke("foreshadow_setup_create_ai", args, {
      backend,
      shell: noShell,
    });
    expect(calls).toEqual([
      { method: "foreshadowSetupCreateAi", args: [args] },
    ]);
    expect(env).toEqual({
      ok: true,
      value: { id: "f1", project_id: "p1", version: 1 },
    });
  });

  it("foreshadow_resolve_orphan: {payload} を写像し Option<String> を parse（reinsert の new_id）", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("foreshadow-orphan-reinsert"),
      setupId: "su1",
      baseVersion: 0,
      action: "reinsert",
    };
    const env = await dispatchInvoke(
      "foreshadow_resolve_orphan",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "foreshadowResolveOrphan", args: [payload] },
    ]);
    expect(env).toEqual({
      ok: true,
      value: {
        setupId: "new-setup-id",
        foreshadow: { id: "f1", project_id: "p1", version: 1 },
      },
    });
  });

  it.each(["delete", "discard", "reanchor", "reinsert"])(
    "foreshadow_resolve_orphan は action %s を native へ渡す",
    async (action) => {
      const { backend, calls } = fakeBackend();
      const payload = {
        ...mutationIdentity("foreshadow-orphan-action"),
        setupId: "su1",
        baseVersion: 0,
        action,
      };
      const env = await dispatchInvoke(
        "foreshadow_resolve_orphan",
        { payload },
        { backend, shell: noShell },
      );
      expect(env.ok).toBe(true);
      expect(calls).toEqual([
        { method: "foreshadowResolveOrphan", args: [payload] },
      ]);
    },
  );

  it.each([undefined, "", "Discard", "remove"])(
    "foreshadow_resolve_orphan は知らない action（%s）を断る",
    async (action) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "foreshadow_resolve_orphan",
        {
          payload: {
            ...mutationIdentity("foreshadow-orphan-action"),
            setupId: "su1",
            baseVersion: 0,
            action,
          },
        },
        { backend, shell: noShell },
      );
      expect(env).toMatchObject({
        ok: false,
        error: expect.stringContaining("action"),
      });
      expect(calls).toEqual([]);
    },
  );

  it("foreshadow_save_anchors_for_scene: sceneId+setups+payoffs+docContentSize(number) を写像", async () => {
    const { backend, calls } = fakeBackend();
    const setups = [
      {
        id: "su1",
        foreshadowId: "f1",
        baseVersion: 0,
        sceneId: "s1",
        fromPos: 1,
        toPos: 5,
      },
    ];
    const payoffs: unknown[] = [];
    const baseVersions = { f1: 0 };
    const payload = {
      ...mutationIdentity("foreshadow-anchors-save"),
      sceneId: "s1",
      setups,
      payoffs,
      baseVersions,
      docContentSize: 2,
    };
    const env = await dispatchInvoke(
      "foreshadow_save_anchors_for_scene",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "foreshadowSaveAnchorsForScene",
        args: [payload],
      },
    ]);
    expect(env).toEqual({
      ok: true,
      value: [{ id: "f1", project_id: "p1", version: 1 }],
    });
  });

  it("foreshadow_load_anchors_for_scene: sceneId を写像し camelCase mark 配列を parse", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "foreshadow_load_anchors_for_scene",
      { sceneId: "s1" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "foreshadowLoadAnchorsForScene", args: ["s1"] },
    ]);
    expect(env).toEqual({
      ok: true,
      value: [
        {
          from: 10,
          to: 20,
          markName: "foreshadowSetup",
          attrs: { setupId: "su1", foreshadowId: "f1" },
        },
      ],
    });
  });

  it("foreshadow_save_anchors_for_scene: docContentSize 非 number は invalid args（backend 未呼び出し）", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "foreshadow_save_anchors_for_scene",
      { sceneId: "s1", setups: [], payoffs: [] },
      { backend, shell: noShell },
    );
    expect(calls).toHaveLength(0);
    expect(env.ok).toBe(false);
  });

  // ── agent_writes 20 コマンド（Phase 3 バッチ1） ────────────────────────
  it("agent_writes: すべて単一 {payload} を素通しし AgentWriteResult を parse", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "codex-request-1",
      eventUid: "codex-event-1",
      origin: "ai-apply",
      authorityRoute: "interactive-agent-command",
      caller: "chat-tool-executor",
      controls: [
        "knowledge-write-policy",
        "stable-request-id",
        "agent-provenance",
        "field-authority",
        "typed-writer",
        "occ",
        "undo-journal",
        "change-event",
        "change-feed",
      ],
      provenance: {
        requestId: "codex-request-1",
        traceId: "codex-trace-1",
      },
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      entryId: "codex-request-1",
      projectId: "p1",
      sessionId: "s1",
      name: "太郎",
    };
    const created = await dispatchInvoke(
      "agent_codex_create",
      { payload },
      { backend, shell: noShell },
    );
    // link/unlink・relation add/remove も FE 側は同じ {payload} 契約。
    const linked = await dispatchInvoke(
      "agent_scene_event_link",
      {
        payload: {
          requestId: "scene-link-request-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          sceneId: "sc1",
        },
      },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "agentCodexCreate", args: [payload] },
      {
        method: "agentSceneEventLink",
        args: [
          {
            requestId: "scene-link-request-1",
            projectId: "p1",
            sessionId: "s1",
            eventId: "e1",
            sceneId: "sc1",
          },
        ],
      },
    ]);
    expect(created).toEqual({
      ok: true,
      value: {
        entityId: "e1",
        version: 1,
        changeEventUid: "ce1",
        undoJournalId: "uj1",
      },
    });
    expect(linked.ok).toBe(true);
  });

  function agentCodexPayload() {
    return {
      requestId: "mutate-request-1",
      eventUid: "mutate-event-1",
      origin: "ai-apply",
      authorityRoute: "interactive-agent-command",
      caller: "chat-tool-executor",
      controls: [
        "knowledge-write-policy",
        "stable-request-id",
        "agent-provenance",
        "field-authority",
        "typed-writer",
        "occ",
        "undo-journal",
        "change-event",
        "change-feed",
      ],
      provenance: {
        requestId: "mutate-request-1",
        traceId: "mutate-trace-1",
      },
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      projectId: "p1",
      sessionId: "s1",
      entryId: "e1",
    };
  }

  it.each(["agent_codex_create", "agent_codex_update", "agent_codex_mutate"])(
    "%s はどの深さの summaryForm も拒む",
    async (command) => {
      const { backend, calls } = fakeBackend();
      const payload = agentCodexPayload();
      const send = (extra: Record<string, unknown>) =>
        dispatchInvoke(
          command,
          { payload: { ...payload, ...extra } },
          { backend, shell: noShell },
        );
      expect(await send({})).toMatchObject({ ok: true });
      for (const extra of [
        { summaryForm: "stored" },
        { fields: { summaryForm: "stored" } },
        { fields: [{ summaryForm: null }] },
        { fields: { summaryForm: null } },
        { items: [{ summaryForm: "stored" }] },
      ]) {
        expect.soft(await send(extra)).toMatchObject({
          ok: false,
          error: expect.stringContaining(
            `invalid args \`summaryForm\` for command \`${command}\``,
          ),
        });
      }
      expect(calls).toHaveLength(1);
    },
  );

  describe.each(["codex_create", "codex_update"])(
    "%s の summaryForm",
    (command) => {
      const identity = mutationIdentity("summary");
      const replay = {
        ...identity,
        authorityRoute: "history-replay",
        origin: "redo",
        caller: "undo-redo-command",
        controls: [
          "original-transaction",
          "journal-lineage",
          "typed-writer",
          "occ",
          "change-event",
          "change-feed",
        ],
        originalTransactionId: "transaction",
        undoJournalId: "journal",
      };
      it("指定なしと文字列の保存値をそのまま渡す", async () => {
        const { backend, calls } = fakeBackend();
        for (const payload of [
          identity,
          replay,
          { ...identity, summary: "文字" },
          { ...replay, summary: "文字" },
          { ...identity, summary: "文書", summaryForm: "stored" },
          { ...identity, summaryForm: "stored", summary: "" },
        ]) {
          expect(
            await dispatchInvoke(
              command,
              { payload },
              { backend, shell: noShell },
            ),
          ).toMatchObject({ ok: true });
          expect(calls.at(-1)?.args).toStrictEqual([payload]);
        }
      });
      it.each([
        ...["text", "", 0, false, null, undefined].map((summaryForm) => ({
          ...identity,
          summaryForm,
          summary: "文",
        })),
        { ...identity, summaryForm: "stored" },
        { ...identity, summaryForm: "stored", summary: null },
        { ...identity, summaryForm: "stored", summary: 1 },
        { ...replay, summaryForm: "stored", summary: "文" },
      ])(
        "$origin: $summaryForm と $summary の組み合わせを拒む",
        async (payload) => {
          const { backend, calls } = fakeBackend();
          expect(
            await dispatchInvoke(
              command,
              { payload },
              { backend, shell: noShell },
            ),
          ).toMatchObject({
            ok: false,
            error: expect.stringContaining(
              `invalid args \`summaryForm\` for command \`${command}\``,
            ),
          });
          expect(calls).toHaveLength(0);
        },
      );
    },
  );

  it("codex_mutate は summaryForm をそのまま渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = { ...mutationIdentity("phase"), summaryForm: "stored" };
    expect(
      await dispatchInvoke(
        "codex_mutate",
        { payload },
        { backend, shell: noShell },
      ),
    ).toMatchObject({ ok: true });
    expect(calls).toEqual([{ method: "codexMutate", args: [payload] }]);
  });

  // No tool or wrapper calls agent_codex_mutate, so Main issues no capability
  // for it. Its refusal of the scan import flag is pinned at this layer.
  it("agent_codex_mutate: requireScanStaging はどの深さでも拒み、backend を呼ばない", async () => {
    const { backend, calls } = fakeBackend();
    const payload = agentCodexPayload();
    const send = (extra: Record<string, unknown>) =>
      dispatchInvoke(
        "agent_codex_mutate",
        { payload: { ...payload, ...extra } },
        { backend, shell: noShell },
      );
    expect(await send({})).toMatchObject({ ok: true });
    for (const extra of [
      { requireScanStaging: true },
      { requireScanStaging: false },
      { fields: { requireScanStaging: true } },
    ]) {
      const envelope = await send(extra);
      expect(envelope.ok).toBe(false);
      expect(JSON.stringify(envelope)).toContain(
        "invalid args `requireScanStaging`",
      );
    }
    expect(calls.map((call) => call.method)).toEqual(["agentCodexMutate"]);
  });

  it("codex_mutate は段階のやり直しの指定をそのまま渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("summary-replay"),
      origin: "redo",
      authorityRoute: "history-replay",
      caller: "undo-redo-command",
      controls: [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      originalTransactionId: "transaction",
      undoJournalId: "journal",
      summaryForm: "stored",
      summaryOverride: "概要",
    };
    expect(
      await dispatchInvoke(
        "codex_mutate",
        { payload },
        { backend, shell: noShell },
      ),
    ).toMatchObject({ ok: true });
    expect(calls).toEqual([{ method: "codexMutate", args: [payload] }]);
  });

  it("renderer Codex alias: human-direct writer is mapped separately from Agent command", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      ...mutationIdentity("renderer-codex-create"),
      entryId: "renderer-entry-1",
      typeSlug: "character",
      name: "太郎",
    };
    const created = await dispatchInvoke(
      "codex_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([{ method: "codexCreate", args: [payload] }]);
    expect(created).toEqual({
      ok: true,
      value: {
        entityId: "e1",
        version: 1,
        changeEventUid: "ce1",
        undoJournalId: "uj1",
      },
    });
  });

  it("画面の削除と復元で紐づけの指示と応答を個別に検査する", async () => {
    const { backend } = fakeBackend();
    const identity = mutationIdentity("delete");
    const linkSnapshot = { receiptId: "receipt", count: 2, unreadable: 1 };
    const wire = { version: 1, deletedPhases: [], linkSnapshot };
    const codexDelete = vi.fn(async () => JSON.stringify(wire));
    const scene = { ...linkSnapshot, sceneId: "s" };
    const treeNodeDelete = vi.fn(async () =>
      JSON.stringify({
        sceneLinkSnapshots: [scene, { ...scene, unreadable: -1 }],
      }),
    );
    const skipped = { kind: "tag", reason: "missing", count: 1 };
    const codexCreate = vi.fn(async () =>
      JSON.stringify({
        skippedLinks: [skipped, { ...skipped, reason: "invalid" }],
        linksExpired: "yes",
        brokenLinks: ["entryHidden", null, "unknown", "phaseHidden"],
      }),
    );
    const handlers = {
      backend: { ...backend, codexDelete, codexCreate, treeNodeDelete },
      shell: noShell,
    };
    const payload = { ...identity, collectLinks: true };
    expect(await dispatchInvoke("codex_delete", { payload }, handlers)).toEqual(
      { ok: true, value: wire },
    );
    expect(codexDelete).toHaveBeenCalledWith(payload);
    codexDelete.mockResolvedValueOnce(
      JSON.stringify({
        ...wire,
        linkSnapshot: { ...linkSnapshot, count: null },
      }),
    );
    expect(
      await dispatchInvoke(
        "codex_delete",
        { payload: { ...identity, collectLinks: "true" } },
        handlers,
      ),
    ).toEqual({ ok: true, value: { version: 1, deletedPhases: [] } });
    expect(codexDelete).toHaveBeenLastCalledWith(identity);
    expect(
      await dispatchInvoke(
        "tree_node_delete",
        { payload: { ...payload, nodeId: "s" } },
        handlers,
      ),
    ).toEqual({ ok: true, value: { sceneLinkSnapshots: [scene] } });
    expect(
      await dispatchInvoke(
        "codex_create",
        { payload: { ...identity, linkReceiptId: [] } },
        handlers,
      ),
    ).toEqual({
      ok: true,
      value: {
        skippedLinks: [skipped],
        brokenLinks: ["entryHidden", "phaseHidden"],
      },
    });
    expect(codexCreate).toHaveBeenCalledWith(identity);
  });

  it("手動削除の応答に段階と付箋の控えを添える", async () => {
    const { backend } = fakeBackend();
    const payload = {
      ...mutationIdentity("delete"),
      entryId: "entry",
      baseVersion: 1,
    };
    const base = {
      entityId: "entry",
      version: 1,
      changeEventUid: "event-delete",
      maintenanceTransactionId: "transaction",
      undoJournalId: "journal",
    };
    const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-02" };
    const phase = {
      ...dates,
      id: "phase",
      entryId: payload.entryId,
      label: "後半",
      anchorNodeId: null,
      contextModeOverride: "hidden",
      summaryOverride: null,
      contentOverride: null,
      version: 1,
      detailOverrides: [{ definitionId: "fact", value: null }],
    };
    const sticky = {
      ...dates,
      id: "note",
      projectId: payload.projectId,
      documentKey: { kind: "codex", id: payload.entryId, phaseId: phase.id },
      body: "memo",
      paletteId: "paper",
      colorSlot: 0,
      inlineOffset: 1.5,
      blockOffset: -2,
      zIndex: -1,
      version: 0,
    };
    const receipt = {
      ...base,
      deletedPhases: [phase],
      deletedStickies: [sticky],
      deletedStickiesUnreadable: true,
    };
    const codexDelete = vi.fn(async () => JSON.stringify(receipt));
    const handlers = { backend: { ...backend, codexDelete }, shell: noShell };
    expect(await dispatchInvoke("codex_delete", { payload }, handlers)).toEqual(
      {
        ok: true,
        value: receipt,
      },
    );
    expect(codexDelete).toHaveBeenCalledWith(payload);
    const denied = await dispatchInvoke(
      "agent_codex_delete",
      { payload },
      handlers,
    );
    expect(denied.ok).toBe(false);
    expect(codexDelete).toHaveBeenCalledTimes(1);

    for (const [wire, expected] of [
      [base, base],
      [{ ...base, deletedPhases: {}, deletedStickies: null }, base],
      [
        {
          ...receipt,
          deletedPhases: [
            phase,
            { ...phase, detailOverrides: [{ definitionId: 1 }] },
          ],
        },
        { ...base, deletedStickies: [sticky], deletedStickiesUnreadable: true },
      ],
      [
        {
          ...receipt,
          deletedStickies: [{ ...sticky, documentKey: { kind: "scene" } }],
          deletedStickiesUnreadable: "true",
        },
        { ...base, deletedPhases: [phase] },
      ],
      [{ ...base, deletedStickies: [{ ...sticky, inlineOffset: null }] }, base],
    ]) {
      codexDelete.mockResolvedValueOnce(JSON.stringify(wire));
      expect(
        await dispatchInvoke("codex_delete", { payload }, handlers),
      ).toStrictEqual({ ok: true, value: expected });
    }
  });

  it("renderer Chronicle aliases dispatch to their non-Agent N-API methods", async () => {
    const { backend, calls } = fakeBackend();
    const identity = mutationIdentity("renderer-chronicle-1");
    const cases = [
      {
        command: "codex_mutate",
        method: "codexMutate",
        payload: { ...identity, operation: "relation.create" },
      },
      {
        command: "event_create",
        method: "eventCreate",
        payload: {
          requestId: "renderer-event-create-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
        },
      },
      {
        command: "event_update",
        method: "eventUpdate",
        payload: {
          requestId: "renderer-event-update-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          baseVersion: 0,
        },
      },
      {
        command: "event_delete",
        method: "eventDelete",
        payload: {
          requestId: "renderer-event-delete-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          baseVersion: 0,
        },
      },
      {
        command: "chronicle_bulk_mutate",
        method: "chronicleBulkMutate",
        payload: {
          requestId: "renderer-bulk-1",
          projectId: "p1",
          sessionId: "s1",
          operations: [{ kind: "eventDelete", eventId: "e1", baseVersion: 0 }],
        },
      },
      {
        command: "event_participants_set",
        method: "eventParticipantsSet",
        payload: {
          requestId: "renderer-participants-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          baseVersion: 0,
          codexEntryIds: [],
        },
      },
      {
        command: "scene_event_link",
        method: "sceneEventLink",
        payload: {
          requestId: "renderer-link-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          sceneId: "s1",
        },
      },
      {
        command: "scene_event_link_batch",
        method: "sceneEventLinkBatch",
        payload: {
          requestId: "renderer-link-batch-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          sceneIds: ["s1"],
        },
      },
      {
        command: "scene_event_unlink",
        method: "sceneEventUnlink",
        payload: {
          requestId: "renderer-unlink-1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          sceneId: "s1",
        },
      },
      {
        command: "event_relation_add",
        method: "eventRelationAdd",
        payload: {
          requestId: "renderer-relation-add-1",
          projectId: "p1",
          sessionId: "s1",
          causeEventId: "e1",
          effectEventId: "e2",
        },
      },
      {
        command: "event_relation_remove",
        method: "eventRelationRemove",
        payload: {
          requestId: "renderer-relation-remove-1",
          projectId: "p1",
          sessionId: "s1",
          causeEventId: "e1",
          effectEventId: "e2",
        },
      },
    ] as const;

    for (const testCase of cases) {
      const result = await dispatchInvoke(
        testCase.command,
        { payload: testCase.payload },
        { backend, shell: noShell },
      );
      expect(result.ok).toBe(true);
      expect(calls).toContainEqual({
        method: testCase.method,
        args: [testCase.payload],
      });
    }
  });

  it("agent_event_create: required identity を検証して N-API へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "event-create-request-1",
      projectId: "p1",
      sessionId: "s1",
      eventId: "event-1",
      title: "Arrival",
    };
    const env = await dispatchInvoke(
      "agent_event_create",
      { payload },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentEventCreate",
      args: [payload],
    });
  });

  it.each([
    "agent_event_update",
    "agent_event_delete",
    "agent_event_set_participants",
  ])("%s: baseVersion 欠落は N-API を呼ばず拒否する", async (command) => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      command,
      {
        payload: {
          requestId: `${command}-request-1`,
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          ...(command === "agent_event_set_participants"
            ? { codexEntryIds: [] }
            : {}),
        },
      },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    if (!env.ok) expect(env.error).toContain("baseVersion");
    expect(calls).toHaveLength(0);
  });

  it("agent_event_update: 非負整数 baseVersion を N-API へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "event-update-request-1",
      projectId: "p1",
      sessionId: "s1",
      eventId: "e1",
      baseVersion: 7,
      title: "updated",
    };
    const env = await dispatchInvoke(
      "agent_event_update",
      { payload },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentEventUpdate",
      args: [payload],
    });
  });

  it("agent_foreshadow_update: stable requestId を必須化して N-API へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "foreshadow-update-request-1",
      eventUid: "foreshadow-update-event-1",
      origin: "ai-apply",
      authorityRoute: "interactive-agent-command",
      caller: "chat-tool-executor",
      controls: [
        "knowledge-write-policy",
        "stable-request-id",
        "agent-provenance",
        "field-authority",
        "typed-writer",
        "occ",
        "undo-journal",
        "change-event",
        "change-feed",
      ],
      provenance: {
        requestId: "foreshadow-update-request-1",
        traceId: "foreshadow-update-trace-1",
      },
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      projectId: "p1",
      sessionId: "s1",
      foreshadowId: "f1",
      baseVersion: 2,
      title: "updated",
    };
    const accepted = await dispatchInvoke(
      "agent_foreshadow_update",
      { payload },
      { backend, shell: noShell },
    );
    expect(accepted.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentForeshadowUpdate",
      args: [payload],
    });

    const rejected = fakeBackend();
    const missingRequest = await dispatchInvoke(
      "agent_foreshadow_update",
      { payload: { ...payload, requestId: undefined } },
      { backend: rejected.backend, shell: noShell },
    );
    expect(missingRequest.ok).toBe(false);
    if (!missingRequest.ok) expect(missingRequest.error).toContain("requestId");
    expect(rejected.calls).toHaveLength(0);
  });

  it("agent_foreshadow_create: stable requestId を必須化して N-API へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "foreshadow-create-request-1",
      projectId: "p1",
      sessionId: "s1",
      eventUid: "foreshadow-create-event-1",
      origin: "ai-apply",
      authorityRoute: "interactive-agent-command",
      caller: "chat-tool-executor",
      controls: [
        "knowledge-write-policy",
        "stable-request-id",
        "agent-provenance",
        "field-authority",
        "typed-writer",
        "occ",
        "undo-journal",
        "change-event",
        "change-feed",
      ],
      provenance: {
        requestId: "foreshadow-create-request-1",
        traceId: "foreshadow-create-trace-1",
      },
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      foreshadowId: "f1",
      title: "created",
      secret: true,
    };
    const accepted = await dispatchInvoke(
      "agent_foreshadow_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(accepted.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentForeshadowCreate",
      args: [payload],
    });

    const rejected = fakeBackend();
    const missingRequest = await dispatchInvoke(
      "agent_foreshadow_create",
      { payload: { ...payload, requestId: undefined } },
      { backend: rejected.backend, shell: noShell },
    );
    expect(missingRequest.ok).toBe(false);
    if (!missingRequest.ok) expect(missingRequest.error).toContain("requestId");
    expect(rejected.calls).toHaveLength(0);
  });

  it("agent_snippet_create: stable requestId を必須化して N-API へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "snippet-create-request-1",
      eventUid: "snippet-create-request-1:event",
      origin: "ai-apply",
      authorityRoute: "interactive-agent-command",
      caller: "chat-tool-executor",
      controls: [
        "knowledge-write-policy",
        "stable-request-id",
        "agent-provenance",
        "field-authority",
        "typed-writer",
        "occ",
        "undo-journal",
        "change-event",
        "change-feed",
      ],
      provenance: {
        requestId: "snippet-create-request-1",
        traceId: "snippet-create-request-1:trace",
      },
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      projectId: "p1",
      sessionId: "s1",
      snippetId: "snippet-1",
      title: "Excerpt",
    };
    const accepted = await dispatchInvoke(
      "agent_snippet_create",
      { payload },
      { backend, shell: noShell },
    );
    expect(accepted.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentSnippetCreate",
      args: [payload],
    });

    const rejected = fakeBackend();
    const missingRequest = await dispatchInvoke(
      "agent_snippet_create",
      { payload: { ...payload, requestId: undefined } },
      { backend: rejected.backend, shell: noShell },
    );
    expect(missingRequest.ok).toBe(false);
    if (!missingRequest.ok) expect(missingRequest.error).toContain("requestId");
    expect(rejected.calls).toHaveLength(0);
  });

  it.each([
    [
      "snippet_create",
      "snippetCreate",
      { title: "Excerpt", content: "{}", contentSource: "human" },
    ],
    ["snippet_update", "snippetUpdate", { baseVersion: 1, title: "Revised" }],
    ["snippet_delete", "snippetDelete", { baseVersion: 1 }],
  ] as const)(
    "%s: canonical identity と typed payload を検証して N-API へ渡す",
    async (command, method, operationPayload) => {
      const { backend, calls } = fakeBackend();
      const payload = {
        requestId: `${command}-request-1`,
        projectId: "p1",
        sessionId: "s1",
        eventUid: `${command}-event-1`,
        origin: "human",
        authorityRoute: "human-direct",
        caller: "manual-wrapper",
        controls: [
          "runtime-policy",
          "actor-context",
          "typed-writer",
          "occ",
          "change-event",
          "change-feed",
        ],
        provenance: null,
        writesAuthorityProtectedField: false,
        originalTransactionId: null,
        undoJournalId: null,
        snippetId: "snippet-1",
        ...operationPayload,
      };
      const accepted = await dispatchInvoke(
        command,
        { payload },
        { backend, shell: noShell },
      );
      expect(accepted.ok).toBe(true);
      expect(calls).toContainEqual({ method, args: [payload] });

      if (command === "snippet_delete") {
        for (const [input, kept] of [
          [{ usageCount: 3, sourceChatMessageId: 7 }, { usageCount: 3 }],
          [
            { usageCount: "3", sourceChatMessageId: "m" },
            { sourceChatMessageId: "m" },
          ],
          [
            { usageCount: -1, sourceChatMessageId: null },
            { sourceChatMessageId: null },
          ],
        ]) {
          backend.snippetDelete = async () =>
            JSON.stringify({ undoJournalId: "j", ...input });
          expect(
            await dispatchInvoke(
              command,
              { payload },
              { backend, shell: noShell },
            ),
          ).toEqual({
            ok: true,
            value: { undoJournalId: "j", ...kept },
          });
        }
      }

      const rejected = fakeBackend();
      const historyPayload = {
        ...payload,
        origin: "undo",
        originalTransactionId: "maintenance-tx-1",
        undoJournalId: "journal-1",
      };
      const history = await dispatchInvoke(
        command,
        { payload: historyPayload },
        { backend: rejected.backend, shell: noShell },
      );
      expect(history.ok).toBe(false);
      if (!history.ok) expect(history.error).toContain("Native Undo Journal");
      expect(rejected.calls).toHaveLength(0);
    },
  );

  it("snippet_update: empty patch と負の OCC token を fail-closed に拒否する", async () => {
    const canonical = {
      requestId: "snippet-update-request-1",
      projectId: "p1",
      sessionId: "s1",
      eventUid: "snippet-update-event-1",
      origin: "human",
      authorityRoute: "human-direct",
      caller: "manual-wrapper",
      controls: [
        "runtime-policy",
        "actor-context",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
      provenance: null,
      writesAuthorityProtectedField: false,
      originalTransactionId: null,
      undoJournalId: null,
      snippetId: "snippet-1",
      baseVersion: 1,
    };
    const empty = fakeBackend();
    const emptyResult = await dispatchInvoke(
      "snippet_update",
      { payload: canonical },
      { backend: empty.backend, shell: noShell },
    );
    expect(emptyResult.ok).toBe(false);
    expect(empty.calls).toHaveLength(0);

    const negative = fakeBackend();
    const negativeResult = await dispatchInvoke(
      "snippet_update",
      { payload: { ...canonical, baseVersion: -1, title: "x" } },
      { backend: negative.backend, shell: noShell },
    );
    expect(negativeResult.ok).toBe(false);
    expect(negative.calls).toHaveLength(0);
  });

  it.each([
    "agent_event_create",
    "agent_event_update",
    "agent_event_delete",
    "agent_event_set_participants",
    "agent_scene_event_link",
    "agent_scene_event_unlink",
    "agent_event_relation_add",
    "agent_event_relation_remove",
  ])("%s: requestId 欠落は N-API を呼ばず拒否する", async (command) => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      command,
      {
        payload: {
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          baseVersion: 0,
          sceneId: "scene-1",
          causeEventId: "event-a",
          effectEventId: "event-b",
          ...(command === "agent_event_set_participants"
            ? { codexEntryIds: [] }
            : {}),
        },
      },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    if (!env.ok) expect(env.error).toContain("requestId");
    expect(calls).toHaveLength(0);
  });

  it("agent_scene_event_link: 未知のkindはN-API前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const result = await dispatchInvoke(
      "agent_scene_event_link",
      {
        payload: {
          requestId: "r1",
          projectId: "p1",
          sessionId: "s1",
          sceneId: "scene-1",
          eventId: "event-1",
          kind: "unknown",
        },
      },
      { backend, shell: noShell },
    );
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("agent_scene_event_set_kind は画面の3値だけを Native に渡す", async () => {
    const command = "agent_scene_event_set_kind";
    const { backend, calls } = fakeBackend();
    const payload = {
      ...bindCanonicalAuthorityContext(
        {
          requestId: "r",
          projectId: "p",
          sessionId: "s",
          sceneId: "scene",
          eventId: "event",
          origin: "human",
          surface: "manual",
        },
        "human-direct",
      ),
      caller: "manual-wrapper",
      kind: "draw",
    };
    const invoke = (patch: Record<string, unknown>) =>
      dispatchInvoke(
        command,
        { payload: { ...payload, ...patch } },
        { backend, shell: noShell },
      );
    for (const patch of [
      { kind: null },
      { kind: "Draw" },
      { kind: " touch" },
      { sceneId: "" },
      { eventId: "" },
      { authorityRoute: "interactive-agent-command" },
      { origin: "ai-apply" },
    ])
      expect((await invoke(patch)).ok).toBe(false);
    const aiResult = await invoke({
      ...bindCanonicalAuthorityContext(
        { ...payload, origin: "ai-apply" },
        "interactive-agent-command",
      ),
      caller: "manual-wrapper",
    });
    expect(aiResult).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "interactive-agent-command is not allowed",
      ),
    });
    expect(calls).toHaveLength(0);
    for (const kind of ["draw", "touch", "unclassified"]) {
      expect((await invoke({ kind })).ok).toBe(true);
      expect(calls).toContainEqual({
        method: "agentSceneEventSetKind",
        args: [{ ...payload, kind }],
      });
    }
    expect(
      await dispatchInvoke(
        command,
        { payload },
        { shell: noShell, backend: null },
      ),
    ).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} ${command}`,
    });
  });

  it("agent_scene_event_link_batch: validated payloadを1回だけN-APIへ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "scene-link-batch-request-1",
      projectId: "p1",
      sessionId: "session-1",
      surface: "manual",
      eventId: "event-1",
      // Domain writers canonicalize order and duplicates for stable retries.
      sceneIds: ["scene-2", "scene-1", "scene-2"],
    };

    const env = await dispatchInvoke(
      "agent_scene_event_link_batch",
      { payload },
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: {
        entityId: "e1",
        version: 1,
        changeEventUid: "ce1",
        undoJournalId: "uj1",
      },
    });
    expect(calls).toContainEqual({
      method: "agentSceneEventLinkBatch",
      args: [payload],
    });
  });

  it.each([
    [
      "requestId欠落",
      { projectId: "p1", sessionId: "s1", eventId: "e1", sceneIds: ["sc1"] },
    ],
    [
      "空sceneIds",
      {
        requestId: "r1",
        projectId: "p1",
        sessionId: "s1",
        eventId: "e1",
        sceneIds: [],
      },
    ],
    [
      "空sceneId",
      {
        requestId: "r1",
        projectId: "p1",
        sessionId: "s1",
        eventId: "e1",
        sceneIds: [""],
      },
    ],
  ])(
    "agent_scene_event_link_batch: %sはbackendを呼ばず拒否する",
    async (_label, payload) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "agent_scene_event_link_batch",
        { payload },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(calls).toHaveLength(0);
    },
  );

  it("agent_scene_event_link_batch: 10000件を超えるpayloadはbackend前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "agent_scene_event_link_batch",
      {
        payload: {
          requestId: "r-oversized",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          sceneIds: Array.from({ length: 10_001 }, (_, index) => `sc-${index}`),
        },
      },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("agent_scene_event_link_batch: backend不在を明示エラーにする", async () => {
    const env = await dispatchInvoke(
      "agent_scene_event_link_batch",
      {
        payload: {
          requestId: "r1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          sceneIds: ["sc1"],
        },
      },
      { backend: null, shell: noShell },
    );

    expect(env).toEqual({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} agent_scene_event_link_batch`,
      errorInfo: {
        code: "IPC_BACKEND_UNAVAILABLE",
        message: `${IPC_BACKEND_UNAVAILABLE_MARKER} agent_scene_event_link_batch`,
        outcome: "failed",
        retryable: false,
      },
    });
  });

  it("agent_scene_event_link_batch: 旧native bindingのmethod欠落を明示エラーにする", async () => {
    const { backend, calls } = fakeBackend({
      agentSceneEventLinkBatch: undefined,
    });
    const env = await dispatchInvoke(
      "agent_scene_event_link_batch",
      {
        payload: {
          requestId: "r1",
          projectId: "p1",
          sessionId: "s1",
          eventId: "e1",
          sceneIds: ["sc1"],
        },
      },
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method agentSceneEventLinkBatch`,
    });
    expect(calls).toHaveLength(0);
  });

  it("agent_chronicle_bulk_mutate: mixed operations を検証して N-API へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "chronicle-bulk-request-1",
      projectId: "p1",
      sessionId: "s1",
      surface: "manual",
      operations: [
        { kind: "eventDelete", eventId: "e1", baseVersion: 7 },
        {
          kind: "eventSetLane",
          eventId: "e2",
          baseVersion: 2,
          primaryCodexId: "c1",
          laneGroup: null,
        },
        {
          kind: "sceneSetPov",
          sceneId: "sc1",
          baseUpdatedAt: "2026-07-29T00:00:00.000Z",
          povCharacterId: null,
        },
        {
          kind: "eventSetDate",
          eventId: "e3",
          baseVersion: 4,
          startTime: -2,
          startMinute: 1439,
          startGranularity: "time",
          endTime: null,
          endMinute: null,
          endGranularity: "none",
        },
        {
          kind: "sceneSetDate",
          sceneId: "sc2",
          baseUpdatedAt: "2026-07-29T00:00:01.000Z",
          startTime: 12,
          startMinute: null,
          startGranularity: "day",
          endTime: 13,
          endMinute: null,
          endGranularity: "day",
        },
      ],
    };
    const env = await dispatchInvoke(
      "agent_chronicle_bulk_mutate",
      { payload },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentChronicleBulkMutate",
      args: [payload],
    });
  });

  it("agent_chronicle_bulk_mutate: 501 operationsも一つのpayloadとして通す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "chronicle-bulk-501",
      projectId: "p1",
      sessionId: "s1",
      surface: "manual",
      operations: Array.from({ length: 501 }, (_, index) => ({
        kind: "eventDelete",
        eventId: `event-${index}`,
        baseVersion: 1,
      })),
    };

    const env = await dispatchInvoke(
      "agent_chronicle_bulk_mutate",
      { payload },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentChronicleBulkMutate",
      args: [payload],
    });
  });

  it("agent_chronicle_bulk_mutate: 8 MiB超のpayloadはbackend前に拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "agent_chronicle_bulk_mutate",
      {
        payload: {
          requestId: "chronicle-bulk-oversized",
          projectId: "p1",
          sessionId: "s1",
          operations: [
            {
              kind: "eventDelete",
              eventId: "e".repeat(8 * 1024 * 1024),
              baseVersion: 1,
            },
          ],
        },
      },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(false);
    if (!env.ok) expect(env.error).toContain("8 MiB");
    expect(calls).toHaveLength(0);
  });

  it("agent_chronicle_bulk_mutate: 旧native bindingのmethod欠落を明示エラーにする", async () => {
    const { backend, calls } = fakeBackend({
      agentChronicleBulkMutate: undefined,
    });
    const env = await dispatchInvoke(
      "agent_chronicle_bulk_mutate",
      {
        payload: {
          requestId: "chronicle-bulk-old-binding-request",
          projectId: "p1",
          sessionId: "s1",
          operations: [{ kind: "eventDelete", eventId: "e1", baseVersion: 7 }],
        },
      },
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method agentChronicleBulkMutate`,
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["empty operations", { operations: [] }],
    [
      "missing event version",
      { operations: [{ kind: "eventDelete", eventId: "e1" }] },
    ],
    [
      "duplicate target",
      {
        operations: [
          { kind: "eventDelete", eventId: "e1", baseVersion: 1 },
          { kind: "eventClearDate", eventId: "e1", baseVersion: 1 },
        ],
      },
    ],
    [
      "missing scene token",
      {
        operations: [
          {
            kind: "sceneClearDate",
            sceneId: "sc1",
          },
        ],
      },
    ],
    [
      "missing lane field",
      {
        operations: [
          {
            kind: "eventSetLane",
            eventId: "e1",
            baseVersion: 1,
            primaryCodexId: null,
          },
        ],
      },
    ],
    [
      "invalid pov",
      {
        operations: [
          {
            kind: "sceneSetPov",
            sceneId: "sc1",
            baseUpdatedAt: "2026-07-29T00:00:00.000Z",
            povCharacterId: "",
          },
        ],
      },
    ],
    [
      "invalid absolute date minute",
      {
        operations: [
          {
            kind: "eventSetDate",
            eventId: "e1",
            baseVersion: 1,
            startTime: 10,
            startMinute: 1440,
            startGranularity: "time",
            endTime: null,
            endMinute: null,
            endGranularity: "none",
          },
        ],
      },
    ],
    [
      "missing absolute scene date field",
      {
        operations: [
          {
            kind: "sceneSetDate",
            sceneId: "sc1",
            baseUpdatedAt: "2026-07-29T00:00:00.000Z",
            startTime: 10,
            startMinute: null,
            startGranularity: "day",
            endTime: null,
            endMinute: null,
          },
        ],
      },
    ],
  ])(
    "agent_chronicle_bulk_mutate: %s は backend を呼ばず拒否する",
    async (_label, invalid) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "agent_chronicle_bulk_mutate",
        {
          payload: {
            requestId: "chronicle-bulk-invalid-request",
            projectId: "p1",
            sessionId: "s1",
            ...invalid,
          },
        },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(calls).toHaveLength(0);
    },
  );

  it("agent_apply_undo_journal: retry requestId と方向を検証して N-API へ渡す", async () => {
    const { backend, calls } = fakeBackend();
    const payload = {
      requestId: "chronicle-bulk-undo-request-1",
      projectId: "p1",
      sessionId: "s1",
      journalId: "journal-1",
      direction: "undo",
      authorityRoute: "history-replay",
      origin: "undo",
      caller: "undo-redo-command",
      controls: [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
    };

    const env = await dispatchInvoke(
      "agent_apply_undo_journal",
      { payload },
      { backend, shell: noShell },
    );

    expect(env.ok).toBe(true);
    expect(calls).toContainEqual({
      method: "agentApplyUndoJournal",
      args: [payload],
    });
    for (const direction of ["undo", "redo"]) {
      const replay = { ...payload, direction, origin: direction };
      const links =
        direction === "undo"
          ? { linkReceiptId: "receipt" }
          : { collectLinks: true };
      const response = await dispatchInvoke(
        "agent_apply_undo_journal",
        {
          payload: { ...replay, linkReceiptId: "receipt", collectLinks: true },
        },
        { backend, shell: noShell },
      );
      expect(response.ok).toBe(true);
      expect(calls.at(-1)?.args).toEqual([{ ...replay, ...links }]);
    }
  });

  it.each([
    ["missing requestId", { requestId: undefined, direction: "undo" }],
    ["invalid direction", { requestId: "undo-request", direction: "back" }],
  ])(
    "agent_apply_undo_journal: %s は backend を呼ばず拒否する",
    async (_label, invalid) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "agent_apply_undo_journal",
        {
          payload: Object.assign(
            {
              requestId: "undo-request-default",
              projectId: "p1",
              sessionId: "s1",
              journalId: "journal-1",
            },
            invalid,
          ),
        },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    ["authority route", { authorityRoute: "interactive-agent-command" }],
    ["origin", { origin: "redo" }],
    ["caller", { caller: "history-controller" }],
    [
      "original-transaction control",
      {
        controls: [
          "journal-lineage",
          "typed-writer",
          "occ",
          "change-event",
          "change-feed",
        ],
      },
    ],
    [
      "journal-lineage control",
      {
        controls: [
          "original-transaction",
          "typed-writer",
          "occ",
          "change-event",
          "change-feed",
        ],
      },
    ],
    [
      "typed-writer control",
      {
        controls: [
          "original-transaction",
          "journal-lineage",
          "occ",
          "change-event",
          "change-feed",
        ],
      },
    ],
    [
      "occ control",
      {
        controls: [
          "original-transaction",
          "journal-lineage",
          "typed-writer",
          "change-event",
          "change-feed",
        ],
      },
    ],
    [
      "change-event control",
      {
        controls: [
          "original-transaction",
          "journal-lineage",
          "typed-writer",
          "occ",
          "change-feed",
        ],
      },
    ],
    [
      "change-feed control",
      {
        controls: [
          "original-transaction",
          "journal-lineage",
          "typed-writer",
          "occ",
          "change-event",
        ],
      },
    ],
  ])(
    "agent_apply_undo_journal: %s は単独の権限要素欠落を拒否する",
    async (_label, invalid) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "agent_apply_undo_journal",
        {
          payload: {
            requestId: "undo-authority-request",
            projectId: "p1",
            sessionId: "s1",
            journalId: "journal-1",
            direction: "undo",
            authorityRoute: "history-replay",
            origin: "undo",
            caller: "undo-redo-command",
            controls: [
              "original-transaction",
              "journal-lineage",
              "typed-writer",
              "occ",
              "change-event",
              "change-feed",
            ],
            ...invalid,
          },
        },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    ["narrative_extraction_undo_commit", "narrativeExtractionUndoCommit"],
    ["narrative_extraction_redo_commit", "narrativeExtractionRedoCommit"],
  ])(
    "%s: commitId と retry requestId を必須にして backend へ渡す",
    async (command, method) => {
      const payload = {
        projectId: "p1",
        sessionId: "s1",
        commitId: "commit-1",
        requestId: `${command}-request-1`,
      };
      const valid = fakeBackend();
      const accepted = await dispatchInvoke(
        command,
        { payload },
        { backend: valid.backend, shell: noShell },
      );
      expect(accepted.ok).toBe(true);
      expect(valid.calls).toContainEqual({ method, args: [payload] });

      for (const invalid of [
        { ...payload, requestId: "" },
        { ...payload, commitId: "" },
      ]) {
        const rejected = fakeBackend();
        const result = await dispatchInvoke(
          command,
          { payload: invalid },
          { backend: rejected.backend, shell: noShell },
        );
        expect(result.ok).toBe(false);
        expect(rejected.calls).toHaveLength(0);
      }
    },
  );

  it.each([
    ["negative", -1],
    ["fractional", 1.5],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
    ["NaN", Number.NaN],
    ["infinite", Number.POSITIVE_INFINITY],
  ])(
    "agent_event_update: %s baseVersion は N-API を呼ばず拒否する",
    async (_label, baseVersion) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "agent_event_update",
        {
          payload: {
            requestId: "event-update-invalid-version-request-1",
            projectId: "p1",
            sessionId: "s1",
            eventId: "e1",
            baseVersion,
          },
        },
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      if (!env.ok) expect(env.error).toContain("baseVersion");
      expect(calls).toHaveLength(0);
    },
  );

  it("agent_propose_scene_body: payload 欠落は invalid args（backend 未呼び出し）", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "agent_propose_scene_body",
      {},
      { backend, shell: noShell },
    );
    expect(calls).toHaveLength(0);
    expect(env.ok).toBe(false);
  });

  // ── post_effect pure-db 7 コマンド（Phase 3 バッチ1） ──────────────────
  it("list_post_effect_runs: effectType(null→undefined) / limit / offset を写像", async () => {
    const { backend, calls } = fakeBackend();
    await dispatchInvoke(
      "list_post_effect_runs",
      { projectId: "p1", effectType: null, limit: 20, offset: 0 },
      { backend, shell: noShell },
    );
    await dispatchInvoke(
      "list_post_effect_runs",
      { projectId: "p1", effectType: "proofread", limit: null, offset: null },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "listPostEffectRuns", args: ["p1", undefined, 20, 0] },
      {
        method: "listPostEffectRuns",
        args: ["p1", "proofread", undefined, undefined],
      },
    ]);
  });

  it("list_annotations_for_scene / update_annotation_status を写像し parse", async () => {
    const { backend, calls } = fakeBackend();
    const list = await dispatchInvoke(
      "list_annotations_for_scene",
      { projectId: "p1", sceneId: "s1", status: null },
      { backend, shell: noShell },
    );
    const upd = await dispatchInvoke(
      "update_annotation_status",
      { annotationId: "a1", status: "dismissed", projectId: "p1" },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      { method: "listAnnotationsForScene", args: ["p1", "s1", undefined] },
      { method: "updateAnnotationStatus", args: ["a1", "dismissed", "p1"] },
    ]);
    expect(list).toEqual({
      ok: true,
      value: { annotations: [], relations: [] },
    });
    expect(upd).toEqual({ ok: true, value: { id: "a1", status: "dismissed" } });
  });

  it.each(["user", "ai", "system", "unknown"])(
    "reply_to_annotation: author_role が %s でも user を渡し、opaque id を返す",
    async (authorRole) => {
      const { backend, calls } = fakeBackend();
      const args = {
        parent_id: "a1",
        content: " 返信 ",
        author_role: authorRole,
        project_id: "p1",
      };
      const env = await dispatchInvoke(
        "reply_to_annotation",
        { args },
        { backend, shell: noShell },
      );
      expect(calls).toEqual([
        {
          method: "replyToAnnotation",
          args: [{ ...args, author_role: "user" }],
        },
      ]);
      expect(env).toEqual({ ok: true, value: { id: "a2" } });
    },
  );

  it.each([
    { parent_id: 1 },
    { project_id: null },
    { content: ["返信"] },
    { content: " \t\n　" },
  ])("reply_to_annotation: 不正な項目 %j を拒否する", async (invalid) => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "reply_to_annotation",
      {
        args: {
          parent_id: "a1",
          project_id: "p1",
          content: "返信",
          ...invalid,
        },
      },
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("save_post_effect_annotations: unit 返りは null（annotations 配列を素通し）", async () => {
    const { backend, calls } = fakeBackend();
    const annotations = [
      { id: "a1", range_start: 3, range_end: 7, text_snapshot: "…" },
    ];
    const env = await dispatchInvoke(
      "save_post_effect_annotations",
      { projectId: "p1", sceneId: "s1", annotations },
      { backend, shell: noShell },
    );
    expect(calls).toEqual([
      {
        method: "savePostEffectAnnotations",
        args: ["p1", "s1", annotations],
      },
    ]);
    expect(env).toEqual({ ok: true, value: null });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// openExternal スキーム検証 / zoom クランプ
// ─────────────────────────────────────────────────────────────────────────────

describe("isSafeExternalUrl", () => {
  it.each([
    "https://example.com/path",
    "http://localhost:1430/",
    "mailto:someone@example.com",
  ])("allows %s", (url) => {
    expect(isSafeExternalUrl(url)).toBe(true);
  });

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>1</script>",
    "vbscript:x",
    "app://bundle/index.html",
    "/relative/path",
    "not a url",
  ])("rejects %s", (url) => {
    expect(isSafeExternalUrl(url)).toBe(false);
  });
});

describe("clampZoomFactor", () => {
  it("有効範囲はそのまま", () => {
    expect(clampZoomFactor(1.25)).toBe(1.25);
  });
  it("範囲外はクランプ", () => {
    expect(clampZoomFactor(100)).toBe(4);
    expect(clampZoomFactor(0)).toBe(0.25);
  });
  it("非数・非有限は 1", () => {
    expect(clampZoomFactor("2")).toBe(1);
    expect(clampZoomFactor(Number.NaN)).toBe(1);
    expect(clampZoomFactor(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampZoomFactor(undefined)).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AI チャット（Phase 3 バッチ3a — キー注入 + secrets 経由の解決）
// ─────────────────────────────────────────────────────────────────────────────

const nativeAiAuditContext = {
  expectedWorkspacePath: "/workspaces/novel",
  projectId: "project-1",
  operationId: "operation-1",
  executionId: "execution-1",
  parentExecutionId: null,
  pathId: "chat",
};

describe("capture_current_chat_input", () => {
  const submission = {
    submissionId: "capture-submit-1",
    messageId: "capture-message-1",
    chatSessionId: "chat-session-1",
    sceneId: "scene-1",
    content: "untrusted renderer text",
    createdAt: "2026-09-28T10:00:00.000Z",
  };
  const callerIdentity = {
    profileId: "profile-1",
    callerId: "main-caller-1",
    callerEpoch: 2,
    senderId: 42,
    workspaceId: "/workspace-1",
    sessionId: "main-session-1",
  };
  const receipt = {
    status: "accepted",
    projectId: "project-1",
    chatSessionId: submission.chatSessionId,
    sceneId: submission.sceneId,
    messageId: submission.messageId,
  };
  const bindMainCaller = (value: typeof submission) => {
    const args: Record<string, unknown> = { submission: value };
    Object.defineProperty(args, "callerIdentity", { value: callerIdentity });
    return args;
  };

  it("passes only strict submission fields and projects a minimal receipt", async () => {
    const captureCurrentChatInput = vi
      .fn()
      .mockResolvedValue(JSON.stringify(receipt));
    const { backend } = fakeBackend({
      captureCurrentChatInput: captureCurrentChatInput as never,
    });
    const env = await dispatchInvoke(
      "capture_current_chat_input",
      bindMainCaller(submission),
      { backend, shell: noShell },
    );

    expect(env).toEqual({ ok: true, value: receipt });
    expect(captureCurrentChatInput).toHaveBeenCalledWith(
      submission,
      JSON.stringify(callerIdentity),
    );
  });

  it("maps only Native's unrestricted disposition to a legacy-only result", async () => {
    const captureCurrentChatInput = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ status: "unrestricted" }));
    const { backend } = fakeBackend({
      captureCurrentChatInput: captureCurrentChatInput as never,
    });
    const env = await dispatchInvoke(
      "capture_current_chat_input",
      bindMainCaller(submission),
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: { status: "legacy-only" },
    });
    const malformed = await dispatchInvoke(
      "capture_current_chat_input",
      bindMainCaller(submission),
      {
        backend: {
          ...backend,
          captureCurrentChatInput: vi
            .fn()
            .mockResolvedValue(
              JSON.stringify({ status: "unrestricted", projectId: "forged" }),
            ),
        },
        shell: noShell,
      },
    );
    expect(malformed.ok).toBe(false);
  });

  it.each([
    [
      "top-level version claim",
      { ...submission, messageVersionId: "old" },
      false,
    ],
    ["empty input", { ...submission, content: "  " }, false],
    ["unknown command argument", submission, true],
  ])("rejects %s before Native", async (label, invalidSubmission, topLevel) => {
    const captureCurrentChatInput = vi.fn();
    const { backend } = fakeBackend({
      captureCurrentChatInput: captureCurrentChatInput as never,
    });
    const args = bindMainCaller(invalidSubmission as typeof submission);
    if (topLevel) args.claimedCaller = callerIdentity;

    const env = await dispatchInvoke("capture_current_chat_input", args, {
      backend,
      shell: noShell,
    });

    expect(env.ok, label).toBe(false);
    expect(captureCurrentChatInput).not.toHaveBeenCalled();
  });

  it("rejects a renderer caller claim unless main replaced it with a hidden identity", async () => {
    const captureCurrentChatInput = vi.fn();
    const { backend } = fakeBackend({
      captureCurrentChatInput: captureCurrentChatInput as never,
    });
    const env = await dispatchInvoke(
      "capture_current_chat_input",
      { submission, callerIdentity },
      { backend, shell: noShell },
    );

    expect(env).toMatchObject({
      ok: false,
      error: expect.stringContaining("unknown field"),
    });
    expect(captureCurrentChatInput).not.toHaveBeenCalled();
  });

  it("fails closed when Native returns payload-bearing or mismatched receipt data", async () => {
    for (const nativeResult of [
      { ...receipt, canonicalPayload: "PRIVATE_PAYLOAD" },
      { ...receipt, chatSessionId: "other-session" },
    ]) {
      const captureCurrentChatInput = vi
        .fn()
        .mockResolvedValue(JSON.stringify(nativeResult));
      const { backend } = fakeBackend({
        captureCurrentChatInput: captureCurrentChatInput as never,
      });
      const env = await dispatchInvoke(
        "capture_current_chat_input",
        bindMainCaller(submission),
        { backend, shell: noShell },
      );

      expect(env.ok).toBe(false);
      expect(JSON.stringify(env)).not.toContain("PRIVATE_PAYLOAD");
    }
  });

  it("reports backend unavailable without attempting a capture", async () => {
    const env = await dispatchInvoke(
      "capture_current_chat_input",
      bindMainCaller(submission),
      { backend: null, shell: noShell },
    );
    expect(env).toMatchObject({
      ok: false,
      error: `${IPC_BACKEND_UNAVAILABLE_MARKER} capture_current_chat_input`,
    });
  });
});

describe("cancel_current_chat_input", () => {
  const submission = {
    submissionId: "capture-submit-1",
    messageId: "capture-message-1",
    chatSessionId: "chat-session-1",
    sceneId: "scene-1",
  };
  const callerIdentity = {
    profileId: "profile-1",
    callerId: "main-caller-1",
    callerEpoch: 2,
    senderId: 42,
    workspaceId: "/workspace-1",
    sessionId: "main-session-1",
  };

  it("passes only the exact submission binding and accepts a terminal receipt", async () => {
    const cancelCurrentChatInput = vi.fn().mockResolvedValue(
      JSON.stringify({
        status: "cancelled",
        submissionId: submission.submissionId,
        messageId: submission.messageId,
      }),
    );
    const { backend } = fakeBackend({
      cancelCurrentChatInput: cancelCurrentChatInput as never,
    });
    const args: Record<string, unknown> = { submission };
    Object.defineProperty(args, "callerIdentity", { value: callerIdentity });

    const env = await dispatchInvoke("cancel_current_chat_input", args, {
      backend,
      shell: noShell,
    });

    expect(env).toEqual({
      ok: true,
      value: {
        status: "cancelled",
        submissionId: submission.submissionId,
        messageId: submission.messageId,
      },
    });
    expect(cancelCurrentChatInput).toHaveBeenCalledWith(
      submission,
      JSON.stringify(callerIdentity),
    );
  });

  it("rejects extra submission fields and mismatched terminal receipts", async () => {
    const cancelCurrentChatInput = vi.fn().mockResolvedValue(
      JSON.stringify({
        status: "cancelled",
        submissionId: "other-submission",
        messageId: submission.messageId,
      }),
    );
    const { backend } = fakeBackend({
      cancelCurrentChatInput: cancelCurrentChatInput as never,
    });
    const args: Record<string, unknown> = {
      submission: { ...submission, content: "do not replay" },
    };
    Object.defineProperty(args, "callerIdentity", { value: callerIdentity });

    const invalidArgs = await dispatchInvoke(
      "cancel_current_chat_input",
      args,
      {
        backend,
        shell: noShell,
      },
    );
    expect(invalidArgs.ok).toBe(false);
    expect(cancelCurrentChatInput).not.toHaveBeenCalled();

    const validArgs: Record<string, unknown> = { submission };
    Object.defineProperty(validArgs, "callerIdentity", {
      value: callerIdentity,
    });
    const mismatch = await dispatchInvoke(
      "cancel_current_chat_input",
      validArgs,
      { backend, shell: noShell },
    );
    expect(mismatch).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "IPC_CAPTURE_CANCEL_RESULT_BINDING_MISMATCH",
      ),
    });
  });
});

describe("retire_current_chat_input", () => {
  const callerIdentity = {
    profileId: "profile-1",
    callerId: "main-caller-1",
    callerEpoch: 2,
    senderId: 42,
    workspaceId: "/workspace-1",
    sessionId: "main-session-1",
  };
  const request = { chatSessionId: "chat-session-1" };
  const bindMainCaller = () => {
    const args: Record<string, unknown> = { ...request };
    Object.defineProperty(args, "callerIdentity", { value: callerIdentity });
    return args;
  };

  it("passes a strict session-only request and projects a minimal receipt", async () => {
    const retireCurrentChatInput = vi.fn().mockResolvedValue(
      JSON.stringify({
        status: "retired",
        chatSessionId: request.chatSessionId,
      }),
    );
    const { backend } = fakeBackend({
      retireCurrentChatInput: retireCurrentChatInput as never,
    });
    const env = await dispatchInvoke(
      "retire_current_chat_input",
      bindMainCaller(),
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: { status: "retired", chatSessionId: request.chatSessionId },
    });
    expect(retireCurrentChatInput).toHaveBeenCalledWith(
      request,
      JSON.stringify(callerIdentity),
    );
  });

  it("maps Native's unrestricted disposition to legacy-only, never a retirement receipt", async () => {
    const retireCurrentChatInput = vi
      .fn()
      .mockResolvedValue(JSON.stringify({ status: "unrestricted" }));
    const { backend } = fakeBackend({
      retireCurrentChatInput: retireCurrentChatInput as never,
    });
    const env = await dispatchInvoke(
      "retire_current_chat_input",
      bindMainCaller(),
      { backend, shell: noShell },
    );

    expect(env).toEqual({
      ok: true,
      value: { status: "legacy-only" },
    });
  });

  it("rejects claimed capture authority, invalid sessions, and mismatched receipts", async () => {
    const retireCurrentChatInput = vi.fn().mockResolvedValue(
      JSON.stringify({
        status: "retired",
        chatSessionId: "other-session",
      }),
    );
    const { backend } = fakeBackend({
      retireCurrentChatInput: retireCurrentChatInput as never,
    });
    const claimed = bindMainCaller();
    claimed.captureId = "renderer-claim";
    const invalid = await dispatchInvoke("retire_current_chat_input", claimed, {
      backend,
      shell: noShell,
    });
    expect(invalid.ok).toBe(false);
    expect(retireCurrentChatInput).not.toHaveBeenCalled();

    const mismatch = await dispatchInvoke(
      "retire_current_chat_input",
      bindMainCaller(),
      { backend, shell: noShell },
    );
    expect(mismatch).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "IPC_CHAT_CAPTURE_RETIRE_RESULT_BINDING_MISMATCH",
      ),
    });
  });
});

describe("AI チャットコマンド", () => {
  const fakeSecrets = (key = "sk-resolved") => ({
    resolveApiKeyForRequest: vi.fn().mockReturnValue(key),
  });

  it("get_ai_settings は backend.getAiSettings を parse して返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "get_ai_settings",
      {},
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: true,
      value: { provider: "openai", model: "gpt-x" },
    });
    expect(calls.some((c) => c.method === "getAiSettings")).toBe(true);
  });

  it.each([true, false, undefined, null, "true", 1])(
    "単発の再送停止は真偽か省略だけを通す（%j）",
    async (disableRetry429) => {
      const { backend, calls } = fakeBackend();
      const option = disableRetry429 === undefined ? {} : { disableRetry429 };
      const result = await dispatchInvoke(
        "send_chat_message",
        { ...option, messages: [], auditContext: nativeAiAuditContext },
        { backend, shell: noShell, secrets: fakeSecrets("") },
      );
      const sent = calls.filter(({ method }) => method === "sendChatMessage");
      if (
        disableRetry429 === undefined ||
        typeof disableRetry429 === "boolean"
      ) {
        expect(result.ok).toBe(true);
        expect(sent).toHaveLength(1);
        expect(sent[0].args[0]).toMatchObject(option);
        if (disableRetry429 === undefined)
          expect(sent[0].args[0]).not.toHaveProperty("disableRetry429");
      } else {
        expect(result.ok).toBe(false);
        expect(sent).toHaveLength(0);
      }
    },
  );

  it("send_chat_message は設定を読み secrets でキー解決して注入する", async () => {
    const { backend, calls } = fakeBackend();
    const secrets = fakeSecrets("sk-abc");
    const args = {
      messages: [{ role: "user", content: "hi" }],
      provider: "openai",
      expectedOllamaEndpoint: null,
      auditContext: nativeAiAuditContext,
    };
    const env = await dispatchInvoke("send_chat_message", args, {
      backend,
      shell: noShell,
      secrets,
    });
    expect(env).toEqual({
      ok: true,
      value: { blocks: [{ type: "text", content: "hi" }] },
    });
    // 設定 → secrets(settings, provider, endpointId) →
    // sendChatMessage(args, settings, key) の順。
    expect(secrets.resolveApiKeyForRequest).toHaveBeenCalledWith(
      { provider: "openai", model: "gpt-x" },
      "openai",
      undefined,
    );
    // 送信は「キー解決に使った同一 settings スナップショット」を napi へ渡す（原子性）。
    expect(calls).toContainEqual({
      method: "sendChatMessage",
      args: [args, { provider: "openai", model: "gpt-x" }, "sk-abc"],
    });
    // TOCTOU 回避: settings 読み込みは 1 回だけ（napi は再読込しない）。
    expect(calls.filter((c) => c.method === "getAiSettings")).toHaveLength(1);
  });

  it("send_chat_message は削除済み OpenAI 互換 endpoint override を native 前に拒否する", async () => {
    const { backend, calls } = fakeBackend({
      getAiSettings: vi.fn().mockResolvedValue(
        JSON.stringify({
          provider: "openai-compatible",
          model: "local-model",
          openaiCompatible: { baseUrl: "" },
          openaiCompatibleEndpoints: [
            { id: "endpoint-b", label: "B", baseUrl: "http://b/v1" },
          ],
          activeOpenaiCompatibleEndpointId: "endpoint-b",
        }),
      ),
    });
    const secrets = fakeSecrets("sk-compat");
    const env = await dispatchInvoke(
      "send_chat_message",
      {
        messages: [{ role: "user", content: "must not retarget" }],
        provider: "openai-compatible",
        model: "local-model",
        endpointId: "endpoint-a",
        auditContext: nativeAiAuditContext,
      },
      { backend, shell: noShell, secrets },
    );

    expect(env).toMatchObject({
      ok: false,
      error: expect.stringMatching(/endpoint.*configured/i),
    });
    expect(secrets.resolveApiKeyForRequest).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === "sendChatMessage")).toBe(false);
  });

  it.each([
    ["変更なし", "https://example.org/a", true],
    ["同じ ID の別の URL", "https://example.org/b", false],
    ["不正な照合値", 123, false],
  ] as const)(
    "send_chat_message は題名の接続先をキー解決前に照合する（%s）",
    async (_, expectedOpenaiCompatibleBaseUrl, allowed) => {
      const settings = {
        provider: "openai",
        openaiCompatibleEndpoints: [
          { id: "saved", label: "A", baseUrl: "https://example.org/a" },
        ],
      };
      const { backend, calls } = fakeBackend({
        getAiSettings: vi.fn().mockResolvedValue(JSON.stringify(settings)),
      });
      const secrets = fakeSecrets("sk-compat");
      const result = await dispatchInvoke(
        "send_chat_message",
        {
          messages: [{ role: "user", content: "title" }],
          provider: "openai-compatible",
          model: "local-model",
          endpointId: "saved",
          expectedOpenaiCompatibleBaseUrl,
          auditContext: nativeAiAuditContext,
        },
        { backend, shell: noShell, secrets },
      );
      expect(result.ok).toBe(allowed);
      expect(secrets.resolveApiKeyForRequest).toHaveBeenCalledTimes(
        Number(allowed),
      );
      expect(calls.filter((c) => c.method === "sendChatMessage")).toHaveLength(
        Number(allowed),
      );
    },
  );

  it("send_chat_message keeps a known explicit endpoint and preserves no-override compatibility", async () => {
    const settings = {
      provider: "openai-compatible",
      model: "local-model",
      openaiCompatible: { baseUrl: "" },
      openaiCompatibleEndpoints: [
        { id: "endpoint-a", label: "A", baseUrl: "http://a/v1" },
        { id: "endpoint-b", label: "B", baseUrl: "http://b/v1" },
      ],
      activeOpenaiCompatibleEndpointId: "endpoint-b",
    };
    const { backend, calls } = fakeBackend({
      getAiSettings: vi.fn().mockResolvedValue(JSON.stringify(settings)),
    });
    const secrets = fakeSecrets("sk-compat");
    const args = {
      messages: [{ role: "user", content: "known endpoint" }],
      provider: "openai-compatible",
      model: "local-model",
      endpointId: "endpoint-a",
      auditContext: nativeAiAuditContext,
    };
    const env = await dispatchInvoke("send_chat_message", args, {
      backend,
      shell: noShell,
      secrets,
    });

    expect(env.ok).toBe(true);
    expect(secrets.resolveApiKeyForRequest).toHaveBeenCalledWith(
      settings,
      "openai-compatible",
      "endpoint-a",
    );
    expect(calls).toContainEqual({
      method: "sendChatMessage",
      args: [args, settings, "sk-compat"],
    });
  });

  it("send_chat_message_stream はキーを注入し null を resolve する", async () => {
    const { backend, calls } = fakeBackend();
    const secrets = fakeSecrets("sk-stream");
    const args = {
      messages: [{ role: "user", content: "yo" }],
      endpointId: "ep2",
      requestMaxOutputTokens: 32_000,
      expectedOllamaEndpoint: "http://127.0.0.1:11434",
      streamId: nativeAiAuditContext.executionId,
      auditContext: nativeAiAuditContext,
    };
    const env = await dispatchInvoke("send_chat_message_stream", args, {
      backend,
      shell: noShell,
      secrets,
    });
    expect(env).toEqual({ ok: true, value: null });
    expect(secrets.resolveApiKeyForRequest).toHaveBeenCalledWith(
      { provider: "openai", model: "gpt-x" },
      undefined,
      "ep2",
    );
    expect(calls).toContainEqual({
      method: "sendChatMessageStream",
      args: [args, { provider: "openai", model: "gpt-x" }, "sk-stream"],
    });
  });

  it("send_chat_message_stream は削除済み OpenAI 互換 endpoint を native 前に拒否する", async () => {
    const { backend, calls } = fakeBackend({
      getAiSettings: vi.fn().mockResolvedValue(
        JSON.stringify({
          provider: "openai-compatible",
          model: "local-model",
          openaiCompatible: { baseUrl: "" },
          openaiCompatibleEndpoints: [
            { id: "endpoint-b", label: "B", baseUrl: "http://b/v1" },
          ],
          activeOpenaiCompatibleEndpointId: "endpoint-b",
        }),
      ),
    });
    const env = await dispatchInvoke(
      "send_chat_message_stream",
      {
        messages: [{ role: "user", content: "must not stream elsewhere" }],
        provider: "openai-compatible",
        endpointId: "endpoint-a",
        streamId: nativeAiAuditContext.executionId,
        auditContext: nativeAiAuditContext,
      },
      { backend, shell: noShell, secrets: fakeSecrets() },
    );

    expect(env).toMatchObject({
      ok: false,
      error: expect.stringMatching(/endpoint.*configured/i),
    });
    expect(calls.some((call) => call.method === "sendChatMessageStream")).toBe(
      false,
    );
  });

  it("send_chat_message_stream は不正な requestMaxOutputTokens を main 境界で拒否する", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "send_chat_message_stream",
      {
        messages: [{ role: "user", content: "yo" }],
        requestMaxOutputTokens: 0,
      },
      { backend, shell: noShell, secrets: fakeSecrets() },
    );

    expect(env.ok).toBe(false);
    expect(env).toMatchObject({
      error: expect.stringMatching(/requestMaxOutputTokens/),
    });
    expect(calls.some((call) => call.method === "sendChatMessageStream")).toBe(
      false,
    );
  });

  it.each([
    undefined,
    { ...nativeAiAuditContext, projectId: undefined },
    { ...nativeAiAuditContext, apiKey: "must-not-cross" },
    { ...nativeAiAuditContext, executionId: "  " },
  ])(
    "native AI送信は欠落・余剰・空のauditContextをmain境界で拒否する: %j",
    async (auditContext) => {
      const { backend, calls } = fakeBackend();
      const env = await dispatchInvoke(
        "send_chat_message",
        {
          messages: [{ role: "user", content: "hi" }],
          auditContext,
        },
        { backend, shell: noShell, secrets: fakeSecrets() },
      );

      expect(env.ok).toBe(false);
      if (!env.ok) expect(env.error).toContain("auditContext");
      expect(calls.some((call) => call.method === "sendChatMessage")).toBe(
        false,
      );
    },
  );

  it("abort_chat_stream は streamId をbackendへ渡しquiescence receiptを返す", async () => {
    const { backend, calls } = fakeBackend();
    const env = await dispatchInvoke(
      "abort_chat_stream",
      { streamId: "execution-1" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: true,
      value: {
        abortCommandAcknowledged: true,
        transportTerminationObserved: true,
      },
    });
    expect(calls).toContainEqual({
      method: "abortChatStream",
      args: ["execution-1"],
    });
  });

  it("secrets 未注入のチャット送信は IPC_SECRETS_UNAVAILABLE で reject する", async () => {
    const { backend } = fakeBackend();
    const env = await dispatchInvoke(
      "send_chat_message",
      { messages: [], auditContext: nativeAiAuditContext },
      { backend, shell: noShell }, // secrets 無し
    );
    expect(env).toMatchObject({
      ok: false,
      error: "IPC_SECRETS_UNAVAILABLE: send_chat_message",
    });
  });

  it("キー未設定（secrets が throw）は生文字列 reject に解封される", async () => {
    const { backend } = fakeBackend();
    const secrets = {
      resolveApiKeyForRequest: vi.fn(() => {
        throw new Error("No API key configured for anthropic");
      }),
    };
    const env = await dispatchInvoke(
      "send_chat_message",
      {
        messages: [],
        provider: "anthropic",
        auditContext: nativeAiAuditContext,
      },
      { backend, shell: noShell, secrets },
    );
    expect(env).toEqual({
      ok: false,
      error: "No API key configured for anthropic",
    });
  });

  it("has/save/delete_api_key は shell ハンドラへ委譲される", async () => {
    const { backend } = fakeBackend();
    const shellCalls: Array<{ cmd: string; args: unknown }> = [];
    const shell = {
      has_api_key: (a: Record<string, unknown>) => {
        shellCalls.push({ cmd: "has_api_key", args: a });
        return Promise.resolve(true);
      },
      save_api_key: (a: Record<string, unknown>) => {
        shellCalls.push({ cmd: "save_api_key", args: a });
        return Promise.resolve(null);
      },
      delete_api_key: (a: Record<string, unknown>) => {
        shellCalls.push({ cmd: "delete_api_key", args: a });
        return Promise.resolve(null);
      },
    };
    const has = await dispatchInvoke(
      "has_api_key",
      { provider: "openai" },
      { backend, shell },
    );
    expect(has).toEqual({ ok: true, value: true });
    const saved = await dispatchInvoke(
      "save_api_key",
      { provider: "openai", key: "sk-1" },
      { backend, shell },
    );
    expect(saved).toEqual({ ok: true, value: null });
    const del = await dispatchInvoke(
      "delete_api_key",
      { provider: "openai" },
      { backend, shell },
    );
    expect(del).toEqual({ ok: true, value: null });
    expect(shellCalls.map((c) => c.cmd)).toEqual([
      "has_api_key",
      "save_api_key",
      "delete_api_key",
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AI Phase 3b（inline / agent / settings / models / connection）
// ─────────────────────────────────────────────────────────────────────────────

describe("AI Phase 3b コマンド", () => {
  const compatibleSettings = {
    provider: "openai-compatible",
    model: "local-model",
    openaiCompatibleEndpoints: [
      { id: "ep1", baseUrl: "http://first.invalid/v1" },
      { id: "ep2", baseUrl: "http://second.invalid/v1" },
    ],
    activeOpenaiCompatibleEndpointId: "ep1",
  };

  function makeBackend() {
    const base = fakeBackend();
    const methods = {
      saveAiSettings: vi.fn().mockResolvedValue(undefined),
      sendInlineAiStream: vi.fn().mockResolvedValue(undefined),
      abortInlineAiStream: vi.fn().mockResolvedValue(true),
      sendAgentMessage: vi
        .fn()
        .mockResolvedValue(
          '{"blocks":[{"type":"tool_use","id":"t1","name":"search","input":{}}],"stopReason":"tool_use"}',
        ),
      listAiModels: vi.fn().mockResolvedValue('[{"id":"m1","name":"Model 1"}]'),
      testAiConnection: vi.fn().mockResolvedValue("Connection OK"),
    };
    return {
      ...base,
      backend: Object.assign(base.backend, methods),
      methods,
    };
  }

  function secrets(
    requiredKey = "sk-required",
    optionalKey: string | null = null,
  ) {
    return {
      resolveApiKeyForRequest: vi.fn().mockReturnValue(requiredKey),
      getApiKeyForRequest: vi.fn().mockReturnValue(optionalKey),
    };
  }

  describe.each([
    ["send_inline_ai_stream", "sendInlineAiStream"],
    ["send_agent_message", "sendAgentMessage"],
    ["list_ai_models", "listAiModels"],
    ["test_ai_connection", "testAiConnection"],
  ] as const)("%s の endpoint 照合", (command, method) => {
    const request = {
      messages: [{ role: "user", content: "continue" }],
      tools: [],
      model: "local-model",
      streamId: nativeAiAuditContext.executionId,
      auditContext: nativeAiAuditContext,
    };

    it("削除済みの互換 endpoint をキー解決と送信の前に拒否する", async () => {
      const { backend, methods } = makeBackend();
      vi.spyOn(backend, "getAiSettings").mockResolvedValue(
        JSON.stringify(compatibleSettings),
      );
      const keyStore = secrets();
      const env = await dispatchInvoke(
        command,
        { ...request, provider: "openai-compatible", endpointId: "removed" },
        { backend, shell: noShell, secrets: keyStore },
      );

      expect(env).toMatchObject({
        ok: false,
        error: expect.stringMatching(/endpoint.*configured/i),
      });
      expect(keyStore.resolveApiKeyForRequest).not.toHaveBeenCalled();
      expect(keyStore.getApiKeyForRequest).not.toHaveBeenCalled();
      expect(methods[method]).not.toHaveBeenCalled();
    });

    it.each([
      { provider: "openai-compatible", endpointId: "ep2" },
      { provider: "openai-compatible" },
      { provider: "openai-compatible", endpointId: "" },
      { provider: "openai-compatible", endpointId: "  " },
      { provider: "openai", endpointId: "removed" },
    ])("従来どおり許可する ($provider, $endpointId)", async (route) => {
      const { backend, methods } = makeBackend();
      vi.spyOn(backend, "getAiSettings").mockResolvedValue(
        JSON.stringify(compatibleSettings),
      );
      const keyStore = secrets("sk-required", "sk-optional");
      const args = { ...request, ...route };
      const env = await dispatchInvoke(command, args, {
        backend,
        shell: noShell,
        secrets: keyStore,
      });

      const listsModels = command === "list_ai_models";
      const lookup = listsModels
        ? keyStore.getApiKeyForRequest
        : keyStore.resolveApiKeyForRequest;
      expect(env.ok).toBe(true);
      expect(lookup).toHaveBeenCalledExactlyOnceWith(
        compatibleSettings,
        route.provider,
        route.endpointId,
      );
      expect(methods[method]).toHaveBeenCalledExactlyOnceWith(
        args,
        compatibleSettings,
        listsModels ? "sk-optional" : "sk-required",
      );
    });
  });

  it("save_ai_settings は渡された設定を保存し、secrets を要求しない", async () => {
    const { backend, methods } = makeBackend();
    const settings = { provider: "openai", model: "gpt-x" };
    const env = await dispatchInvoke(
      "save_ai_settings",
      { settings },
      { backend, shell: noShell },
    );
    expect(env).toEqual({ ok: true, value: null });
    expect(methods.saveAiSettings).toHaveBeenCalledWith(settings);
  });

  it("save_ai_settings の settings 欠落は backend を呼ばず reject する", async () => {
    const { backend, methods } = makeBackend();
    const env = await dispatchInvoke(
      "save_ai_settings",
      {},
      { backend, shell: noShell },
    );
    expect(env.ok).toBe(false);
    if (!env.ok) expect(env.error).toMatch(/invalid args `settings`/);
    expect(methods.saveAiSettings).not.toHaveBeenCalled();
  });

  it("send_inline_ai_stream は1回の設定snapshotと必須キーを注入する", async () => {
    const { backend, methods } = makeBackend();
    const getAiSettings = vi
      .spyOn(backend, "getAiSettings")
      .mockResolvedValue(JSON.stringify(compatibleSettings));
    const keyStore = secrets("sk-inline");
    const args = {
      messages: [{ role: "user", content: "continue" }],
      provider: "openai-compatible",
      endpointId: "ep2",
      streamId: nativeAiAuditContext.executionId,
      auditContext: nativeAiAuditContext,
    };
    const env = await dispatchInvoke("send_inline_ai_stream", args, {
      backend,
      shell: noShell,
      secrets: keyStore,
    });
    expect(env).toEqual({ ok: true, value: null });
    expect(keyStore.resolveApiKeyForRequest).toHaveBeenCalledWith(
      compatibleSettings,
      "openai-compatible",
      "ep2",
    );
    expect(methods.sendInlineAiStream).toHaveBeenCalledWith(
      args,
      compatibleSettings,
      "sk-inline",
    );
    expect(getAiSettings).toHaveBeenCalledTimes(1);
  });

  it("abort_inline_ai_stream は専用 backend メソッドを呼ぶ", async () => {
    const { backend, methods } = makeBackend();
    const env = await dispatchInvoke(
      "abort_inline_ai_stream",
      { streamId: "execution-1" },
      { backend, shell: noShell },
    );
    expect(env).toEqual({
      ok: true,
      value: {
        abortCommandAcknowledged: true,
        transportTerminationObserved: true,
      },
    });
    expect(methods.abortInlineAiStream).toHaveBeenCalledExactlyOnceWith(
      "execution-1",
    );
  });

  it("send_agent_message はtool payloadを保ち、応答JSONをparseする", async () => {
    const { backend, methods } = makeBackend();
    const keyStore = secrets("sk-agent");
    const args = {
      messages: [{ role: "user", content: "find it" }],
      tools: [
        {
          name: "search",
          description: "search",
          inputSchema: { type: "object", properties: {}, required: [] },
        },
      ],
      webSearch: { enabled: true, agentic: true },
      resolvedToolProtocol: "hermes",
      expectedOllamaEndpoint: "http://127.0.0.1:11434",
      auditContext: nativeAiAuditContext,
    };
    const env = await dispatchInvoke("send_agent_message", args, {
      backend,
      shell: noShell,
      secrets: keyStore,
    });
    expect(env).toEqual({
      ok: true,
      value: {
        blocks: [{ type: "tool_use", id: "t1", name: "search", input: {} }],
        stopReason: "tool_use",
      },
    });
    expect(methods.sendAgentMessage).toHaveBeenCalledWith(
      args,
      { provider: "openai", model: "gpt-x" },
      "sk-agent",
    );
  });

  it("send_agent_message は不正な resolvedToolProtocol を main 境界で拒否する", async () => {
    const { backend, methods } = makeBackend();
    const env = await dispatchInvoke(
      "send_agent_message",
      {
        messages: [{ role: "user", content: "find it" }],
        tools: [],
        resolvedToolProtocol: "auto",
      },
      { backend, shell: noShell, secrets: secrets() },
    );

    expect(env.ok).toBe(false);
    expect(env).toMatchObject({
      error: expect.stringMatching(/resolvedToolProtocol/),
    });
    expect(methods.sendAgentMessage).not.toHaveBeenCalled();
  });

  it.each([
    [
      "send_chat_message",
      { messages: [], expectedOllamaEndpoint: 42 },
      "sendChatMessage",
    ],
    [
      "send_chat_message_stream",
      { messages: [], expectedOllamaEndpoint: 42 },
      "sendChatMessageStream",
    ],
    [
      "send_agent_message",
      { messages: [], tools: [], expectedOllamaEndpoint: 42 },
      "sendAgentMessage",
    ],
    [
      "list_ai_models",
      { provider: "ollama", expectedOllamaEndpoint: 42 },
      "listAiModels",
    ],
  ] as const)(
    "%s は不正な expectedOllamaEndpoint を main 境界で拒否する",
    async (command, args, method) => {
      const { backend, calls } = makeBackend();
      const env = await dispatchInvoke(command, args, {
        backend,
        shell: noShell,
        secrets: secrets(),
      });

      expect(env).toMatchObject({
        ok: false,
        error: expect.stringMatching(/expectedOllamaEndpoint/),
      });
      expect(calls.some((call) => call.method === method)).toBe(false);
    },
  );

  it("list_ai_models はキー未設定を空文字にし、必須キー解決を使わない", async () => {
    const { backend, methods } = makeBackend();
    const keyStore = secrets("must-not-use", null);
    const args = {
      provider: "anthropic",
      endpointId: null,
      selectedModelId: "gemma4:latest",
      expectedOllamaEndpoint: "http://127.0.0.1:11434",
    };
    const env = await dispatchInvoke("list_ai_models", args, {
      backend,
      shell: noShell,
      secrets: keyStore,
    });
    expect(env).toEqual({
      ok: true,
      value: [{ id: "m1", name: "Model 1" }],
    });
    expect(keyStore.getApiKeyForRequest).toHaveBeenCalledWith(
      { provider: "openai", model: "gpt-x" },
      "anthropic",
      null,
    );
    expect(keyStore.resolveApiKeyForRequest).not.toHaveBeenCalled();
    expect(methods.listAiModels).toHaveBeenCalledWith(
      args,
      { provider: "openai", model: "gpt-x" },
      "",
    );
  });

  it("test_ai_connection は必須キーを注入し、文字列をそのまま返す", async () => {
    const { backend, methods } = makeBackend();
    vi.spyOn(backend, "getAiSettings").mockResolvedValue(
      JSON.stringify(compatibleSettings),
    );
    const keyStore = secrets("sk-test");
    const args = {
      provider: "openai-compatible",
      model: "model-x",
      apiVariant: "v1",
      endpointId: "ep2",
      auditContext: nativeAiAuditContext,
    };
    const env = await dispatchInvoke("test_ai_connection", args, {
      backend,
      shell: noShell,
      secrets: keyStore,
    });
    expect(env).toEqual({ ok: true, value: "Connection OK" });
    expect(methods.testAiConnection).toHaveBeenCalledWith(
      args,
      compatibleSettings,
      "sk-test",
    );
  });

  it.each([
    "send_inline_ai_stream",
    "send_agent_message",
    "list_ai_models",
    "test_ai_connection",
  ])("%s は secrets 未注入を明示エラーにする", async (cmd) => {
    const { backend } = makeBackend();
    const env = await dispatchInvoke(
      cmd,
      {
        provider: "openai",
        messages: [],
        tools: [],
        model: "m",
        streamId: nativeAiAuditContext.executionId,
        auditContext: nativeAiAuditContext,
      },
      { backend, shell: noShell },
    );
    expect(env).toMatchObject({
      ok: false,
      error: `IPC_SECRETS_UNAVAILABLE: ${cmd}`,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Post-effect run（Phase 3d — fire-and-forget + optional secret snapshot）
// ─────────────────────────────────────────────────────────────────────────────

describe("Post-effect Phase 3d コマンド", () => {
  const expectedWorkspacePath = "/workspaces/novel";

  function startArgs<T extends Record<string, unknown>>(args: T) {
    return { expectedWorkspacePath, args };
  }

  function scopedNativeArgs<T extends Record<string, unknown>>(args: T) {
    return { ...args, expectedWorkspacePath };
  }

  const singleArgs = {
    project_id: "p1",
    effect_type: "review",
    scope_type: "scene",
    scope_target_id: "s1",
    model: "base-model",
    model_override: "review-model",
    provider_override: "openai-compatible",
    api_variant_override: "v1",
    endpoint_id_override: "review-endpoint",
    prompt_version: "review_v1.1",
    input_hash: "hash-single",
    codex_payload_json: "[]",
    scene_text: "本文",
    system_prompt: "校閲してください",
  };

  const multiArgs = {
    project_id: "p1",
    effect_type: "timeline_consistency",
    scope_type: "project",
    scope_target_id: null,
    model: "base-model",
    model_override: "timeline-model",
    provider_override: "anthropic",
    api_variant_override: null,
    endpoint_id_override: null,
    prompt_version: "timeline_consistency_v1.0",
    input_hash: "hash-multi",
    scenes: [
      {
        scene_id: "s1",
        codex_payload_json: "[]",
        scene_text: "第一場面",
      },
      {
        scene_id: "s2",
        codex_payload_json: "[]",
        scene_text: "第二場面",
      },
    ],
    system_prompt: "時系列を確認してください",
  };

  function makeBackend() {
    const base = fakeBackend();
    const methods = {
      startPostEffectRun: vi
        .fn()
        .mockResolvedValue('{"run_id":"r-single","from_cache":false}'),
      startPostEffectRunMulti: vi
        .fn()
        .mockResolvedValue('{"run_id":"r-multi","from_cache":true}'),
      abortPostEffectRun: vi.fn().mockResolvedValue(undefined),
    };
    return {
      ...base,
      backend: Object.assign(base.backend, methods),
      methods,
    };
  }

  function secrets(optionalKey: string | null) {
    return {
      // post-effect は cache 判定後に背景 task が送信するため、必須キー解決
      //（未登録で throw）ではなく optional snapshot を注入する。
      resolveApiKeyForRequest: vi.fn(() => {
        throw new Error("post-effect must not use required key lookup");
      }),
      getApiKeyForRequest: vi.fn().mockReturnValue(optionalKey),
    };
  }

  it("start_post_effect_run は nested snake_case args を保持し、設定を1回だけ読んで結果JSONをparseする", async () => {
    const { backend, calls, methods } = makeBackend();
    const keyStore = secrets("sk-review");

    const env = await dispatchInvoke(
      "start_post_effect_run",
      startArgs(singleArgs),
      { backend, shell: noShell, secrets: keyStore },
    );

    const settings = { provider: "openai", model: "gpt-x" };
    expect(env).toEqual({
      ok: true,
      value: { run_id: "r-single", from_cache: false },
    });
    expect(keyStore.getApiKeyForRequest).toHaveBeenCalledExactlyOnceWith(
      settings,
      "openai-compatible",
      "review-endpoint",
    );
    expect(keyStore.resolveApiKeyForRequest).not.toHaveBeenCalled();
    expect(methods.startPostEffectRun).toHaveBeenCalledExactlyOnceWith(
      scopedNativeArgs(singleArgs),
      settings,
      "sk-review",
      null,
    );
    expect(
      calls.filter((call) => call.method === "getAiSettings"),
    ).toHaveLength(1);
  });

  it("start_post_effect_run は consistency source_guard を native 呼出し前に拒否する", async () => {
    const { backend, methods } = makeBackend();
    const env = await dispatchInvoke(
      "start_post_effect_run",
      startArgs({
        ...singleArgs,
        effect_type: "consistency",
        source_guard: {
          kind: "sqlite_write_clock_v1",
          expected_lineage: "5c469be051e34f31a95e0bf457806c56",
          expected_seq: "42",
        },
      }),
      { backend, shell: noShell, secrets: secrets(null) },
    );

    expect(env.ok).toBe(false);
    expect(methods.startPostEffectRun).not.toHaveBeenCalled();
  });

  it("start_post_effect_run は Native へ渡す caller identity を outer main binding から再投影する", async () => {
    const { backend, methods } = makeBackend();
    const issued = {
      profileId: "profile-1",
      callerId: "main-caller-1",
      callerEpoch: 2,
      senderId: 42,
      workspaceId: null,
      sessionId: "session-1",
    };
    const forged = {
      ...issued,
      senderId: 7,
      callerId: "renderer-forged",
    };

    const env = await dispatchInvoke(
      "start_post_effect_run",
      {
        ...startArgs({ ...singleArgs, callerIdentity: forged }),
        callerIdentity: issued,
      },
      { backend, shell: noShell, secrets: secrets("sk-review") },
    );

    expect(env.ok).toBe(true);
    expect(methods.startPostEffectRun).toHaveBeenCalledWith(
      expect.objectContaining({ callerIdentity: issued }),
      expect.any(Object),
      expect.any(String),
      null,
    );
  });

  it("start_post_effect_run_multi は scenes を含むsnake_case argsを保持し、optional key=nullでも開始する", async () => {
    const { backend, calls, methods } = makeBackend();
    const keyStore = secrets(null);

    const env = await dispatchInvoke(
      "start_post_effect_run_multi",
      startArgs(multiArgs),
      { backend, shell: noShell, secrets: keyStore },
    );

    const settings = { provider: "openai", model: "gpt-x" };
    expect(env).toEqual({
      ok: true,
      value: { run_id: "r-multi", from_cache: true },
    });
    expect(keyStore.getApiKeyForRequest).toHaveBeenCalledExactlyOnceWith(
      settings,
      "anthropic",
      null,
    );
    expect(methods.startPostEffectRunMulti).toHaveBeenCalledExactlyOnceWith(
      scopedNativeArgs(multiArgs),
      settings,
      null,
      null,
    );
    expect(
      calls.filter((call) => call.method === "getAiSettings"),
    ).toHaveLength(1);
  });

  it.each(["impact_review", "consistency"] as const)(
    "start_post_effect_run_multi は %s の SQLite source_guard をそのまま保持する",
    async (effectType) => {
      const { backend, methods } = makeBackend();
      const guardedArgs = {
        ...multiArgs,
        effect_type: effectType,
        source_guard: {
          kind: "sqlite_write_clock_v1",
          expected_lineage: "5c469be051e34f31a95e0bf457806c56",
          expected_seq: "42",
        },
      };

      const env = await dispatchInvoke(
        "start_post_effect_run_multi",
        startArgs(guardedArgs),
        { backend, shell: noShell, secrets: secrets(null) },
      );

      expect(env.ok).toBe(true);
      expect(methods.startPostEffectRunMulti).toHaveBeenCalledWith(
        scopedNativeArgs(guardedArgs),
        expect.any(Object),
        null,
        null,
      );
    },
  );

  it.each([
    ["missing", undefined, "impact_review"],
    ["null", null, "impact_review"],
    ["array", [], "impact_review"],
    [
      "wrong effect",
      {
        kind: "sqlite_write_clock_v1",
        expected_lineage: "5c469be051e34f31a95e0bf457806c56",
        expected_seq: "1",
      },
      "timeline_consistency",
    ],
    [
      "wrong kind",
      {
        kind: "other",
        expected_lineage: "5c469be051e34f31a95e0bf457806c56",
        expected_seq: "1",
      },
      "impact_review",
    ],
    [
      "missing lineage",
      {
        kind: "sqlite_write_clock_v1",
        expected_seq: "1",
      },
      "impact_review",
    ],
    [
      "number seq",
      {
        kind: "sqlite_write_clock_v1",
        expected_lineage: "5c469be051e34f31a95e0bf457806c56",
        expected_seq: 1,
      },
      "impact_review",
    ],
    [
      "leading zero",
      {
        kind: "sqlite_write_clock_v1",
        expected_lineage: "5c469be051e34f31a95e0bf457806c56",
        expected_seq: "01",
      },
      "impact_review",
    ],
    [
      "u64 overflow",
      {
        kind: "sqlite_write_clock_v1",
        expected_lineage: "5c469be051e34f31a95e0bf457806c56",
        expected_seq: "18446744073709551616",
      },
      "impact_review",
    ],
    [
      "the retired sqlite_revision_v1 kind",
      {
        kind: "sqlite_revision_v1",
        expected_lineage: "5c469be051e34f31a95e0bf457806c56",
        expected_seq: "1",
      },
      "impact_review",
    ],
    [
      "dashed uuid lineage",
      {
        kind: "sqlite_write_clock_v1",
        expected_lineage: "5c469be0-51e3-4f31-95e0-9bf457806c56",
        expected_seq: "1",
      },
      "impact_review",
    ],
    [
      "uppercase lineage",
      {
        kind: "sqlite_write_clock_v1",
        expected_lineage: "5C469BE051E34F31A95E0BF457806C56",
        expected_seq: "1",
      },
      "impact_review",
    ],
    [
      "extra key",
      {
        kind: "sqlite_write_clock_v1",
        expected_lineage: "5c469be051e34f31a95e0bf457806c56",
        expected_seq: "1",
        extra: true,
      },
      "impact_review",
    ],
  ])(
    "source_guard の不正値を native 呼出し前に拒否する: %s",
    async (_name, sourceGuard, effectType) => {
      const { backend, methods, calls } = makeBackend();
      const keyStore = secrets(null);

      const env = await dispatchInvoke(
        "start_post_effect_run_multi",
        {
          expectedWorkspacePath,
          args: {
            ...multiArgs,
            effect_type: effectType,
            source_guard: sourceGuard,
          },
        },
        { backend, shell: noShell, secrets: keyStore },
      );

      expect(env.ok).toBe(false);
      expect(methods.startPostEffectRunMulti).not.toHaveBeenCalled();
      expect(
        calls.filter((call) => call.method === "getAiSettings"),
      ).toHaveLength(0);
      expect(keyStore.getApiKeyForRequest).not.toHaveBeenCalled();
    },
  );

  it("safeStorage lookup失敗はinvoke rejectにせずsecret snapshotへ保存してnativeに渡す", async () => {
    const { backend, calls, methods } = makeBackend();
    const lookupError = "保存済み API キーを復号できません";
    const keyStore = {
      resolveApiKeyForRequest: vi.fn(),
      getApiKeyForRequest: vi.fn(() => {
        throw new Error(lookupError);
      }),
    };

    const env = await dispatchInvoke(
      "start_post_effect_run",
      startArgs(singleArgs),
      { backend, shell: noShell, secrets: keyStore },
    );

    expect(env).toEqual({
      ok: true,
      value: { run_id: "r-single", from_cache: false },
    });
    expect(methods.startPostEffectRun).toHaveBeenCalledExactlyOnceWith(
      scopedNativeArgs(singleArgs),
      { provider: "openai", model: "gpt-x" },
      null,
      lookupError,
    );
    expect(
      calls.filter((call) => call.method === "getAiSettings"),
    ).toHaveLength(1);
  });

  it.each([
    ["start_post_effect_run", "consistency"],
    ["start_post_effect_run", "review"],
    ["start_post_effect_run", "intent_drift"],
    ["start_post_effect_run", "pseudo_comment"],
    ["start_post_effect_run_multi", "timeline_consistency"],
  ])(
    "%s の effect=%s は role provider/endpoint override でキーをlookupする",
    async (cmd, effectType) => {
      const { backend, methods } = makeBackend();
      const keyStore = secrets("sk-role");
      const baseArgs = cmd.endsWith("_multi") ? multiArgs : singleArgs;
      const args = {
        ...baseArgs,
        effect_type: effectType,
        provider_override: "openai-compatible",
        endpoint_id_override: "role-endpoint",
      };

      const env = await dispatchInvoke(cmd, startArgs(args), {
        backend,
        shell: noShell,
        secrets: keyStore,
      });

      expect(env.ok).toBe(true);
      expect(keyStore.getApiKeyForRequest).toHaveBeenCalledExactlyOnceWith(
        { provider: "openai", model: "gpt-x" },
        "openai-compatible",
        "role-endpoint",
      );
      const method = cmd.endsWith("_multi")
        ? methods.startPostEffectRunMulti
        : methods.startPostEffectRun;
      expect(method).toHaveBeenCalledExactlyOnceWith(
        scopedNativeArgs(args),
        { provider: "openai", model: "gpt-x" },
        "sk-role",
        null,
      );
    },
  );

  it("単発 impact_review は guard 必須の multi 経路へ寄せ、secret 解決前に拒否する", async () => {
    const { backend, methods, calls } = makeBackend();
    const keyStore = secrets("sk-role");

    const env = await dispatchInvoke(
      "start_post_effect_run",
      {
        expectedWorkspacePath,
        args: {
          ...singleArgs,
          effect_type: "impact_review",
          prompt_version: "impact_review_v1.1",
        },
      },
      { backend, shell: noShell, secrets: keyStore },
    );

    expect(env.ok).toBe(false);
    expect(methods.startPostEffectRun).not.toHaveBeenCalled();
    expect(
      calls.filter((call) => call.method === "getAiSettings"),
    ).toHaveLength(0);
    expect(keyStore.getApiKeyForRequest).not.toHaveBeenCalled();
  });

  it.each(["typo_detection", "intra_scene_consistency", "meta_structure"])(
    "effect=%s はrequestにoverrideがあってもdefault provider/endpointでキーをlookupする",
    async (effectType) => {
      const { backend, methods } = makeBackend();
      const keyStore = secrets("sk-default");
      const args = {
        ...singleArgs,
        effect_type: effectType,
        provider_override: "anthropic",
        endpoint_id_override: "must-be-ignored",
      };

      const env = await dispatchInvoke(
        "start_post_effect_run",
        startArgs(args),
        { backend, shell: noShell, secrets: keyStore },
      );

      expect(env.ok).toBe(true);
      expect(keyStore.getApiKeyForRequest).toHaveBeenCalledExactlyOnceWith(
        { provider: "openai", model: "gpt-x" },
        undefined,
        undefined,
      );
      expect(methods.startPostEffectRun).toHaveBeenCalledExactlyOnceWith(
        scopedNativeArgs(args),
        { provider: "openai", model: "gpt-x" },
        "sk-default",
        null,
      );
    },
  );

  it("abort_post_effect_run は runId/projectId をpositional引数へ写像しunitをnullで返す", async () => {
    const { backend, methods } = makeBackend();

    const env = await dispatchInvoke(
      "abort_post_effect_run",
      { runId: "r1", projectId: "p1" },
      { backend, shell: noShell },
    );

    expect(env).toEqual({ ok: true, value: null });
    expect(methods.abortPostEffectRun).toHaveBeenCalledExactlyOnceWith(
      "r1",
      "p1",
    );
  });

  it.each(["start_post_effect_run", "start_post_effect_run_multi"])(
    "%s は outer args の欠落・null・配列・文字列をbackend呼出し前に拒否する",
    async (cmd) => {
      for (const invokeArgs of [
        {},
        { args: null },
        { args: [] },
        { args: "not-an-object" },
      ]) {
        const { backend, methods } = makeBackend();
        const env = await dispatchInvoke(cmd, invokeArgs, {
          backend,
          shell: noShell,
          secrets: secrets(null),
        });

        expect(env.ok).toBe(false);
        if (!env.ok) {
          expect(env.error).toContain(
            `invalid args \`args\` for command \`${cmd}\``,
          );
        }
        expect(methods.startPostEffectRun).not.toHaveBeenCalled();
        expect(methods.startPostEffectRunMulti).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["start_post_effect_run", "start_post_effect_run_multi"])(
    "%s は workspace path の欠落・不正値を設定/secret/native参照前に拒否する",
    async (cmd) => {
      for (const invokeArgs of [
        { args: singleArgs },
        { expectedWorkspacePath: null, args: singleArgs },
        { expectedWorkspacePath: "", args: singleArgs },
        { expectedWorkspacePath: 42, args: singleArgs },
      ]) {
        const { backend, methods, calls } = makeBackend();
        const keyStore = secrets(null);
        const env = await dispatchInvoke(cmd, invokeArgs, {
          backend,
          shell: noShell,
          secrets: keyStore,
        });

        expect(env.ok).toBe(false);
        if (!env.ok) {
          expect(env.error).toContain(
            `invalid args \`expectedWorkspacePath\` for command \`${cmd}\``,
          );
        }
        expect(
          calls.filter((call) => call.method === "getAiSettings"),
        ).toHaveLength(0);
        expect(keyStore.getApiKeyForRequest).not.toHaveBeenCalled();
        expect(methods.startPostEffectRun).not.toHaveBeenCalled();
        expect(methods.startPostEffectRunMulti).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    [{ projectId: "p1" }, "runId"],
    [{ runId: "r1" }, "projectId"],
    [{ runId: 42, projectId: "p1" }, "runId"],
    [{ runId: "r1", projectId: [] }, "projectId"],
  ])(
    "abort_post_effect_run は不正な $1 をbackend呼出し前に拒否する",
    async (invokeArgs, invalidKey) => {
      const { backend, methods } = makeBackend();
      const env = await dispatchInvoke("abort_post_effect_run", invokeArgs, {
        backend,
        shell: noShell,
      });

      expect(env.ok).toBe(false);
      if (!env.ok) {
        expect(env.error).toContain(
          `invalid args \`${invalidKey}\` for command \`abort_post_effect_run\``,
        );
      }
      expect(methods.abortPostEffectRun).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["start_post_effect_run", startArgs(singleArgs), "startPostEffectRun"],
    [
      "start_post_effect_run_multi",
      startArgs(multiArgs),
      "startPostEffectRunMulti",
    ],
    [
      "abort_post_effect_run",
      { runId: "r1", projectId: "p1" },
      "abortPostEffectRun",
    ],
  ])(
    "%s は旧native bindingでmethodが無ければ明示的なbackend unavailableを返す",
    async (cmd, invokeArgs, methodName) => {
      const { backend } = fakeBackend();
      const env = await dispatchInvoke(cmd, invokeArgs, {
        backend,
        shell: noShell,
        secrets: secrets(null),
      });

      expect(env).toMatchObject({
        ok: false,
        error: `${IPC_BACKEND_UNAVAILABLE_MARKER} native method ${methodName}`,
      });
    },
  );

  it.each(["start_post_effect_run", "start_post_effect_run_multi"])(
    "%s はsecrets未注入を明示エラーにする",
    async (cmd) => {
      const { backend, methods } = makeBackend();
      const invokeArgs = cmd.endsWith("_multi") ? multiArgs : singleArgs;
      const env = await dispatchInvoke(cmd, startArgs(invokeArgs), {
        backend,
        shell: noShell,
      });

      expect(env).toMatchObject({
        ok: false,
        error: `IPC_SECRETS_UNAVAILABLE: ${cmd}`,
      });
      expect(methods.startPostEffectRun).not.toHaveBeenCalled();
      expect(methods.startPostEffectRunMulti).not.toHaveBeenCalled();
    },
  );
});

describe("NIR-1 two-result command boundary", () => {
  const ownerKey = "related-scenes-owner:main-issued";
  const begin = {
    ownerKey,
    expectedWorkspacePath: "/workspace",
    projectId: "project",
    currentSceneId: "s2",
    query: "saved tail",
  };

  it("maps only validated begin fields and keeps operation ownership on follow-ups", async () => {
    const relatedScenesBegin = vi
      .fn()
      .mockResolvedValue('{"status":"raw-ready"}');
    const relatedScenesContinue = vi
      .fn()
      .mockResolvedValue('{"status":"available","scenes":[]}');
    const relatedScenesRelease = vi
      .fn()
      .mockResolvedValue('{"status":"released"}');
    const nir1EvidenceQualify = vi
      .fn()
      .mockResolvedValue('{"status":"unavailable","reason":"invalidated"}');
    const deps = {
      backend: {
        relatedScenesBegin,
        relatedScenesContinue,
        relatedScenesRelease,
        nir1EvidenceQualify,
      } as unknown as NapiBackendLike,
      shell: {},
    };
    expect(
      await dispatchInvoke(
        "related_scenes_begin",
        { ...begin, arbitraryDb: "/other" },
        deps,
      ),
    ).toMatchObject({ ok: true });
    expect(relatedScenesBegin).toHaveBeenCalledExactlyOnceWith(begin);
    await dispatchInvoke(
      "related_scenes_continue",
      { ownerKey, operationTicket: "ticket", projectId: "cannot-rebind" },
      deps,
    );
    expect(relatedScenesContinue).toHaveBeenCalledExactlyOnceWith(
      ownerKey,
      "ticket",
    );
    await dispatchInvoke(
      "related_scenes_release",
      { ownerKey, operationTicket: "ticket" },
      deps,
    );
    expect(relatedScenesRelease).toHaveBeenCalledExactlyOnceWith(
      ownerKey,
      "ticket",
    );
    await dispatchInvoke(
      "nir1_evidence_qualify",
      { ownerKey, navigationIdentity: "handle", sceneId: "cannot-rebind" },
      deps,
    );
    expect(nir1EvidenceQualify).toHaveBeenCalledExactlyOnceWith(
      ownerKey,
      "handle",
    );
  });

  it("validates the bounded rule scene projection without dropping the begin ticket", async () => {
    const row = { sceneId: "qirin", sceneTitle: "Kavor", synopsis: "Norel" };
    const ir = { status: "pending", operationTicket: "ticket" };
    const send = async (ruleScenes: unknown) =>
      dispatchInvoke("related_scenes_begin", begin, {
        backend: {
          relatedScenesBegin: async () => JSON.stringify({ ir, ruleScenes }),
        } as unknown as NapiBackendLike,
        shell: {},
      });
    expect(await send([row])).toEqual({
      ok: true,
      value: { ir, ruleScenes: [row] },
    });
    for (const malformed of [
      undefined,
      {},
      [null],
      [row, row, row],
      [{ ...row, reason: "Tavor" }],
      [{ ...row, sceneId: " " }],
      [{ ...row, sceneId: "x".repeat(201) }],
      [{ ...row, sceneTitle: "𐀀".repeat(257) }],
      [{ ...row, synopsis: "x".repeat(2049) }],
      [{ ...row, synopsis: 7 }],
    ]) {
      expect(await send(malformed)).toEqual({
        ok: true,
        value: { ir, ruleScenes: [] },
      });
    }
  });

  it("rejects malformed begin bindings before Native execution", async () => {
    const relatedScenesBegin = vi.fn();
    const deps = {
      backend: { relatedScenesBegin } as unknown as NapiBackendLike,
      shell: {},
    };
    for (const invalid of [
      { ...begin, ownerKey: "" },
      { ...begin, expectedWorkspacePath: "" },
      { ...begin, projectId: "" },
      { ...begin, currentSceneId: "" },
      { ...begin, query: " " },
      { ...begin, query: "x".repeat(501) },
      { ...begin, query: 7 },
    ])
      expect(
        (await dispatchInvoke("related_scenes_begin", invalid, deps)).ok,
      ).toBe(false);
    expect(relatedScenesBegin).not.toHaveBeenCalled();
  });

  it("passes the optional Graph seed only when present, so a seedless begin stays byte-identical", async () => {
    const relatedScenesBegin = vi
      .fn()
      .mockResolvedValue('{"status":"raw-ready"}');
    const deps = {
      backend: { relatedScenesBegin } as unknown as NapiBackendLike,
      shell: {},
    };
    await dispatchInvoke("related_scenes_begin", begin, deps);
    await dispatchInvoke(
      "related_scenes_begin",
      { ...begin, graphSeedEntityId: undefined },
      deps,
    );
    for (const call of relatedScenesBegin.mock.calls) {
      expect(call[0]).toEqual(begin);
      expect(Object.keys(call[0] as object)).toEqual(Object.keys(begin));
    }
    await dispatchInvoke(
      "related_scenes_begin",
      { ...begin, graphSeedEntityId: "entity-1" },
      deps,
    );
    expect(relatedScenesBegin).toHaveBeenLastCalledWith({
      ...begin,
      graphSeedEntityId: "entity-1",
    });
    expect(relatedScenesBegin).toHaveBeenCalledTimes(3);
  });

  it("rejects an unusable Graph seed before Native execution", async () => {
    const relatedScenesBegin = vi.fn();
    const deps = {
      backend: { relatedScenesBegin } as unknown as NapiBackendLike,
      shell: {},
    };
    for (const graphSeedEntityId of [
      "",
      " ",
      "\t\n",
      "e".repeat(201),
      null,
      7,
      ["entity"],
      { id: "entity" },
    ])
      expect(
        (
          await dispatchInvoke(
            "related_scenes_begin",
            { ...begin, graphSeedEntityId },
            deps,
          )
        ).ok,
        JSON.stringify(graphSeedEntityId),
      ).toBe(false);
    expect(relatedScenesBegin).not.toHaveBeenCalled();
    // The boundary itself still passes.
    await dispatchInvoke(
      "related_scenes_begin",
      { ...begin, graphSeedEntityId: "e".repeat(200) },
      {
        backend: {
          relatedScenesBegin: vi.fn().mockResolvedValue("{}"),
        } as unknown as NapiBackendLike,
        shell: {},
      },
    );
  });

  it("validates the workspace, cursor and bounds of a relation review page", async () => {
    const command = "nir1_entity_relation_bulk_review_list";
    const request = {
      expectedWorkspacePath: "/workspace",
      projectId: "p",
      cursor: null,
      limit: 50,
    };
    const list = vi.fn().mockResolvedValue('{"rows":[]}');
    const backend = {
      nir1EntityRelationBulkReviewList: list,
    } as unknown as NapiBackendLike;
    for (const override of [
      { extra: true },
      { projectId: "" },
      { projectId: " p" },
      { expectedWorkspacePath: "" },
      { expectedWorkspacePath: "/workspace " },
      { cursor: undefined },
      { cursor: "" },
      { cursor: "x " },
      { cursor: 1 },
      { limit: 0 },
      { limit: 51 },
      { limit: 1.1 },
      { limit: "1" },
    ]) {
      const reply = await dispatchInvoke(
        command,
        { ...request, ...override },
        { backend, shell: {} },
      );
      expect(reply).toMatchObject({
        ok: false,
        error: expect.stringContaining("invalid args"),
      });
    }
    expect(list).not.toHaveBeenCalled();
    for (const args of [request, { ...request, cursor: "page-2", limit: 1 }]) {
      expect(
        await dispatchInvoke(command, args, { backend, shell: {} }),
      ).toEqual({
        ok: true,
        value: { rows: [] },
      });
      expect(list).toHaveBeenLastCalledWith(args);
    }
    expect(
      await dispatchInvoke(command, request, { backend: null, shell: {} }),
    ).toEqual({
      ok: false,
      error: `IPC_BACKEND_UNAVAILABLE: ${command}`,
      errorInfo: {
        code: "IPC_BACKEND_UNAVAILABLE",
        message: `IPC_BACKEND_UNAVAILABLE: ${command}`,
        outcome: "failed",
        retryable: false,
      },
    });
  });

  describe("nir1_entity_relation_approved_codex_filter", () => {
    const command = "nir1_entity_relation_approved_codex_filter";
    const request = {
      expectedWorkspacePath: "/workspace/project-1",
      projectId: "project-1",
      codexEntryIds: ["codex-b", "codex-a"],
    };
    const setup = () => {
      const nir1EntityRelationApprovedCodexFilter = vi.fn().mockResolvedValue(
        JSON.stringify({
          status: "available",
          approvedCodexEntryIds: ["codex-b"],
        }),
      );
      return {
        nir1EntityRelationApprovedCodexFilter,
        deps: {
          backend: {
            nir1EntityRelationApprovedCodexFilter,
          } as unknown as NapiBackendLike,
          shell: {},
        },
      };
    };

    it("maps the workspace-bound request and parses the approved ID subset", async () => {
      const { nir1EntityRelationApprovedCodexFilter, deps } = setup();
      expect(await dispatchInvoke(command, request, deps)).toEqual({
        ok: true,
        value: { status: "available", approvedCodexEntryIds: ["codex-b"] },
      });
      expect(
        nir1EntityRelationApprovedCodexFilter,
      ).toHaveBeenCalledExactlyOnceWith(request);
    });

    it("accepts 64 IDs and rejects empty, oversized, duplicate, or malformed IDs", async () => {
      const { nir1EntityRelationApprovedCodexFilter, deps } = setup();
      const ids = Array.from({ length: 64 }, (_, index) => `codex-${index}`);
      expect(
        (
          await dispatchInvoke(
            command,
            { ...request, codexEntryIds: ids },
            deps,
          )
        ).ok,
      ).toBe(true);
      for (const codexEntryIds of [
        [],
        Array.from({ length: 65 }, (_, index) => `codex-${index}`),
        ["codex-a", "codex-a"],
        [""],
        ["  "],
        [" codex-a"],
        ["\u0085codex-a"],
        ["c".repeat(513)],
        [null],
        [7],
        "codex-a",
      ]) {
        expect(
          (await dispatchInvoke(command, { ...request, codexEntryIds }, deps))
            .ok,
        ).toBe(false);
      }
      expect(
        nir1EntityRelationApprovedCodexFilter,
      ).toHaveBeenCalledExactlyOnceWith({ ...request, codexEntryIds: ids });
    });

    it("matches Rust whitespace and UTF-16 length boundaries", async () => {
      const { nir1EntityRelationApprovedCodexFilter, deps } = setup();
      const id = "a".repeat(512);
      const boundaryRequest = {
        ...request,
        codexEntryIds: ["codex-b", id],
      };
      expect((await dispatchInvoke(command, boundaryRequest, deps)).ok).toBe(
        true,
      );
      expect(
        nir1EntityRelationApprovedCodexFilter,
      ).toHaveBeenCalledExactlyOnceWith(boundaryRequest);
      for (const args of [
        { ...request, projectId: "\u0085p" },
        { ...request, expectedWorkspacePath: "\u0085/workspace" },
      ]) {
        expect((await dispatchInvoke(command, args, deps)).ok).toBe(false);
      }
    });

    it("reports an absent Native backend", async () => {
      const result = await dispatchInvoke(command, request, {
        backend: {} as unknown as NapiBackendLike,
        shell: {},
      });
      expect(result.ok).toBe(false);
    });
  });

  describe("related_scenes_graph_continue", () => {
    const wait = {
      ownerKey,
      operationTicket: "ticket",
      rawSceneIds: ["a", "b"],
    };
    const settle = { ownerKey, operationTicket: "ticket", settle: "used" };
    const setup = () => {
      const relatedScenesGraphContinue = vi
        .fn()
        .mockResolvedValue('{"status":"unavailable","reason":"warming"}');
      return {
        relatedScenesGraphContinue,
        deps: {
          backend: {
            relatedScenesGraphContinue,
          } as unknown as NapiBackendLike,
          shell: {},
        },
      };
    };

    it("maps the wait form and the settle form to (ownerKey, request) and nothing else", async () => {
      const { relatedScenesGraphContinue, deps } = setup();
      expect(
        await dispatchInvoke("related_scenes_graph_continue", wait, deps),
      ).toEqual({
        ok: true,
        value: { status: "unavailable", reason: "warming" },
      });
      expect(relatedScenesGraphContinue).toHaveBeenLastCalledWith(ownerKey, {
        operationTicket: "ticket",
        rawSceneIds: ["a", "b"],
      });
      for (const value of ["used", "unused", "cancelled"]) {
        await dispatchInvoke(
          "related_scenes_graph_continue",
          { ...settle, settle: value },
          deps,
        );
        expect(relatedScenesGraphContinue).toHaveBeenLastCalledWith(ownerKey, {
          operationTicket: "ticket",
          settle: value,
        });
      }
      // an empty list is a valid wait (no Raw hit selected)
      await dispatchInvoke(
        "related_scenes_graph_continue",
        { ...wait, rawSceneIds: [] },
        deps,
      );
      expect(relatedScenesGraphContinue).toHaveBeenLastCalledWith(ownerKey, {
        operationTicket: "ticket",
        rawSceneIds: [],
      });
      expect(relatedScenesGraphContinue).toHaveBeenCalledTimes(5);
    });

    it("keeps the Main-issued identity out of the request and passes it as the trailing argument", async () => {
      const { relatedScenesGraphContinue, deps } = setup();
      const args = { ...wait };
      Object.defineProperty(args, "callerIdentity", {
        value: { callerId: "main-issued" },
        enumerable: false,
      });
      await dispatchInvoke("related_scenes_graph_continue", args, deps);
      const call = relatedScenesGraphContinue.mock.calls[0]!;
      expect(call).toHaveLength(3);
      expect(call[2]).toBe(JSON.stringify({ callerId: "main-issued" }));
      expect(Object.keys(call[1] as object)).toEqual([
        "operationTicket",
        "rawSceneIds",
      ]);
    });

    it("accepts exactly 8 Scene IDs and rejects 9, and enforces the ID bounds", async () => {
      const { relatedScenesGraphContinue, deps } = setup();
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`);
      expect(
        (
          await dispatchInvoke(
            "related_scenes_graph_continue",
            { ...wait, rawSceneIds: ids(8) },
            deps,
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await dispatchInvoke(
            "related_scenes_graph_continue",
            { ...wait, rawSceneIds: [`${"x".repeat(200)}`] },
            deps,
          )
        ).ok,
      ).toBe(true);
      expect(relatedScenesGraphContinue).toHaveBeenCalledTimes(2);
      for (const invalid of [
        { ...wait, rawSceneIds: ids(9) },
        { ...wait, rawSceneIds: ["a", "a"] },
        { ...wait, rawSceneIds: ["a", ""] },
        { ...wait, rawSceneIds: ["a", "  "] },
        { ...wait, rawSceneIds: ["x".repeat(201)] },
        { ...wait, rawSceneIds: ["a", 7] },
        { ...wait, rawSceneIds: ["a", null] },
        { ...wait, rawSceneIds: "a" },
        { ...wait, rawSceneIds: null },
        { ...wait, operationTicket: "" },
        { ...wait, operationTicket: "   " },
        { ...wait, operationTicket: "t".repeat(201) },
        { ...wait, operationTicket: 7 },
        { ...wait, ownerKey: "" },
        { operationTicket: "ticket", rawSceneIds: [] },
      ])
        expect(
          (await dispatchInvoke("related_scenes_graph_continue", invalid, deps))
            .ok,
          JSON.stringify(invalid),
        ).toBe(false);
      expect(relatedScenesGraphContinue).toHaveBeenCalledTimes(2);
    });

    it("keeps the 8-ID Raw bound equal to the ranking policy's maxScenes (not duplicated elsewhere)", () => {
      const policy = JSON.parse(
        readFileSync(
          new URL(
            "../../policies/narrative/nir1-related-scenes-ranking.json",
            import.meta.url,
          ),
          "utf8",
        ),
      ) as { fusion: { maxScenes: number } };
      // The wire accepts exactly `maxScenes` Raw IDs: the boundary test above
      // (8 accepted, 9 rejected) must move with the policy.
      expect(policy.fusion.maxScenes).toBe(8);
    });

    it("rejects both forms together, neither form, a bad settle value and every unknown key", async () => {
      const { relatedScenesGraphContinue, deps } = setup();
      for (const invalid of [
        { ...wait, settle: "used" },
        { ownerKey, operationTicket: "ticket" },
        { ...settle, settle: "USED" },
        { ...settle, settle: "settled" },
        { ...settle, settle: "" },
        { ...settle, settle: null },
        { ...settle, settle: true },
        { ...wait, projectId: "cannot-rebind" },
        { ...settle, extra: 1 },
        { ...wait, queryBinding: "x" },
      ])
        expect(
          (await dispatchInvoke("related_scenes_graph_continue", invalid, deps))
            .ok,
          JSON.stringify(invalid),
        ).toBe(false);
      expect(relatedScenesGraphContinue).not.toHaveBeenCalled();
    });

    it("reports backend absence and version skew as explicit errors", async () => {
      expect(
        await dispatchInvoke("related_scenes_graph_continue", wait, {
          backend: null,
          shell: {},
        }),
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining("IPC_BACKEND_UNAVAILABLE"),
      });
      expect(
        await dispatchInvoke("related_scenes_graph_continue", wait, {
          backend: {} as NapiBackendLike,
          shell: {},
        }),
      ).toMatchObject({ ok: false });
    });
  });

  it("exposes explicit backend/version-skew errors, and never exposes owner release to renderer", async () => {
    for (const command of [
      "related_scenes_begin",
      "related_scenes_continue",
      "related_scenes_release",
      "nir1_evidence_qualify",
    ]) {
      expect(
        await dispatchInvoke(command, begin, { backend: null, shell: {} }),
      ).toMatchObject({
        ok: false,
        error: expect.stringContaining("IPC_BACKEND_UNAVAILABLE"),
      });
      expect(
        await dispatchInvoke(command, begin, {
          backend: {} as NapiBackendLike,
          shell: {},
        }),
      ).toMatchObject({ ok: false });
    }
    expect(NAPI_COMMANDS).not.toHaveProperty("related_scenes_release_owner");
  });
});

describe("DA-2 profile activation contract (DR-DA2-9, DR-DA2-16)", () => {
  it("Main-only profile activation N-API is absent from NAPI_COMMANDS", () => {
    const names = Object.keys(NAPI_COMMANDS);
    for (const forbidden of [
      "activate_profile_egress",
      "profile_activation_preview",
      "profile_activation_issue",
      "profile_activation_consume",
      "profile_activation_commit",
      "profile_activation_abort_in_flight",
      "main_open_pre_publication_gate",
      "request_profile_activation",
      "get_profile_egress_status",
    ]) {
      expect(names, forbidden).not.toContain(forbidden);
    }
  });

  it("no NAPI_COMMANDS entry calls a Main-only N-API (R-2)", () => {
    const source = readFileSync(
      new URL("./ipcContract.ts", import.meta.url),
      "utf8",
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    const start = source.indexOf("export const NAPI_COMMANDS");
    const end = source.indexOf("\n};\n", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    const MAIN_ONLY =
      "profileActivation\\w+|mainOpenPrePublicationGate|mainGrant(?:Preview|Issue|Revoke\\w*)|mainNir1LocalGenerationCancelSender|agentRun[A-Z]\\w*";
    // A call through the backend argument in any form.
    expect(
      [
        ...body.matchAll(
          new RegExp(`\\bb\\s*(?:\\?\\.|\\.)\\s*(?:${MAIN_ONLY})\\b`, "g"),
        ),
      ].map((match) => match[0]),
    ).toEqual([]);
    // Nor by name (`b["…"]`, `requireMethod(…, "…")`).
    expect(
      [...body.matchAll(new RegExp(`["'\`](?:${MAIN_ONLY})["'\`]`, "g"))].map(
        (match) => match[0],
      ),
    ).toEqual([]);
    // In the whole contract, the Main-only names appear only as optional
    // members of NapiBackendLike (`name?(`), never as a use.
    // 共有 wire の import パスを Native メソッド名の検査から除く。
    const uses = [
      ...source
        .replace(
          /from "\.\/agentRun(?:Checkpoint|Lifecycle|Resume)Wire\.js";/gu,
          "",
        )
        .matchAll(new RegExp(`\\b(?:${MAIN_ONLY})\\b(?!\\?\\()`, "g")),
    ].map((match) => match[0]);
    expect(uses).toEqual([]);
  });

  it("the request and the state are Main-processed commands; the state event is a Main event only", () => {
    expect(SHELL_COMMAND_NAMES).toEqual(
      expect.arrayContaining([
        "request_profile_activation",
        "get_profile_egress_status",
      ]),
    );
    expect(MAIN_EVENT_CHANNEL_ALLOWLIST).toContain("profile-egress:state");
    expect(
      (BACKEND_EVENT_CHANNEL_ALLOWLIST as readonly string[]).includes(
        "profile-egress:state",
      ),
    ).toBe(false);
    expect(
      (RENDERER_EVENT_CHANNEL_ALLOWLIST as readonly string[]).includes(
        "profile-egress:state",
      ),
    ).toBe(false);
  });
});

describe("main-only AgentRun N-API (DR-A3-19)", () => {
  it("registers the Native declarations only in the backend type", () => {
    const declarations = readFileSync(
      new URL("../native/grimodex-node/index.d.ts", import.meta.url),
      "utf8",
    );
    const contract = readFileSync(
      new URL("./ipcContract.ts", import.meta.url),
      "utf8",
    );
    const backendType =
      /export interface NapiBackendLike \{([\s\S]*?)^\}/mu.exec(contract)?.[1];
    expect(backendType).toBeDefined();
    const nativeNames = [
      ...declarations.matchAll(/^\s+(agentRun\w+)\(/gmu),
    ].map((match) => match[1]);
    expect(nativeNames).toEqual(
      expect.arrayContaining([
        "agentRunAppendToolCalls",
        "agentRunAddAuditExecutionId",
        "agentRunFinishWithoutMessages",
        "agentRunListOwned",
      ]),
    );
    expect(nativeNames).not.toContain("agentRunAppendToolCall");
    const registeredNames = [
      ...backendType!.matchAll(/^\s+(agentRun\w+)\?\(/gmu),
    ].map((match) => match[1]);
    expect(registeredNames.sort()).toEqual(nativeNames.sort());

    const isAgentRunCommand = (name: string) =>
      /^agent(?:_run_|Run[A-Z])/u.test(name);
    expect(Object.keys(NAPI_COMMANDS).filter(isAgentRunCommand)).toEqual([]);
    expect(SHELL_COMMAND_NAMES.filter(isAgentRunCommand).sort()).toEqual([
      "agent_run_checkpoint",
      "agent_run_close_after_preserve",
      "agent_run_interrupted_content",
      "agent_run_interrupted_status",
      "agent_run_notify",
      "agent_run_resume",
    ]);
  });
});

describe("agent_run_notify shell contract", () => {
  it("registers exactly one Main command and no Native entry", () => {
    expect(
      SHELL_COMMAND_NAMES.filter((name) => name === "agent_run_notify"),
    ).toEqual(["agent_run_notify"]);
    expect(Object.keys(NAPI_COMMANDS)).not.toContain("agent_run_notify");
  });

  it("returns the shell handler's value with no Native backend", async () => {
    const request = {
      event: "finalized",
      projectId: "project",
      operationId: "operation",
      expectedWorkspacePath: "/workspace",
    };
    const handler = vi.fn(async () => ({ status: "recorded" }) as const);
    await expect(
      dispatchInvoke("agent_run_notify", request, {
        backend: null,
        shell: { agent_run_notify: handler },
      }),
    ).resolves.toEqual({ ok: true, value: { status: "recorded" } });
    expect(handler).toHaveBeenCalledExactlyOnceWith(request);
    await expect(
      dispatchInvoke("agent_run_notify", request, {
        backend: null,
        shell: {},
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("IPC_UNIMPLEMENTED"),
    });
  });
});

it.each([
  "agent_run_checkpoint",
  "agent_run_interrupted_status",
  "agent_run_interrupted_content",
  "agent_run_close_after_preserve",
  "agent_run_resume",
] as const)("%s を Native なしで shell に渡す", async (command) => {
  const request = { projectId: "project" };
  const handler = vi.fn(async () => ({ status: "not_recording" }) as const);
  await expect(
    dispatchInvoke(command, request, {
      backend: null,
      shell: { [command]: handler },
    }),
  ).resolves.toEqual({ ok: true, value: { status: "not_recording" } });
  expect(handler).toHaveBeenCalledExactlyOnceWith(request);
});

describe("model-capability snapshot contract (PR-C2, Q17)", () => {
  it("is one read-only Main command, never a Native one, and starts no fetch", () => {
    expect(SHELL_COMMAND_NAMES).toContain("get_model_capability_snapshot");
    expect(Object.keys(NAPI_COMMANDS)).not.toContain(
      "get_model_capability_snapshot",
    );
    // The renderer can read the adopted snapshot only: there is no command
    // that starts, forces, or configures a fetch.
    expect(
      [...SHELL_COMMAND_NAMES, ...Object.keys(NAPI_COMMANDS)].filter((name) =>
        /model_(capab|info|registry)/u.test(name),
      ),
    ).toEqual(["get_model_capability_snapshot"]);
  });

  it("dispatches to the Main handler and wraps the value in an Envelope", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const result = await dispatchInvoke(
      "get_model_capability_snapshot",
      {},
      {
        backend: null,
        shell: {
          get_model_capability_snapshot: async (args) => {
            calls.push(args);
            return { origin: "bundled" };
          },
        },
      },
    );
    expect(result).toEqual({ ok: true, value: { origin: "bundled" } });
    expect(calls).toEqual([{}]);
  });
});

describe("PUB-G #36 unsaved-edits guard contract (DR-PUBG-36-1)", () => {
  it("report_unsaved_edits is a Main-processed command, never a Native one", () => {
    expect(SHELL_COMMAND_NAMES).toContain("report_unsaved_edits");
    expect(Object.keys(NAPI_COMMANDS)).not.toContain("report_unsaved_edits");
  });

  it("the retained notice is a Main event only", () => {
    expect(MAIN_EVENT_CHANNEL_ALLOWLIST).toContain(
      "app:unsaved-edits-retained",
    );
    expect(
      (BACKEND_EVENT_CHANNEL_ALLOWLIST as readonly string[]).includes(
        "app:unsaved-edits-retained",
      ),
    ).toBe(false);
    expect(
      (RENDERER_EVENT_CHANNEL_ALLOWLIST as readonly string[]).includes(
        "app:unsaved-edits-retained",
      ),
    ).toBe(false);
  });

  it("WORKSPACE_QUARANTINED is its own non-retryable code, not WORKSPACE_SWITCHING", () => {
    const quarantined = classifyKnownIpcError(
      "WORKSPACE_QUARANTINED: workspace is quarantined; DB access is rejected until restart",
    );
    expect(quarantined).toMatchObject({
      code: "WORKSPACE_QUARANTINED",
      retryable: false,
      outcome: "failed",
    });
    expect(
      classifyKnownIpcError(
        "WORKSPACE_SWITCHING: workspace is switching; DB access is temporarily rejected",
      )?.code,
    ).toBe("WORKSPACE_SWITCHING");
    expect(
      classifyKnownIpcError(
        "TIMELAPSE_APPEND_AUTHORITY_CHANGED: workspace authority changed",
      ),
    ).toMatchObject({
      code: "TIMELAPSE_APPEND_AUTHORITY_CHANGED",
      retryable: false,
      outcome: "failed",
    });
  });
});

describe("Mastra agent turn contract (MP-3b and MP-5a)", () => {
  it("the three commands are Main-processed, never Native ones, and no Main-only N-API was added", () => {
    expect(SHELL_COMMAND_NAMES).toEqual(
      expect.arrayContaining([
        "mastra_agent_turn_start",
        "mastra_agent_turn_cancel",
        "mastra_agent_turn_answer",
      ]),
    );
    expect(
      Object.keys(NAPI_COMMANDS).filter((name) => /mastra/iu.test(name)),
    ).toEqual([]);
    // Gate L is Main's only (DR-MP3-2): the backend contract has no member for it.
    const source = readFileSync(
      new URL("./ipcContract.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/mainMastra|mastraAgentTurn\w*\?\(/u);
    // They are added at the end of the shell list and nowhere else.
    expect(SHELL_COMMAND_NAMES.slice(-3)).toEqual([
      "mastra_agent_turn_start",
      "mastra_agent_turn_cancel",
      "mastra_agent_turn_answer",
    ]);
    expect(
      SHELL_COMMAND_NAMES.filter((name) => name.startsWith("mastra_")).sort(),
    ).toEqual([
      "mastra_agent_turn_answer",
      "mastra_agent_turn_cancel",
      "mastra_agent_turn_start",
      "mastra_memory_consent_request",
      "mastra_memory_consent_revoke",
      "mastra_memory_consent_status",
    ]);
  });

  it("dispatches to the Main handler and wraps its value; without a handler it is unimplemented", async () => {
    const seen: unknown[] = [];
    const result = await dispatchInvoke(
      "mastra_agent_turn_start",
      { turnId: "t" },
      {
        backend: null,
        shell: {
          mastra_agent_turn_start: async (args) => {
            seen.push(args);
            return {
              status: "refused",
              command: "start",
              reason: "gate-closed",
            };
          },
        },
      },
    );
    expect(result).toEqual({
      ok: true,
      value: { status: "refused", command: "start", reason: "gate-closed" },
    });
    expect(seen).toEqual([{ turnId: "t" }]);
    const answerSeen: unknown[] = [];
    const answer = await dispatchInvoke(
      "mastra_agent_turn_answer",
      { requestId: "not-yet-validated" },
      {
        backend: null,
        shell: {
          mastra_agent_turn_answer: async (args) => {
            answerSeen.push(args);
            return { status: "refused", reason: "invalid" };
          },
        },
      },
    );
    expect(answer).toEqual({
      ok: true,
      value: { status: "refused", reason: "invalid" },
    });
    expect(answerSeen).toEqual([{ requestId: "not-yet-validated" }]);
    const missing = await dispatchInvoke(
      "mastra_agent_turn_cancel",
      {},
      { backend: null, shell: {} },
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain(IPC_UNIMPLEMENTED_MARKER);
  });
});

describe("runAiAuditAppendBatch (the sink's way into ai_audit_append_batch, MP-3b)", () => {
  const event = {
    eventId: "e-1",
    executionId: "x-1",
    operationId: "o-1",
    parentExecutionId: null,
    pathId: "chat_agent_main",
    eventType: "execution.started",
    timestamp: 1,
    payload: { captureState: "complete" },
  };

  function appendBackend() {
    const calls: unknown[][] = [];
    const backend = {
      aiAuditAppendBatch: async (...args: unknown[]) => {
        calls.push(args);
        return JSON.stringify({
          insertedCount: 1,
          tailSequence: 1,
          tailHash: "h",
        });
      },
    } as unknown as NapiBackendLike;
    return { backend, calls };
  }

  const injectedPayload = {
    captureState: "complete",
    appVersion: "1.2.3",
    conversationId: "chat-1",
    inputId: "input-1",
    turnId: "o-1",
    midTurn: true,
  };

  function injectedBatch(payload: Record<string, unknown>) {
    return {
      expectedWorkspacePath: "/ws",
      projectId: "p",
      events: [
        { ...event, eventType: "request.dispatched" },
        {
          ...event,
          eventId: "e-2",
          eventType: "request.input.injected",
          payload,
        },
      ],
    };
  }

  it.each(["conversationId", "inputId", "turnId", "midTurn"])(
    "差し込みの %s が欠けた batch は Native に渡さない",
    async (key) => {
      const { backend, calls } = appendBackend();
      const payload: Record<string, unknown> = { ...injectedPayload };
      delete payload[key];
      await expect(
        runAiAuditAppendBatch(backend, injectedBatch(payload)),
      ).rejects.toThrow(key);
      expect(calls).toEqual([]);
    },
  );

  it.each([
    ["余分な欄", { request: { text: "extra" } }],
    ["129 文字の inputId", { inputId: "a".repeat(129) }],
    ["絵文字 129 文字の inputId", { inputId: "😀".repeat(129) }],
  ] as const)("汎用 append で差し込みの %s を拒否する", async (_, extra) => {
    const { backend, calls } = appendBackend();
    await expect(
      NAPI_COMMANDS.ai_audit_append_batch.run(
        backend,
        injectedBatch({ ...injectedPayload, ...extra }),
        { backend, shell: {} },
      ),
    ).rejects.toThrow(/request\.input\.injected/);
    expect(calls).toEqual([]);
  });

  it("差し込みの inputId は 128 文字まで Native に渡す", async () => {
    const { backend, calls } = appendBackend();
    const args = injectedBatch({
      ...injectedPayload,
      inputId: "😀".repeat(128),
    });
    await runAiAuditAppendBatch(backend, args);
    expect(calls).toEqual([["/ws", "p", args.events]]);
  });

  it("makes the same call as the NAPI entry for the same arguments", async () => {
    const args = {
      expectedWorkspacePath: "/ws",
      projectId: "p",
      events: [event],
    };
    const viaEntry = appendBackend();
    const viaHelper = appendBackend();
    const entry = await NAPI_COMMANDS.ai_audit_append_batch.run(
      viaEntry.backend,
      args,
      { backend: viaEntry.backend, shell: {} },
    );
    const helper = await runAiAuditAppendBatch(viaHelper.backend, args);
    expect(helper).toEqual(entry);
    expect(viaHelper.calls).toEqual(viaEntry.calls);
    expect(viaHelper.calls).toEqual([["/ws", "p", [event]]]);
  });

  it("refuses the same arguments before the backend is called", async () => {
    for (const args of [
      { projectId: "p", events: [event] },
      { expectedWorkspacePath: "/ws", projectId: " p", events: [event] },
      { expectedWorkspacePath: "/ws", projectId: "p", events: [] },
      {
        expectedWorkspacePath: "/ws",
        projectId: "p",
        events: [{ ...event, extra: 1 }],
      },
      {
        expectedWorkspacePath: "/ws",
        projectId: "p",
        events: [{ ...event, eventType: "x" }],
      },
      {
        expectedWorkspacePath: "/ws",
        projectId: "p",
        events: [{ ...event, pathId: "nir1_local_generation_writing" }],
      },
    ]) {
      const viaHelper = appendBackend();
      const viaEntry = appendBackend();
      const helperError = await runAiAuditAppendBatch(
        viaHelper.backend,
        args,
      ).then(
        () => null,
        (error: unknown) => String(error),
      );
      const entryError = await NAPI_COMMANDS.ai_audit_append_batch
        .run(viaEntry.backend, args, { backend: viaEntry.backend, shell: {} })
        .then(
          () => null,
          (error: unknown) => String(error),
        );
      expect(helperError).not.toBeNull();
      expect(helperError).toBe(entryError);
      expect(viaHelper.calls).toEqual([]);
    }
  });
});

describe("resolveRequiredAiKeyAndSettings is shared, not copied (MP-3b, DR-MP3-13)", () => {
  it("reads the settings once and resolves the key from that same snapshot", async () => {
    const settingsReads: number[] = [];
    const backend = {
      getAiSettings: async () => {
        settingsReads.push(1);
        return JSON.stringify({ provider: "anthropic" });
      },
    } as unknown as NapiBackendLike;
    const resolved: unknown[][] = [];
    const result = await resolveRequiredAiKeyAndSettings(
      backend,
      { provider: "anthropic", endpointId: null },
      {
        backend,
        shell: {},
        secrets: {
          resolveApiKeyForRequest: (...args: unknown[]) => {
            resolved.push(args);
            return "k";
          },
        } as never,
      },
      "send_agent_message",
    );
    expect(result).toEqual({
      settings: { provider: "anthropic" },
      apiKey: "k",
    });
    expect(settingsReads).toHaveLength(1);
    expect(resolved).toEqual([[{ provider: "anthropic" }, "anthropic", null]]);
    // Without a secrets resolver it is a configuration error, not a read.
    await expect(
      resolveRequiredAiKeyAndSettings(backend, {}, { backend, shell: {} }, "c"),
    ).rejects.toThrow("IPC_SECRETS_UNAVAILABLE");
    expect(settingsReads).toHaveLength(1);
  });
});

it("作者の前後関係の一覧は skipBrokenRows の真偽値だけを追加で受ける", async () => {
  const list = vi.fn(async () => "[]");
  const backend = {
    narrativeAuthorOrderList: list,
  } as unknown as NapiBackendLike;
  const run = (args: object) =>
    NAPI_COMMANDS.narrative_author_order_list.run(
      backend,
      { projectId: "p", ...args },
      {} as never,
    );
  await run({});
  expect(list).toHaveBeenCalledExactlyOnceWith("p");
  for (const skipBrokenRows of [false, true]) {
    await run({ skipBrokenRows });
    expect(list).toHaveBeenLastCalledWith("p", skipBrokenRows);
  }
  for (const skipBrokenRows of [null, undefined, 0, "true", {}, []]) {
    await expect(run({ skipBrokenRows })).rejects.toThrow(/boolean/);
  }
  await expect(run({ skipBrokenRows: true, extra: false })).rejects.toThrow(
    /unknown field/,
  );
  expect(list).toHaveBeenCalledTimes(3);
});

describe("作者の前後関係の端が null の場合", () => {
  it("取り消しでは null をそのまま Native に渡す", async () => {
    const cancel = vi.fn(async () => "{}");
    const backend = {
      narrativeAuthorOrderCancel: cancel,
    } as unknown as NapiBackendLike;
    for (const seen of [
      { before: null, after: 1 },
      { before: 1, after: null },
    ]) {
      const payload = {
        ...mutationIdentity("cancel"),
        orderId: "id",
        rowVersion: 0,
        seen,
      };
      await NAPI_COMMANDS.narrative_author_order_cancel.run(
        backend,
        { payload },
        {} as never,
      );
      expect(cancel).toHaveBeenLastCalledWith(payload);
    }
  });

  it("登録では null を Native に渡さず拒む", async () => {
    const create = vi.fn(async () => "{}");
    const backend = {
      narrativeAuthorOrderCreate: create,
    } as unknown as NapiBackendLike;
    const payload = {
      ...mutationIdentity("create"),
      before: { kind: "scene", sceneId: "s" },
      after: { kind: "event", eventId: "e" },
      seen: { before: null, after: 1 },
    };
    await expect(
      NAPI_COMMANDS.narrative_author_order_create.run(
        backend,
        { payload },
        {} as never,
      ),
    ).rejects.toThrow("invalid scene seen");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("narrative_structure_health_decide の契約（A4・A6）", () => {
  const valid = {
    origin: "human",
    authorityRoute: "human-direct",
    projectId: "project-a",
    findingId: "a".repeat(64),
    expectedVersion: 3,
    expectedLineage: "lineage-a",
    decision: "confirm",
  };

  it("Native へは判断の 6 項目だけを渡す", async () => {
    const decide = vi.fn(async () => JSON.stringify({ outcome: "stale" }));
    const backend = {
      narrativeStructureHealthDecide: decide,
    } as unknown as NapiBackendLike;
    await expect(
      NAPI_COMMANDS.narrative_structure_health_decide.run(
        backend,
        { payload: valid },
        {} as never,
      ),
    ).resolves.toEqual({ outcome: "stale" });
    expect(decide).toHaveBeenCalledWith({
      projectId: "project-a",
      findingId: "a".repeat(64),
      expectedVersion: 3,
      expectedLineage: "lineage-a",
      decision: "confirm",
    });
  });

  it("snooze は未来の期限（正の安全な整数）を渡す", async () => {
    const decide = vi.fn(async () =>
      JSON.stringify({ outcome: "applied", version: 4 }),
    );
    const backend = {
      narrativeStructureHealthDecide: decide,
    } as unknown as NapiBackendLike;
    await expect(
      NAPI_COMMANDS.narrative_structure_health_decide.run(
        backend,
        { payload: { ...valid, decision: "snooze", untilMs: 1_000 } },
        {} as never,
      ),
    ).resolves.toEqual({ outcome: "applied", version: 4 });
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "snooze", untilMs: 1_000 }),
    );
  });

  it("人の経路以外と、形の違う payload は拒み、Native を呼ばない", async () => {
    const decide = vi.fn(async () => "{}");
    const backend = {
      narrativeStructureHealthDecide: decide,
    } as unknown as NapiBackendLike;
    const refused: Array<[string, Record<string, unknown>, string]> = [
      [
        "ai origin",
        { ...valid, origin: "ai-apply" },
        "only human-direct writes are allowed",
      ],
      [
        "route not human-direct",
        { ...valid, authorityRoute: "" },
        "only human-direct writes are allowed",
      ],
      ["unknown field", { ...valid, extra: 1 }, "unknown field"],
      [
        "uppercase finding id",
        { ...valid, findingId: "A".repeat(64) },
        "expected 64 lowercase hex digits",
      ],
      [
        "short finding id",
        { ...valid, findingId: "a".repeat(63) },
        "expected 64 lowercase hex digits",
      ],
      [
        "unknown decision",
        { ...valid, decision: "delete" },
        "expected snooze|confirm|dismiss|reopen",
      ],
      [
        "negative version",
        { ...valid, expectedVersion: -1 },
        "expected a non-negative safe integer",
      ],
      [
        "fractional version",
        { ...valid, expectedVersion: 1.5 },
        "expected a non-negative safe integer",
      ],
      [
        "empty project",
        { ...valid, projectId: "" },
        "expected a non-empty string",
      ],
      [
        "oversized lineage",
        { ...valid, expectedLineage: "l".repeat(257) },
        "invalid args `expectedLineage` for command `narrative_structure_health_decide`: too long",
      ],
      [
        "project id over 256 bytes",
        { ...valid, projectId: "a".repeat(257) },
        "invalid args `projectId` for command `narrative_structure_health_decide`: too long",
      ],
      [
        "project id over 256 bytes in UTF-8",
        { ...valid, projectId: "あ".repeat(86) },
        "invalid args `projectId` for command `narrative_structure_health_decide`: too long",
      ],
      [
        "lineage over 256 bytes",
        { ...valid, expectedLineage: "a".repeat(257) },
        "invalid args `expectedLineage` for command `narrative_structure_health_decide`: too long",
      ],
      [
        "lineage over 256 bytes in UTF-8",
        { ...valid, expectedLineage: "あ".repeat(86) },
        "invalid args `expectedLineage` for command `narrative_structure_health_decide`: too long",
      ],
      [
        "confirm with a deadline",
        { ...valid, untilMs: 1_000 },
        "only snooze takes a deadline",
      ],
      [
        "snooze without a deadline",
        { ...valid, decision: "snooze" },
        "expected a number",
      ],
      [
        "snooze with zero",
        { ...valid, decision: "snooze", untilMs: 0 },
        "expected a positive safe integer",
      ],
      [
        "snooze with a fraction",
        { ...valid, decision: "snooze", untilMs: 1.5 },
        "expected a safe integer",
      ],
      [
        "snooze past the safe range",
        { ...valid, decision: "snooze", untilMs: Number.MAX_SAFE_INTEGER + 1 },
        "expected a safe integer",
      ],
    ];
    for (const [name, payload, message] of refused) {
      await expect(
        NAPI_COMMANDS.narrative_structure_health_decide.run(
          backend,
          { payload },
          {} as never,
        ),
        name,
      ).rejects.toThrow(message);
    }
    expect(decide).not.toHaveBeenCalled();
  });

  it("256 バイトの projectId と expectedLineage を受け入れて Native に渡す", async () => {
    const accepted = [
      { ...valid, projectId: "a".repeat(256) },
      { ...valid, projectId: `${"あ".repeat(85)}a` },
      { ...valid, expectedLineage: `${"あ".repeat(85)}a` },
    ];
    for (const payload of accepted) {
      const decide = vi.fn(async () => JSON.stringify({ outcome: "stale" }));
      const backend = {
        narrativeStructureHealthDecide: decide,
      } as unknown as NapiBackendLike;
      await expect(
        NAPI_COMMANDS.narrative_structure_health_decide.run(
          backend,
          { payload },
          {} as never,
        ),
      ).resolves.toEqual({ outcome: "stale" });
      expect(decide).toHaveBeenCalledTimes(1);
      expect(decide).toHaveBeenCalledWith({
        projectId: payload.projectId,
        findingId: valid.findingId,
        expectedVersion: valid.expectedVersion,
        expectedLineage: payload.expectedLineage,
        decision: valid.decision,
      });
    }
  });
});

describe("構造健全性の読み取り契約", () => {
  it("一覧は許可したキーとlimit、カーソルの形を検査する", async () => {
    const list = vi.fn(async () => JSON.stringify({ findings: [] }));
    const backend = {
      narrativeStructureHealthList: list,
    } as unknown as NapiBackendLike;
    const invalid: Array<[string, unknown, string]> = [
      [
        "unknown field",
        { projectId: "project-a", limit: 50, extra: true },
        "unknown field",
      ],
      [
        "zero limit",
        { projectId: "project-a", limit: 0 },
        "expected an integer from 1 to 200",
      ],
      [
        "large limit",
        { projectId: "project-a", limit: 201 },
        "expected an integer from 1 to 200",
      ],
      [
        "fractional limit",
        { projectId: "project-a", limit: 1.5 },
        "expected a safe integer",
      ],
      [
        "string limit",
        { projectId: "project-a", limit: "50" },
        "expected a number",
      ],
      [
        "uppercase cursor",
        { projectId: "project-a", limit: 50, after: "A".repeat(64) },
        "expected 64 lowercase hex digits",
      ],
      [
        "short cursor",
        { projectId: "project-a", limit: 50, after: "a".repeat(63) },
        "expected 64 lowercase hex digits",
      ],
      ["payload is null", null, "expected an object"],
      ["payload is an array", [], "expected an object"],
      [
        "empty project id",
        { projectId: "", limit: 50 },
        "expected a non-empty string",
      ],
      ["number project id", { projectId: 1, limit: 50 }, "expected a string"],
      [
        "negative limit",
        { projectId: "project-a", limit: -1 },
        "expected an integer from 1 to 200",
      ],
      [
        "NaN limit",
        { projectId: "project-a", limit: Number.NaN },
        "expected a number",
      ],
      [
        "number cursor",
        { projectId: "project-a", limit: 50, after: 1 },
        "expected a string",
      ],
      [
        "array cursor",
        { projectId: "project-a", limit: 50, after: [] },
        "expected a string",
      ],
      [
        "cursor with a leading space",
        { projectId: "project-a", limit: 50, after: ` ${"a".repeat(64)}` },
        "expected 64 lowercase hex digits",
      ],
      [
        "cursor with a trailing space",
        { projectId: "project-a", limit: 50, after: `${"a".repeat(64)} ` },
        "expected 64 lowercase hex digits",
      ],
      [
        "cursor with a trailing newline",
        { projectId: "project-a", limit: 50, after: `${"a".repeat(64)}\n` },
        "expected 64 lowercase hex digits",
      ],
    ];
    for (const [name, payload, message] of invalid) {
      await expect(
        NAPI_COMMANDS.narrative_structure_health_list.run(
          backend,
          { payload },
          {} as never,
        ),
        name,
      ).rejects.toThrow(message);
    }
    await expect(
      NAPI_COMMANDS.narrative_structure_health_list.run(
        backend,
        {},
        {} as never,
      ),
    ).rejects.toThrow("missing required key payload");
    expect(list).not.toHaveBeenCalled();
  });

  it("一覧は有効な引数を一度だけNativeへ渡す", async () => {
    const accepted = [
      {
        payload: { projectId: "project-a", limit: 1 },
        native: { projectId: "project-a", limit: 1 },
      },
      {
        payload: { projectId: "project-a", limit: 200, after: null },
        native: { projectId: "project-a", limit: 200, after: null },
      },
      {
        payload: {
          projectId: "project-a",
          limit: 50,
          after: "b".repeat(64),
        },
        native: {
          projectId: "project-a",
          limit: 50,
          after: "b".repeat(64),
        },
      },
    ];
    for (const { payload, native } of accepted) {
      const list = vi.fn(async () => JSON.stringify({ findings: [] }));
      const backend = {
        narrativeStructureHealthList: list,
      } as unknown as NapiBackendLike;
      await expect(
        NAPI_COMMANDS.narrative_structure_health_list.run(
          backend,
          { payload },
          {} as never,
        ),
      ).resolves.toEqual({ findings: [] });
      expect(list).toHaveBeenCalledTimes(1);
      expect(list).toHaveBeenCalledWith(native);
    }
  });

  it("詳細は許可したキーとfindingIdの形を検査する", async () => {
    const detail = vi.fn(async () => "null");
    const backend = {
      narrativeStructureHealthDetail: detail,
    } as unknown as NapiBackendLike;
    const valid = { projectId: "project-a", findingId: "a".repeat(64) };
    const invalid: Array<[string, unknown, string]> = [
      ["unknown field", { ...valid, extra: true }, "unknown field"],
      [
        "uppercase finding id",
        { ...valid, findingId: "A".repeat(64) },
        "expected 64 lowercase hex digits",
      ],
      [
        "short finding id",
        { ...valid, findingId: "a".repeat(63) },
        "expected 64 lowercase hex digits",
      ],
      ["payload is null", null, "expected an object"],
      ["payload is an array", [], "expected an object"],
      [
        "empty project id",
        { ...valid, projectId: "" },
        "expected a non-empty string",
      ],
      ["number project id", { ...valid, projectId: 1 }, "expected a string"],
      ["missing finding id", { projectId: "project-a" }, "expected a string"],
      ["number finding id", { ...valid, findingId: 1 }, "expected a string"],
    ];
    for (const [name, payload, message] of invalid) {
      await expect(
        NAPI_COMMANDS.narrative_structure_health_detail.run(
          backend,
          { payload },
          {} as never,
        ),
        name,
      ).rejects.toThrow(message);
    }
    await expect(
      NAPI_COMMANDS.narrative_structure_health_detail.run(
        backend,
        {},
        {} as never,
      ),
    ).rejects.toThrow("missing required key payload");
    expect(detail).not.toHaveBeenCalled();
  });

  it("詳細はnullを返し、有効な引数でNativeを一度呼ぶ", async () => {
    const detail = vi.fn(async () => "null");
    const backend = {
      narrativeStructureHealthDetail: detail,
    } as unknown as NapiBackendLike;
    const payload = {
      projectId: "project-a",
      findingId: "a".repeat(64),
    };
    await expect(
      NAPI_COMMANDS.narrative_structure_health_detail.run(
        backend,
        { payload },
        {} as never,
      ),
    ).resolves.toBeNull();
    expect(detail).toHaveBeenCalledTimes(1);
    expect(detail).toHaveBeenCalledWith(payload);
  });
});

describe("作者の開示の場面（authorRevealSceneId）の IPC 拒否", () => {
  const base = {
    requestId: "req-1",
    projectId: "p1",
    sessionId: "s1",
    eventId: "ev-1",
    baseVersion: 1,
  };

  it.each([null, "", "scene-1"])(
    "AI の作成・更新の payload は欄の値（%j）によらず拒む",
    async (value) => {
      const backend = {
        agentEventCreate: vi.fn().mockResolvedValue({}),
        agentEventUpdate: vi.fn().mockResolvedValue({}),
      };
      await expect(
        NAPI_COMMANDS.agent_event_create.run(
          backend as never,
          { payload: { ...base, authorRevealSceneId: value } },
          {} as never,
        ),
      ).rejects.toThrow(/authorRevealSceneId/);
      await expect(
        NAPI_COMMANDS.agent_event_update.run(
          backend as never,
          { payload: { ...base, authorRevealSceneId: value } },
          {} as never,
        ),
      ).rejects.toThrow(/authorRevealSceneId/);
      expect(backend.agentEventCreate).not.toHaveBeenCalled();
      expect(backend.agentEventUpdate).not.toHaveBeenCalled();
    },
  );
});

describe("開けない D4 提案の破棄 IPC 契約", () => {
  it("projectId と proposalId のみを Native に渡し、結果印だけを返す", async () => {
    const discard = vi.fn(async () =>
      JSON.stringify({
        proposalId: "proposal-1",
        code: "NEX_D4_UNREADABLE_ENVELOPE_MISSING",
      }),
    );
    const backend = {
      narrativeExtractionDiscardUnreadableD4Proposal: discard,
    } as unknown as NapiBackendLike;
    await expect(
      NAPI_COMMANDS.narrative_extraction_discard_unreadable_d4_proposal.run(
        backend,
        { projectId: "project-1", proposalId: "proposal-1" },
        {} as never,
      ),
    ).resolves.toEqual({
      proposalId: "proposal-1",
      code: "NEX_D4_UNREADABLE_ENVELOPE_MISSING",
    });
    expect(discard).toHaveBeenCalledWith({
      projectId: "project-1",
      proposalId: "proposal-1",
    });
  });

  it.each([
    { projectId: "project-1", proposalId: "" },
    { projectId: 1, proposalId: "proposal-1" },
    { projectId: "project-1", proposalId: "proposal-1", extra: true },
  ])("拒否する不正引数: %j", async (args) => {
    const discard = vi.fn(async () => "{}");
    await expect(
      NAPI_COMMANDS.narrative_extraction_discard_unreadable_d4_proposal.run(
        { narrativeExtractionDiscardUnreadableD4Proposal: discard } as never,
        args,
        {} as never,
      ),
    ).rejects.toThrow();
    expect(discard).not.toHaveBeenCalled();
  });
});
