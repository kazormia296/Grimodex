import i18next from "i18next";
import { invoke } from "@/lib/tauri";
import type { ChronicleTemporalInputsV1 } from "@/lib/chronicleTemporalInputs";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { AiPolicyWriteBlockedError } from "@/features/ai-policy/writeBlockedError";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { writeHistorySink } from "./writeHistorySink";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import { createOwnerStickyMemory } from "@/features/editor/stickies/ownerStickyMemory";
import { scheduleEventIndex } from "@/features/semantic-search/scheduler";
import { markCodexContentAsAi } from "./codex";
import { applyUndoJournal } from "./undoJournal";
import type { EventKind, EventPrecision, EventGranularity } from "@/db/schema";
import { defaultEventCreatePrecision } from "@/../electron/shared/chronicleEventDate";
import { getEventVersion } from "@/features/chronicle/version";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  runAuthoritativeMutation,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";

/**
 * 作中年表 (Chronicle) の tracked-write（undo_journal + change_events）。
 * codex/foreshadow と同じく Rust 側で原子的に記録し、globalHistoryStore に
 * undo/redo を登録する。AI agent / MCP の年表書き込みは必ずこの層を通す
 * （素の Drizzle CRUD は UI/抽出ウィザード用に残るが、tracked ではない）。
 */

export interface AgentWriteResult {
  entityId: string;
  version: number;
  changeEventUid: string;
  undoJournalId: string;
}

/** tracked-write の経路差分。AI/MCP は既定（in-app-agent・policy gate あり）、
 * UI 手動編集は surface="manual" かつ knowledgeWrite policy 非対象。 */
export interface TrackedWriteOpts {
  turnGuard?: { shouldAbort(): boolean; assertCurrent(): void };
  /** undo_journal に記録する書き込み元の表面。省略時は in-app-agent（AI）。 */
  surface?: string;
  /** AI 書き込みポリシー(knowledgeWrite)の対象外にする（UI 手動編集など）。 */
  skipPolicyGate?: boolean;
  /** 明示 project スコープ（legacy api.ts 経路など current project と異なる場合）。 */
  projectId?: string;
  /** Loaded Event aggregate version; omitted callers resolve it before IPC. */
  baseVersion?: number;
  /** Suppress only when the originating Editor session owns this exact save. */
  suppressDocumentNotification?: boolean;
  /** Stable logical request identity; reuse when retrying the same mutation. */
  requestId?: string;
  /** Registered local draft draining across an active lifecycle lease. */
  preexistingDraft?: boolean;
  /** Main-issued capability for the exact interactive agent tool call. */
  agentAuthorityCapability?: string;
  /** Persisted assistant message and model tool-call identities. */
  chatMessageId?: string;
  toolCallId?: string;
  /** Main-issued audit execution identity for this tool call. */
  executionId?: string;
  /** Main-issued provenance identity for this tool call. */
  mainOwnedProvenanceId?: string;
  /** Explicit writer family. Manual renderer APIs must not reuse agent commands. */
  commandFamily?: "agent" | "renderer";
}

function isAiAuthorshipSurface(surface: string | undefined): boolean {
  return surface !== "manual" && surface !== "import";
}

function eventWriteAuthorityOrigin(
  surface: string | undefined,
): "human" | "import" | "ai-apply" {
  if (surface === "manual") return "human";
  if (surface === "import") return "import";
  return "ai-apply";
}

function bump(): void {
  useChronicleStore.getState().bumpRevision();
}

function captureEventWriteAuthority(
  opts?: TrackedWriteOpts,
): MutationAuthority {
  const scopedProjectId = opts?.projectId ?? getCurrentProjectId();
  return opts?.projectId
    ? captureMutationAuthority(scopedProjectId, () => scopedProjectId)
    : captureMutationAuthority(getCurrentProjectId(), getCurrentProjectId);
}

type EventDocumentOp =
  | "event.create"
  | "event.update"
  | "event.delete"
  | "event.participants";

type EventWriterCommand =
  | "agent_event_create"
  | "agent_event_update"
  | "agent_event_delete"
  | "agent_event_set_participants"
  | "agent_scene_event_link"
  | "agent_scene_event_link_batch"
  | "agent_scene_event_unlink"
  | "agent_event_relation_add"
  | "agent_event_relation_remove";

