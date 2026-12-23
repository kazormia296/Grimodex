/**
 * Agent foreshadow writes — chat-agent counterpart of the MCP foreshadow
 * tools, on the same tracked path (tracked_foreshadow_create/update:
 * entity + undo_journal + change_event in one tx, surface "in-app-agent").
 * Mirrors the codex/snippet agent-write shape: knowledgeWrite gate →
 * tracked invoke → store reload → globalHistory undo push.
 */
import i18next from "i18next";
import { invoke } from "@/lib/tauri";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { AiPolicyWriteBlockedError } from "@/features/ai-policy/writeBlockedError";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { getCurrentProjectId } from "@/features/project/projectStore";
import {
  reloadForeshadowsAfterCommit,
  useForeshadowStore,
} from "@/features/foreshadow/foreshadowStore";
import {
  createCanonicalWriteContext,
  type CanonicalWriteAuthorityOptions,
} from "@/features/native-writes/writeContext";
import { pushCommittedWriteHistory } from "./committedWriteHistory";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import { getForeshadow } from "@/features/foreshadow/api";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";

export type AgentForeshadowLoadBearing = "critical" | "supporting" | "optional";

export type AgentAuthorityWriteOptions = Pick<
  CanonicalWriteAuthorityOptions,
  | "agentAuthorityCapability"
  | "chatMessageId"
  | "toolCallId"
  | "executionId"
  | "mainOwnedProvenanceId"
>;

export interface AgentForeshadowCreateInput {
  /** Stable identity of the logical request; distinct from the created entity. */
  requestId: string;
  /** Reuse this domain ID when retrying the same logical create. */
  foreshadowId?: string;
  title: string;
  intent?: string;
  notes?: string;
  loadBearing?: AgentForeshadowLoadBearing;
  /** Defaults to false: new plants are visible to the AI. */
  secret?: boolean;
}

export interface AgentForeshadowUpdateInput {
  /** Stable identity of the logical update; retries must reuse this value. */
  requestId: string;
  foreshadowId: string;
  /** Version returned by the read that informed this update. */
  baseVersion: number;
  title?: string;
  intent?: string;
  notes?: string;
  loadBearing?: AgentForeshadowLoadBearing;
  payoffConfirmed?: boolean;
  abandoned?: boolean;
  secret?: boolean;
}

interface AgentWriteResult {
  entityId: string;
  version: number;
  changeEventUid: string;
  undoJournalId: string;
}

const LOAD_BEARING_VALUES: ReadonlySet<string> = new Set([
  "critical",
  "supporting",
  "optional",
]);

function assertLoadBearing(value: string | undefined): void {
  if (value !== undefined && !LOAD_BEARING_VALUES.has(value)) {
    throw new Error(
      `loadBearing must be one of critical|supporting|optional, got '${value}'`,
    );
  }
}

type ForeshadowWriteTool = "create_foreshadow" | "update_foreshadow";

type ForeshadowCreateResult =
  | ForeshadowRow
  | (Pick<ForeshadowRow, "id" | "title"> &
      Pick<AgentWriteResult, "version" | "changeEventUid">);

/** 読み直しが得られない時は、入力に含めた欄と書込みの応答だけで組む。 */
type ForeshadowUpdateResult =
  | ForeshadowRow
  | (Pick<ForeshadowRow, "id"> &
      Partial<Pick<ForeshadowRow, "title" | "payoffConfirmed" | "abandoned">> &
      Pick<AgentWriteResult, "version" | "changeEventUid">);

async function registerForeshadowHistory(
  tool: ForeshadowWriteTool,
  projectId: string,
  entityId: string,
  journalId: string,
  scope?: MutationAuthority,
): Promise<ForeshadowRow | undefined> {
  let item: ForeshadowRow | undefined;
  if (scope) {
    const replaying = useGlobalHistoryStore.getState().isReplaying;
    if (!isCurrentMutationAuthority(scope)) return;
    try {
      const row = await getForeshadow(entityId);
      if (row?.projectId !== projectId) return;
      item = row;
    } catch {
      // 読みの失敗時も確定した記録を使う。
    }
    if (!isCurrentMutationAuthority(scope)) return;
    if (replaying) return item;
  } else {
    item = useForeshadowStore
      .getState()
      .items.find((i) => i.id === entityId && i.projectId === projectId);
    if (!item) {
      throw new Error(`Foreshadow ${entityId} not found after reload`);
    }
  }
  pushCommittedWriteHistory(
    projectId,
    {
      kind: "foreshadow",
      label: i18next.t(
        tool === "create_foreshadow"
          ? "foreshadow.store.agentHistoryCreate"
          : "foreshadow.store.agentHistoryUpdate",
      ),
      operationId: journalId,
      entityId,
    },
    (isCurrent) => reloadForeshadowsAfterCommit(projectId, isCurrent, false),
  );
  return item;
}

export async function projectMastraForeshadowWrite(
  tool: ForeshadowWriteTool,
  projectId: string,
  entityId: string,
  journalId: string,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  await reloadForeshadowsAfterCommit(projectId, isCurrent);
  if (!isCurrent()) return;
  await registerForeshadowHistory(tool, projectId, entityId, journalId);
}

const TURN_STOPPED = Symbol("turn-stopped");
type TurnGuard = { shouldAbort(): boolean; assertCurrent(): void };

