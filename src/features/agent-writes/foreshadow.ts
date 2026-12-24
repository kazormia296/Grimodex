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
  foreshadowReplayVersions,
  reloadForeshadowsAfterCommit,
  useForeshadowStore,
} from "@/features/foreshadow/foreshadowStore";
import {
  createCanonicalWriteContext,
  type CanonicalWriteAuthorityOptions,
} from "@/features/native-writes/writeContext";
import {
  discardCommittedWriteHistory,
  pushCommittedWriteHistory,
} from "./committedWriteHistory";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import { getForeshadow } from "@/features/foreshadow/api";
import type { HistoryCommand } from "@/store/globalHistoryStore";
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

/**
 * AI の書込みの段を、応答の直後に積む（読みより前）。読みの間に手で変えられても、AI の段は
 * 手の段より前に載る。移動以外の再生中と同じ操作の重複では積まない（移動の再生中は保留する。積んだか保留した段があれば返す）。
 */
function recordForeshadowHistory(
  tool: ForeshadowWriteTool,
  projectId: string,
  entityId: string,
  journalId: string,
): HistoryCommand | undefined {
  return pushCommittedWriteHistory(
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
    undefined,
    // 作成の段も、やり直しが書いた版を覚えへつなぐ（取り消しは行を消すだけで版を書かない）。
    foreshadowReplayVersions(projectId, entityId),
  );
}

/** 作成・更新の応答の直後に積む。権限が今も有効な時だけ積む。 */
function recordAgentForeshadowHistory(
  tool: ForeshadowWriteTool,
  projectId: string,
  entityId: string,
  journalId: string,
  scope: MutationAuthority,
): HistoryCommand | undefined {
  if (!isCurrentMutationAuthority(scope)) return undefined;
  return recordForeshadowHistory(tool, projectId, entityId, journalId);
}

/**
 * 読み直した行で、積んだ段を確かめる。行が無い・別の作品・権限が失われた時は、積んだ段だけを
 * 外す。読みが失敗した時は確定した記録を残し、返り値は呼び出し側が入力と確定 ID だけで組む。
 */
async function confirmAgentForeshadowHistory(
  recorded: HistoryCommand | undefined,
  projectId: string,
  entityId: string,
  scope: MutationAuthority,
): Promise<ForeshadowRow | undefined> {
  if (!isCurrentMutationAuthority(scope)) {
    discardCommittedWriteHistory(recorded);
    return undefined;
  }
  let item: ForeshadowRow | undefined;
  try {
    const row = await getForeshadow(entityId);
    if (row?.projectId !== projectId) {
      discardCommittedWriteHistory(recorded);
      return undefined;
    }
    item = row;
  } catch {
    // 読みの失敗時も確定した記録は残す。
  }
  if (!isCurrentMutationAuthority(scope)) {
    discardCommittedWriteHistory(recorded);
    return undefined;
  }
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
  // 応答の直後に積む（読みより前）。読みの間に手で変えられても、AI の段は手の段より前に載る。
  const recorded = recordForeshadowHistory(
    tool,
    projectId,
    entityId,
    journalId,
  );
  await reloadForeshadowsAfterCommit(projectId, isCurrent);
  if (!isCurrent()) {
    discardCommittedWriteHistory(recorded);
    return;
  }
  const item = useForeshadowStore
    .getState()
    .items.find((i) => i.id === entityId && i.projectId === projectId);
  if (!item) {
    discardCommittedWriteHistory(recorded);
    throw new Error(`Foreshadow ${entityId} not found after reload`);
  }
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

  // 応答の直後に段を積み、読みの後に行を確かめる。読みの間の手の変更は AI の段の後に載る。
  const recorded = recordAgentForeshadowHistory(
    "create_foreshadow",
    projectId,
    result.entityId,
    result.undoJournalId,
    scope,
  );
  await useForeshadowStore.getState().load(projectId);
  const item = await confirmAgentForeshadowHistory(
    recorded,
    projectId,
    result.entityId,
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

  // 応答の直後に段を積み、読みの後に行を確かめる。読みの間の手の変更は AI の段の後に載る。
  const recorded = recordAgentForeshadowHistory(
    "update_foreshadow",
    projectId,
    result.entityId,
    result.undoJournalId,
    scope,
  );
  await useForeshadowStore.getState().load(projectId);
  const item = await confirmAgentForeshadowHistory(
    recorded,
    projectId,
    result.entityId,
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