const RENDERER_EVENT_COMMANDS: Record<EventWriterCommand, string> = {
  agent_event_create: "event_create",
  agent_event_update: "event_update",
  agent_event_delete: "event_delete",
  agent_event_set_participants: "event_participants_set",
  agent_scene_event_link: "scene_event_link",
  agent_scene_event_link_batch: "scene_event_link_batch",
  agent_scene_event_unlink: "scene_event_unlink",
  agent_event_relation_add: "event_relation_add",
  agent_event_relation_remove: "event_relation_remove",
};

function canonicalEventCommand(command: string): EventWriterCommand | null {
  if (command in RENDERER_EVENT_COMMANDS) return command as EventWriterCommand;
  const agentCommand = (
    Object.entries(RENDERER_EVENT_COMMANDS) as Array<
      [EventWriterCommand, string]
    >
  ).find(([, rendererCommand]) => rendererCommand === command)?.[0];
  return agentCommand ?? null;
}

function commandForWriterFamily(
  command: EventWriterCommand,
  opts?: TrackedWriteOpts,
): string {
  return opts?.commandFamily === "renderer"
    ? RENDERER_EVENT_COMMANDS[command]
    : command;
}

function eventDocumentOp(
  command: string,
  replayDirection?: "undo" | "redo",
): EventDocumentOp | null {
  const canonicalCommand = canonicalEventCommand(command);
  if (canonicalCommand === "agent_event_create") {
    return replayDirection === "undo" ? "event.delete" : "event.create";
  }
  if (canonicalCommand === "agent_event_delete") {
    return replayDirection === "undo" ? "event.create" : "event.delete";
  }
  if (canonicalCommand === "agent_event_update") return "event.update";
  if (canonicalCommand === "agent_event_set_participants") {
    return "event.participants";
  }
  return null;
}

function notifyEventDocumentWrite(
  entityId: string,
  opType: EventDocumentOp,
): void {
  notifySameRendererDocumentWrite(
    { kind: "chronicle-event", id: entityId },
    { domain: "event", opType, entityId },
  );
}

const TURN_STOPPED = Symbol("turn-stopped");

function dispatchGuard(turn: TrackedWriteOpts["turnGuard"]) {
  if (!turn) return;
  let stopped: { error: unknown } | undefined;
  return {
    allow() {
      try {
        if (!turn.shouldAbort()) return true;
        turn.assertCurrent();
      } catch (error) {
        stopped = { error };
      }
      return false;
    },
    cancelledValue: TURN_STOPPED,
    failure: () =>
      stopped
        ? stopped.error
        : new Error("agent tool mutation authority changed"),
  } as const;
}