function dispatchGuard(turn?: TurnGuard) {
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

export async function agentCreateForeshadow(
  input: AgentForeshadowCreateInput,
  authority?: AgentAuthorityWriteOptions,
  turnGuard?: TurnGuard,
): Promise<ForeshadowCreateResult> {
  if (blockIfPolicyOff("knowledgeWrite")) {
    throw new AiPolicyWriteBlockedError("knowledgeWrite");
  }
  assertLoadBearing(input.loadBearing);
  if (input.requestId.trim().length === 0) {
    throw new Error("requestId must be a non-empty string");
  }

  const projectId = getCurrentProjectId();
  const foreshadowId = input.foreshadowId ?? crypto.randomUUID();
  const writeContext = createCanonicalWriteContext(
    "ai-apply",
    undefined,
    input.requestId,
    {
      authorityRoute: "interactive-agent-command",
      ...authority,
      provenance: {
        requestId: input.requestId,
        traceId: authority?.chatMessageId ?? input.requestId,
        ...(authority?.chatMessageId
          ? { chatMessageId: authority.chatMessageId }
          : {}),
        ...(authority?.toolCallId ? { toolCallId: authority.toolCallId } : {}),
      },
    },
  );
  const scope = captureMutationAuthority(projectId, getCurrentProjectId);
  const guard = dispatchGuard(turnGuard);
  const args = {
    payload: {
      ...writeContext,
      requestId: input.requestId,
      foreshadowId,
      projectId,
      sessionId: getRecorderSessionId(),
      title: input.title,
      intent: input.intent ?? null,
      notes: input.notes ?? null,
      loadBearing: input.loadBearing ?? null,
      secret: input.secret ?? false,
    },
  };
  const result = await invoke<AgentWriteResult | typeof TURN_STOPPED>(
    "agent_foreshadow_create",
    args,
    ...(guard ? [guard] : []),
  );
  if (result === TURN_STOPPED) throw guard!.failure();

  await useForeshadowStore.getState().load(projectId);
  const item = await registerForeshadowHistory(
    "create_foreshadow",
    projectId,
    result.entityId,
    result.undoJournalId,
    scope,
  );
  return (
    item ?? {
      id: result.entityId,
      title: input.title,
      version: result.version,
      changeEventUid: result.changeEventUid,
    }
  );
}

export async function agentUpdateForeshadow(
  input: AgentForeshadowUpdateInput,
  authority?: AgentAuthorityWriteOptions,
  turnGuard?: TurnGuard,
): Promise<ForeshadowUpdateResult> {
  if (blockIfPolicyOff("knowledgeWrite")) {
    throw new AiPolicyWriteBlockedError("knowledgeWrite");
  }
  assertLoadBearing(input.loadBearing);
  if (!Number.isSafeInteger(input.baseVersion) || input.baseVersion < 0) {
    throw new Error("baseVersion must be a non-negative integer");
  }
  if (input.requestId.trim().length === 0) {
    throw new Error("requestId must be a non-empty string");
  }
  const hasPatch =
    input.title !== undefined ||
    input.intent !== undefined ||
    input.notes !== undefined ||
    input.loadBearing !== undefined ||
    input.payoffConfirmed !== undefined ||
    input.abandoned !== undefined ||
    input.secret !== undefined;
  if (!hasPatch) {
    throw new Error("no fields provided to update");
  }

  const projectId = getCurrentProjectId();
  const writeContext = createCanonicalWriteContext(
    "ai-apply",
    undefined,
    input.requestId,
    {
      authorityRoute: "interactive-agent-command",
      ...authority,
      provenance: {
        requestId: input.requestId,
        traceId: authority?.chatMessageId ?? input.requestId,
        ...(authority?.chatMessageId
          ? { chatMessageId: authority.chatMessageId }
          : {}),
        ...(authority?.toolCallId ? { toolCallId: authority.toolCallId } : {}),
      },
    },
  );
  const scope = captureMutationAuthority(projectId, getCurrentProjectId);
  const guard = dispatchGuard(turnGuard);
  const args = {
    payload: {
      ...writeContext,
      requestId: input.requestId,
      projectId,
      sessionId: getRecorderSessionId(),
      foreshadowId: input.foreshadowId,
      baseVersion: input.baseVersion,
      title: input.title ?? null,
      intent: input.intent ?? null,
      notes: input.notes ?? null,
      loadBearing: input.loadBearing ?? null,
      payoffConfirmed: input.payoffConfirmed ?? null,
      abandoned: input.abandoned ?? null,
      secret: input.secret ?? null,
    },
  };
  const result = await invoke<AgentWriteResult | typeof TURN_STOPPED>(
    "agent_foreshadow_update",
    args,
    ...(guard ? [guard] : []),
  );
  if (result === TURN_STOPPED) throw guard!.failure();

  await useForeshadowStore.getState().load(projectId);
  const item = await registerForeshadowHistory(
    "update_foreshadow",
    projectId,
    result.entityId,
    result.undoJournalId,
    scope,
  );
  // 読み直しが得られなければ、入力に含めた欄と書込みの応答だけで返す。
  return (
    item ?? {
      id: result.entityId,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.payoffConfirmed !== undefined
        ? { payoffConfirmed: input.payoffConfirmed }
        : {}),
      ...(input.abandoned !== undefined ? { abandoned: input.abandoned } : {}),
      version: result.version,
      changeEventUid: result.changeEventUid,
    }
  );
}