/** Rust write を実行し、globalHistoryStore に undo/redo を積む共通処理。 */
async function trackedEventWrite(
  command: string,
  payload: Record<string, unknown>,
  historyLabelKey: string,
  opts?: TrackedWriteOpts,
  capturedAuthority?: MutationAuthority,
): Promise<AgentWriteResult> {
  const commandKind = canonicalEventCommand(command);
  const invokeCommand = commandKind
    ? commandForWriterFamily(commandKind, opts)
    : command;
  // 手動 UI 編集はユーザーの直接操作なので AI 書き込みポリシーで弾かない。
  if (!opts?.skipPolicyGate && blockIfPolicyOff("knowledgeWrite")) {
    throw new AiPolicyWriteBlockedError("knowledgeWrite");
  }
  const authority = capturedAuthority ?? captureEventWriteAuthority(opts);
  const { projectId } = authority;
  const ownerStickies =
    commandKind === "agent_event_create" || commandKind === "agent_event_delete"
      ? createOwnerStickyMemory(projectId)
      : undefined;
  // 種類変更は人専用で、通常のリンクのような AI 用と手動用の命令の対を持たない。
  const isSetSceneKind = command === "agent_scene_event_set_kind";
  const requiresRequestId = commandKind !== null || isSetSceneKind;
  const suppliedRequestId =
    opts?.requestId ??
    (typeof payload.requestId === "string" &&
    payload.requestId.trim().length > 0
      ? payload.requestId
      : undefined);
  const requestId = requiresRequestId
    ? (suppliedRequestId ??
      (commandKind === "agent_event_create" ? undefined : crypto.randomUUID()))
    : undefined;
  if (requiresRequestId && !requestId) {
    throw new Error(`${command}: requestId is required`);
  }
  const authorityOrigin = eventWriteAuthorityOrigin(opts?.surface);
  const aiTool =
    opts?.commandFamily !== "renderer" && authorityOrigin === "ai-apply";
  const authorityContext = requestId
    ? authorityOrigin === "ai-apply"
      ? createCanonicalWriteContext("ai-apply", undefined, requestId, {
          authorityRoute: "interactive-agent-command",
          provenance: {
            requestId,
            traceId:
              (payload.traceId as string | undefined) ??
              opts?.chatMessageId ??
              requestId,
            ...(opts?.chatMessageId
              ? { chatMessageId: opts.chatMessageId }
              : {}),
            ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}),
          },
          ...(opts?.agentAuthorityCapability
            ? { agentAuthorityCapability: opts.agentAuthorityCapability }
            : {}),
          ...(opts?.chatMessageId ? { chatMessageId: opts.chatMessageId } : {}),
          ...(opts?.toolCallId ? { toolCallId: opts.toolCallId } : {}),
          ...(opts?.executionId ? { executionId: opts.executionId } : {}),
          ...(opts?.mainOwnedProvenanceId
            ? { mainOwnedProvenanceId: opts.mainOwnedProvenanceId }
            : {}),
        })
      : createCanonicalWriteContext(
          authorityOrigin,
          undefined,
          requestId,
          isSetSceneKind ? { caller: "manual-wrapper" } : undefined,
        )
    : null;
  if (commandKind === "agent_event_delete" && writeHistorySink()) {
    const eventId = payload.eventId as string;
    await ownerStickies?.capture(eventId, [
      { kind: "chronicle-event", id: eventId },
    ]);
  }
  const guard = dispatchGuard(opts?.turnGuard);
  const outcome = await runAuthoritativeMutation(
    authority,
    async () => {
      const args = {
        payload: {
          projectId,
          sessionId: getRecorderSessionId(),
          ...(opts?.surface ? { surface: opts.surface } : {}),
          ...payload,
          ...(requestId ? { requestId } : {}),
          ...(authorityContext ?? {}),
        },
      };
      const result = await invoke<AgentWriteResult | typeof TURN_STOPPED>(
        invokeCommand,
        args,
        ...(guard ? [guard] : []),
      );
      if (result === TURN_STOPPED) return { result, project: false } as const;
      // An idempotent create replay deliberately returns its original journal
      // even after the row was deleted. Verify the canonical entity before any
      // renderer notification, revision bump, index scheduling, or history push.
      if (
        commandKind === "agent_event_create" &&
        isCurrentMutationAuthority(authority)
      ) {
        const version = await getEventVersion(projectId, result.entityId).catch(
          (error: unknown) => {
            if (!aiTool && authorityOrigin !== "human") throw error;
          },
        );
        if (version === null) {
          if (aiTool) return { result, project: false };
          throw new Error(
            `Created event '${result.entityId}' not found after replay`,
          );
        }
      }
      return { result, project: true };
    },
    { preexistingDraft: opts?.preexistingDraft },
  );
  const value = outcome.value;
  if (value?.result === TURN_STOPPED) throw guard!.failure();
  if (
    !value ||
    outcome.status === "stale" ||
    !isCurrentMutationAuthority(authority)
  ) {
    if (aiTool && value) return value.result;
    throw new Error("event write authority changed");
  }
  const { result, project } = value;
  if (!project) return result;
  projectChronicleWrite(
    command,
    result,
    historyLabelKey,
    opts?.suppressDocumentNotification,
    ownerStickies,
  );
  return result;
}

/** Reflect a committed writer receipt. This never dispatches the forward write. */
export function projectChronicleWrite(
  command: string,
  result: Pick<AgentWriteResult, "entityId" | "undoJournalId">,
  historyLabelKey: string,
  suppressDocumentNotification = false,
  capturedOwnerStickies?: ReturnType<typeof createOwnerStickyMemory>,
): void {
  const commandKind = canonicalEventCommand(command);
  const documentOp = eventDocumentOp(command);
  const ownerStickies =
    capturedOwnerStickies ??
    (commandKind === "agent_event_create"
      ? createOwnerStickyMemory(getCurrentProjectId())
      : undefined);
  const stickyKeys = [
    { kind: "chronicle-event", id: result.entityId },
  ] as const;
  if (!suppressDocumentNotification && documentOp) {
    notifyEventDocumentWrite(result.entityId, documentOp);
  }
  bump();
  // 作中年表 RAG (Phase 3): 出来事の本文/参加者を変える書き込みのみ意味検索
  // index に投入する。delete / scene 橋 / relation は埋め込み対象フィールドを
  // 変えないので index しない (relation/scene は別エンティティ)。
  if (
    commandKind === "agent_event_create" ||
    commandKind === "agent_event_update" ||
    commandKind === "agent_event_set_participants"
  ) {
    scheduleEventIndex(result.entityId);
  }
  const history = writeHistorySink();
  if (history) {
    const journalId = result.undoJournalId;
    history.push({
      kind: "chronicle",
      label: i18next.t(historyLabelKey),
      operationId: journalId,
      entityId: result.entityId,
      documentKey: { kind: "chronicle-event", id: result.entityId },
      retainOnVersionConflict: true,
      async undo() {
        if (commandKind === "agent_event_create") {
          await ownerStickies?.capture(result.entityId, stickyKeys);
        }
        await applyUndoJournal(journalId, "undo");
        if (commandKind === "agent_event_delete") {
          await ownerStickies?.restore(result.entityId);
        }
        const replayOp = eventDocumentOp(command, "undo");
        if (replayOp === "event.create") scheduleEventIndex(result.entityId);
        if (replayOp) notifyEventDocumentWrite(result.entityId, replayOp);
        bump();
      },
      async redo() {
        if (commandKind === "agent_event_delete") {
          await ownerStickies?.capture(result.entityId, stickyKeys);
        }
        await applyUndoJournal(journalId, "redo");
        if (commandKind === "agent_event_create") {
          await ownerStickies?.restore(result.entityId);
        }
        const replayOp = eventDocumentOp(command, "redo");
        if (replayOp === "event.create") scheduleEventIndex(result.entityId);
        if (replayOp) notifyEventDocumentWrite(result.entityId, replayOp);
        bump();
      },
    });
  }
}

export interface AgentEventCreateInput {
  /** Stable identity of the logical request; distinct from the created entity. */
  requestId: string;
  /** Reuse this domain ID when retrying the same logical create. */
  eventId?: string;
  title?: string;
  note?: string | null;
  /** 出来事の詳細（リッチテキスト = ProseMirror JSON 文字列）。 */
  detail?: string | null;
  ordinal?: string;
  primaryCodexId?: string | null;
  /** 未割当の整理用サブレーン id。 */
  laneGroup?: string | null;
  locationCodexId?: string | null;
  startTime?: number | null;
  endTime?: number | null;
  startMinute?: number | null;
  endMinute?: number | null;
  startGranularity?: EventGranularity;
  endGranularity?: EventGranularity;
  precision?: EventPrecision;
  kind?: EventKind;
  /** 読む順の開示アンカー（明示上書き・""=自動導出へ戻す・null/undefined=未指定）。 */
  revealSceneId?: string | null;
  participantCodexIds?: string[];
  sceneIds?: string[];
}

export async function agentCreateEvent(
  input: AgentEventCreateInput,
  opts?: TrackedWriteOpts,
  onCreatedVersion?: (version: number) => void,
): Promise<{ id: string; title: string }> {
  // AI/agent 経路では detail（リッチテキスト = PM JSON）に AI 帰属マークを
  // 焼き込む。codex/snippet 経路と同じ markCodexContentAsAi を再利用し、
  // AI が書いた年表の詳細本文が CodexContentEditor 上で AI 色に着色される
  // ようにする。手動 UI 編集（surface="manual"）の detail は既にエディタが
  // 人間帰属マークを持つため対象外（markCodexContentAsAi は既存 authorship
  // マークを冪等にスキップするが、二重処理を避けるため明示ガードする）。
  const detail =
    input.detail && isAiAuthorshipSurface(opts?.surface)
      ? markCodexContentAsAi(input.detail)
      : (input.detail ?? null);
  const eventId = input.eventId ?? crypto.randomUUID();
  const result = await trackedEventWrite(
    "agent_event_create",
    {
      requestId: input.requestId,
      eventId,
      title: input.title ?? "",
      note: input.note ?? null,
      detail,
      ordinal: input.ordinal ?? undefined,
      primaryCodexId: input.primaryCodexId ?? null,
      laneGroup: input.laneGroup ?? null,
      locationCodexId: input.locationCodexId ?? null,
      startTime: input.startTime ?? null,
      endTime: input.endTime ?? null,
      startMinute: input.startMinute ?? null,
      endMinute: input.endMinute ?? null,
      // Omission is meaningful: the native boundary infers none/day/time from
      // the supplied day/minute tuple before enforcing the strict matrix.
      // Sending "none" here would erase an otherwise valid dated create.
      ...(input.startGranularity !== undefined
        ? { startGranularity: input.startGranularity }
        : {}),
      ...(input.endGranularity !== undefined
        ? { endGranularity: input.endGranularity }
        : {}),
      precision: input.precision ?? defaultEventCreatePrecision(input),
      kind: input.kind ?? "generic",
      secret: false,
      revealSceneId: input.revealSceneId ?? null,
      participantCodexIds: input.participantCodexIds ?? [],
      sceneIds: input.sceneIds ?? [],
    },
    "chronicle.agentHistoryCreate",
    opts,
  );
  onCreatedVersion?.(result.version);
  return { id: result.entityId, title: input.title ?? "" };
}

interface EventUpdateBaseInput {
  eventId: string;
  /** Version observed when this editing session loaded the event. */
  baseVersion?: number;
  title?: string;
  laneGroup?: string | null;
  note?: string | null;
  /** 出来事の詳細（リッチテキスト = ProseMirror JSON 文字列）。set-if-present。 */
  detail?: string | null;
  ordinal?: string;
  primaryCodexId?: string | null;
  locationCodexId?: string | null;
  startTime?: number | null;
  endTime?: number | null;
  startMinute?: number | null;
  endMinute?: number | null;
  startGranularity?: EventGranularity;
  endGranularity?: EventGranularity;
  precision?: EventPrecision;
  kind?: EventKind;
  /** 読む順の開示アンカー（""=自動導出へ戻す・undefined=未指定で不変）。 */
  revealSceneId?: string | null;
}

/**
 * AI の経路の入力。作者の開示の場面は型の上で `undefined` のみ（値を持つ変数も渡せない）。
 */
export type AgentEventUpdateInput = EventUpdateBaseInput & {
  authorRevealSceneId?: undefined;
};

/**
 * 人の画面の経路だけが送る入力。作者の開示の場面（""=解除・undefined=未指定で不変）を持つ。
 */
export type HumanEventUpdateInput = EventUpdateBaseInput & {
  authorRevealSceneId?: string | null;
};

/** AI の経路：作者の欄は型の上で渡せない。 */
export function agentUpdateEvent(
  input: AgentEventUpdateInput,
  opts?: TrackedWriteOpts,
): Promise<AgentWriteResult> {
  return writeEventUpdate(input, opts);
}

/** 人の画面の経路（作者の欄を含む）。 */
export function humanUpdateEvent(
  input: HumanEventUpdateInput,
  opts?: TrackedWriteOpts,
): Promise<AgentWriteResult> {
  return writeEventUpdate(input, opts);
}

async function writeEventUpdate(
  input: HumanEventUpdateInput,
  opts?: TrackedWriteOpts,
): Promise<AgentWriteResult> {
  const { eventId, baseVersion: suppliedBaseVersion, ...patch } = input;
  const authority = captureEventWriteAuthority(opts);
  const { projectId } = authority;
  const baseVersion =
    suppliedBaseVersion ??
    opts?.baseVersion ??
    (await getEventVersion(projectId, eventId));
  if (baseVersion === null) {
    throw new Error(`Event '${eventId}' not found in project '${projectId}'`);
  }
  // create と同じ理由で AI 経路の detail 更新に AI 帰属マークを焼き込む
  // （set-if-present なので detail 未指定の更新は触らない）。
  if (patch.detail && isAiAuthorshipSurface(opts?.surface)) {
    patch.detail = markCodexContentAsAi(patch.detail);
  }
  return trackedEventWrite(
    "agent_event_update",
    { eventId, baseVersion, ...patch },
    "chronicle.agentHistoryUpdate",
    opts,
    authority,
  );
}

export async function agentDeleteEvent(
  eventId: string,
  opts?: TrackedWriteOpts,
): Promise<AgentWriteResult> {
  const authority = captureEventWriteAuthority(opts);
  const { projectId } = authority;
  const baseVersion =
    opts?.baseVersion ?? (await getEventVersion(projectId, eventId));
  if (baseVersion === null) {
    throw new Error(`Event '${eventId}' not found in project '${projectId}'`);
  }
  return trackedEventWrite(
    "agent_event_delete",
    { eventId, baseVersion },
    "chronicle.agentHistoryDelete",
    opts,
    authority,
  );
}

export async function agentSetEventParticipants(
  eventId: string,
  codexEntryIds: string[],
  opts?: TrackedWriteOpts,
): Promise<AgentWriteResult> {
  const authority = captureEventWriteAuthority(opts);
  const { projectId } = authority;
  const baseVersion =
    opts?.baseVersion ?? (await getEventVersion(projectId, eventId));
  if (baseVersion === null) {
    throw new Error(`Event '${eventId}' not found in project '${projectId}'`);
  }
  return trackedEventWrite(
    "agent_event_set_participants",
    { eventId, codexEntryIds, baseVersion },
    "chronicle.agentHistoryUpdate",
    opts,
    authority,
  );
}

export async function agentLinkSceneEvent(
  sceneId: string,
  eventId: string,
  opts?: TrackedWriteOpts,
): Promise<void> {
  await trackedEventWrite(
    "agent_scene_event_link",
    { requestId: opts?.requestId ?? crypto.randomUUID(), sceneId, eventId },
    "chronicle.agentHistoryUpdate",
    opts,
  );
}

export async function agentLinkSceneEventsBatch(
  sceneIds: readonly string[],
  eventId: string,
  opts?: TrackedWriteOpts,
): Promise<AgentWriteResult> {
  if (sceneIds.length === 0) {
    throw new Error("scene event link batch requires at least one scene");
  }
  return trackedEventWrite(
    "agent_scene_event_link_batch",
    {
      requestId: opts?.requestId ?? crypto.randomUUID(),
      // Native/Browser domain writers own canonical sort+dedupe and the raw
      // 10,000-item admission limit. Preserve the caller payload here so the
      // two runtimes hash and validate the same request.
      sceneIds: [...sceneIds],
      eventId,
    },
    "chronicle.agentHistoryUpdate",
    opts,
  );
}

export async function agentUnlinkSceneEvent(
  sceneId: string,
  eventId: string,
  opts?: TrackedWriteOpts,
): Promise<void> {
  await trackedEventWrite(
    "agent_scene_event_unlink",
    { requestId: opts?.requestId ?? crypto.randomUUID(), sceneId, eventId },
    "chronicle.agentHistoryUpdate",
    opts,
  );
}

export async function agentAddEventRelation(
  causeEventId: string,
  effectEventId: string,
  opts?: TrackedWriteOpts,
): Promise<void> {
  await trackedEventWrite(
    "agent_event_relation_add",
    {
      requestId: opts?.requestId ?? crypto.randomUUID(),
      causeEventId,
      effectEventId,
    },
    "chronicle.agentHistoryUpdate",
    opts,
  );
}

export async function agentRemoveEventRelation(
  causeEventId: string,
  effectEventId: string,
  opts?: TrackedWriteOpts,
): Promise<void> {
  await trackedEventWrite(
    "agent_event_relation_remove",
    {
      requestId: opts?.requestId ?? crypto.randomUUID(),
      causeEventId,
      effectEventId,
    },
    "chronicle.agentHistoryUpdate",
    opts,
  );
}

// ───────── UI 手動編集用 tracked-write ─────────
// ChroniclePanel の手動 CRUD はこの ui* ラッパ経由で書き込む。AI 経路と同じ
// undo_journal / change_events を発火させつつ surface="manual" で provenance を
// 分け、knowledgeWrite policy（AI 書き込み制御）の対象外にする。
const UI_WRITE_OPTS: TrackedWriteOpts = {
  surface: "manual",
  skipPolicyGate: true,
  commandFamily: "renderer",
};

export function uiCreateEvent(
  input: Omit<AgentEventCreateInput, "requestId"> & { requestId?: string },
): Promise<{ id: string; title: string }> {
  const requestId = input.requestId ?? crypto.randomUUID();
  return agentCreateEvent(
    { ...input, requestId },
    {
      ...UI_WRITE_OPTS,
      requestId,
    },
  );
}

export function uiUpdateEvent(
  input: HumanEventUpdateInput,
  options?: {
    suppressDocumentNotification?: boolean;
    preexistingDraft?: boolean;
  },
): Promise<AgentWriteResult> {
  return writeEventUpdate(input, {
    ...UI_WRITE_OPTS,
    requestId: crypto.randomUUID(),
    suppressDocumentNotification: options?.suppressDocumentNotification,
    preexistingDraft: options?.preexistingDraft,
  });
}

export function uiDeleteEvent(
  eventId: string,
  options?: {
    baseVersion?: number;
    requestId?: string;
    suppressDocumentNotification?: boolean;
  },
): Promise<AgentWriteResult> {
  return agentDeleteEvent(eventId, {
    ...UI_WRITE_OPTS,
    baseVersion: options?.baseVersion,
    requestId: options?.requestId ?? crypto.randomUUID(),
    suppressDocumentNotification: options?.suppressDocumentNotification,
  });
}

/** 出来事の参加者（追加レーン=複数 Codex 所属）を置換する。tracked-write。 */
export function uiSetEventParticipants(
  eventId: string,
  codexEntryIds: string[],
  options?: {
    baseVersion?: number;
    requestId?: string;
    suppressDocumentNotification?: boolean;
  },
): Promise<AgentWriteResult> {
  return agentSetEventParticipants(eventId, codexEntryIds, {
    ...UI_WRITE_OPTS,
    baseVersion: options?.baseVersion,
    requestId: options?.requestId ?? crypto.randomUUID(),
    suppressDocumentNotification: options?.suppressDocumentNotification,
  });
}

export function uiAddEventRelation(
  causeEventId: string,
  effectEventId: string,
): Promise<void> {
  return agentAddEventRelation(causeEventId, effectEventId, {
    ...UI_WRITE_OPTS,
    requestId: crypto.randomUUID(),
  });
}

export function uiRemoveEventRelation(
  causeEventId: string,
  effectEventId: string,
): Promise<void> {
  return agentRemoveEventRelation(causeEventId, effectEventId, {
    ...UI_WRITE_OPTS,
    requestId: crypto.randomUUID(),
  });
}

/** シーン⇔出来事の手動リンク（undo 連動・surface="manual"）。 */
export function uiLinkSceneEvent(
  sceneId: string,
  eventId: string,
): Promise<void> {
  return agentLinkSceneEvent(sceneId, eventId, {
    ...UI_WRITE_OPTS,
    requestId: crypto.randomUUID(),
  });
}

export type SceneEventLink = NonNullable<
  ChronicleTemporalInputsV1["events"][number]["linkedSceneLinks"]
>[number];

export async function uiSetSceneEventKind(
  sceneId: string,
  eventId: string,
  kind: SceneEventLink["kind"],
): Promise<void> {
  await trackedEventWrite(
    "agent_scene_event_set_kind",
    { requestId: crypto.randomUUID(), sceneId, eventId, kind },
    "chronicle.agentHistoryUpdate",
    UI_WRITE_OPTS,
  );
}

export function uiUnlinkSceneEvent(
  sceneId: string,
  eventId: string,
): Promise<void> {
  return agentUnlinkSceneEvent(sceneId, eventId, {
    ...UI_WRITE_OPTS,
    requestId: crypto.randomUUID(),
  });
}
