import i18next from "i18next";
import { invoke } from "@/lib/tauri";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { AiPolicyWriteBlockedError } from "@/features/ai-policy/writeBlockedError";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { useCodexStore } from "@/features/codex/codexStore";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import { aiAuthorshipAttrs } from "@/features/attribution/aiAuthorship";
import {
  extractAiSpansFromPmJson,
  syntheticAiSpans,
  type AgentAuthorshipSpanInput,
} from "./authorshipSpans";
import {
  discardCommittedWriteHistory,
  pushCommittedWriteHistory,
} from "./committedWriteHistory";
import { codexStickyKeys } from "@/features/codex/codexStickyKeys";
import { getCodexEntry, type CodexEntry } from "@/features/codex/api";
import type { HistoryCommand } from "@/store/globalHistoryStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { getCodexEntryVersion } from "@/features/codex/version";
import {
  aiCreateReplayVersions,
  aiUpdateReplayVersions,
} from "@/features/codex/historyVersionLink";
import { scheduleCodexIndex } from "@/features/semantic-search/scheduler";
import { scheduleImeExportRefresh } from "@/features/ime/scheduler";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import { validateAgentProseMirrorJson } from "./richTextInput";
import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import {
  runOrdinaryTimelapseBodyReplacement,
  runOrdinaryTimelapseMutation,
} from "@/features/timelapse/bodyWriteMode";

export interface AgentCodexCreateInput {
  /** Stable identity of the logical request; distinct from the created entity. */
  requestId: string;
  /** Reuse this domain ID when retrying the same logical create. */
  entryId?: string;
  type: string;
  name: string;
  summary?: string;
  content?: string;
  aliases?: string;
  parentId?: string;
  sourceChatMessageId?: string;
  model?: string | null;
  traceId?: string | null;
  excludedAliases?: string | null;
  readings?: string | null;
  tagsCache?: string | null;
}

export interface TrackedWriteOpts {
  turnGuard?: { shouldAbort(): boolean; assertCurrent(): void };
  /** undo_journal/change-event に記録する書き込み面。 */
  surface?: string;
  /** AI policy gate を UI の手動編集経路では省略する。 */
  skipPolicyGate?: boolean;
  /** 明示 project スコープ。 */
  projectId?: string;
  /** Main-issued capability for the exact interactive agent tool call. */
  agentAuthorityCapability?: string;
  /** Persisted assistant message and model tool-call identities. */
  chatMessageId?: string;
  toolCallId?: string;
  executionId?: string;
  mainOwnedProvenanceId?: string;
  /**
   * 書込みの後の読み直しで AI へ返してよいかを決める場面。呼び手が固定した
   * turn の場面を渡す。省略（undefined）時は、読み直した行の値を返さない。
   * null は場面なしとして判定する。
   */
  sceneId?: string | null;
}

export interface AgentCodexUpdateInput {
  /** Stable identity of the logical update request when the caller can retry. */
  requestId?: string;
  entryId: string;
  type?: string;
  name?: string | null;
  summary?: string | null;
  content?: string | null;
  aliases?: string | null;
  excludedAliases?: string | null;
  readings?: string | null;
  tagsCache?: string | null;
  parentId?: string | null;
  contextMode?: string | null;
  icon?: string | null;
  childrenBudget?: string | null;
  notes?: string | null;
  model?: string | null;
  traceId?: string | null;
}

interface AgentWriteResult {
  entityId: string;
  version: number;
  changeEventUid: string;
  undoJournalId: string;
  maintenanceTransactionId: string;
}

export type CodexWriteCommit = Pick<AgentWriteResult, "entityId" | "version">;
type CodexWriteResult =
  | CodexEntry
  | (Pick<CodexEntry, "id" | "name" | "type"> &
      Pick<AgentWriteResult, "version" | "changeEventUid">);

function agentCodexWriteContext(
  surface: string | undefined,
  requestId?: string,
  provenance?: {
    traceId?: string | null;
    chatMessageId?: string | null;
    toolCallId?: string | null;
  },
  authority?: Pick<
    TrackedWriteOpts,
    | "agentAuthorityCapability"
    | "chatMessageId"
    | "toolCallId"
    | "executionId"
    | "mainOwnedProvenanceId"
  >,
) {
  const stableRequestId = requestId ?? crypto.randomUUID();
  if (surface === "manual") {
    return createCanonicalWriteContext("human", undefined, stableRequestId);
  }
  return createCanonicalWriteContext("ai-apply", undefined, stableRequestId, {
    authorityRoute: "interactive-agent-command",
    provenance: {
      requestId: stableRequestId,
      traceId: provenance?.traceId ?? stableRequestId,
      ...(provenance?.chatMessageId
        ? { chatMessageId: provenance.chatMessageId }
        : {}),
      ...(provenance?.toolCallId ? { toolCallId: provenance.toolCallId } : {}),
    },
    ...(authority?.agentAuthorityCapability
      ? { agentAuthorityCapability: authority.agentAuthorityCapability }
      : {}),
    ...(authority?.chatMessageId
      ? { chatMessageId: authority.chatMessageId }
      : {}),
    ...(authority?.toolCallId ? { toolCallId: authority.toolCallId } : {}),
    ...(authority?.executionId ? { executionId: authority.executionId } : {}),
    ...(authority?.mainOwnedProvenanceId
      ? { mainOwnedProvenanceId: authority.mainOwnedProvenanceId }
      : {}),
  });
}

function buildCodexAuthorshipSpans(
  input: { summary?: string | null; content?: string | null },
  opts: {
    model?: string | null;
    chatMessageId?: string | null;
    traceId?: string | null;
  },
): AgentAuthorshipSpanInput[] {
  const spans: AgentAuthorshipSpanInput[] = [];
  if (input.summary) {
    spans.push(...syntheticAiSpans(input.summary, opts));
  }
  if (input.content) {
    spans.push(...extractAiSpansFromPmJson(input.content, opts));
  }
  return spans;
}

function spanLanes(spans: AgentAuthorshipSpanInput[]): Array<string | null> {
  return spans.map((s) => s.lane ?? null);
}

/** Apply AI authorship marks to a PM JSON content string before persistence. */
export function markCodexContentAsAi(
  contentJson: string,
  opts: {
    model?: string | null;
    chatMessageId?: string | null;
    traceId?: string | null;
  } = {},
): string {
  const normalized = validateAgentProseMirrorJson(contentJson);
  const doc = JSON.parse(normalized) as Record<string, unknown>;
  const attrs = aiAuthorshipAttrs({
    model: opts.model,
    chatMessageId: opts.chatMessageId,
    traceId: opts.traceId,
  });
  applyAiMarkToDoc(doc, attrs);
  return validateAgentProseMirrorJson(JSON.stringify(doc));
}

function applyAiMarkToDoc(
  node: Record<string, unknown>,
  attrs: Record<string, unknown>,
): void {
  if (node.type === "text" && typeof node.text === "string") {
    const marks = (node.marks as Record<string, unknown>[] | undefined) ?? [];
    if (!marks.some((m) => m.type === "authorship")) {
      node.marks = [...marks, { type: "authorship", attrs }];
    }
    return;
  }
  const content = node.content as Record<string, unknown>[] | undefined;
  if (content) {
    for (const child of content) applyAiMarkToDoc(child, attrs);
  }
}

/**
 * 書込みの後に読み直した行を AI へ返してよいかを決める共通の判定（書込み前の
 * 道具の判定と同じ関数）。場面が undefined の時は判定せず、行を返さない。
 * null は場面なしとして判定へ渡す。失敗は返さない扱い。読み込みは動的にして、
 * 起動時の読込に載せない。
 */
async function canReturnReadBackEntry(
  projectId: string,
  sceneId: string | null | undefined,
  entityId: string,
): Promise<boolean> {
  if (sceneId === undefined) return false;
  try {
    const { canResolveCodexEntry } =
      await import("@/features/chat/agent/codexEntryReadContext");
    return await canResolveCodexEntry(projectId, sceneId, entityId);
  } catch {
    return false;
  }
}

/** Project a completed Native write into the renderer without issuing the write again. */
export async function projectCodexWrite(
  tool: "create_codex_entry" | "update_codex_entry",
  projectId: string,
  entityId: string,
  journalId: string,
  refreshIme: boolean,
  isCurrent?: () => boolean,
  authority?: MutationAuthority,
  sceneId?: string | null,
  /** 更新の書込みが返した版。AI の更新の段の版を、リンクへ対応づけるのに使う。 */
  writtenVersion?: number,
): Promise<CodexEntry | undefined> {
  if (isCurrent && !isCurrent()) return;
  const updated = tool === "update_codex_entry";
  // 書く前の版は、読み直す前の一覧から取る。書いた版が一つ先の時だけ対応づける。
  const replacedVersion = useCodexStore
    .getState()
    .entries.find((item) => item.id === entityId)?.version;
  // 作成の段は、作成が書いた版を覚えて、やり直しが書いた版を覚えへつなぐ（取り消しは版を書かない）。
  const replayVersions = !updated
    ? writtenVersion !== undefined
      ? aiCreateReplayVersions(projectId, entityId, writtenVersion)
      : undefined
    : writtenVersion !== undefined &&
        replacedVersion !== undefined &&
        writtenVersion === replacedVersion + 1
      ? aiUpdateReplayVersions(projectId, entityId, {
          before: replacedVersion,
          after: writtenVersion,
        })
      : undefined;
  const registerUndo = (): HistoryCommand | undefined => {
    scheduleMentionBackfill(projectId);
    return pushCommittedWriteHistory(
      projectId,
      {
        kind: "codex",
        label: i18next.t(
          updated
            ? "codex.store.agentHistoryUpdate"
            : "codex.store.agentHistoryCreate",
        ),
        operationId: journalId,
        entityId,
      },
      async (isProjectCurrent) => {
        scheduleMentionBackfill(projectId);
        await useCodexStore
          .getState()
          .loadEntries({ afterWrite: isProjectCurrent });
        if (isProjectCurrent()) scheduleImeExportRefresh(projectId);
      },
      updated ? undefined : () => codexStickyKeys(entityId),
      replayVersions,
    );
  };
  // The verified Native journal remains undoable even if this view cannot refresh.
  // AI 経路は、書込みの応答の直後（一覧の読みより前）に積む。読みの間に手で変えられても、
  // AI の記録は手の記録より前の段に載る。作品が変わった後には積まない。
  let recorded: HistoryCommand | undefined;
  if (isCurrent) {
    registerUndo();
  } else if (!authority || isCurrentMutationAuthority(authority)) {
    // 移動以外の再生中は積まれない。移動の再生中は保留の列に入る（積む時点で判定する）。
    recorded = registerUndo();
  }
  await useCodexStore
    .getState()
    .loadEntries(
      isCurrent ? { afterWrite: isCurrent, propagateError: true } : undefined,
    );
  if (isCurrent && !isCurrent()) return;

  if (updated) {
    notifySameRendererDocumentWrite(
      { kind: "codex", id: entityId, phaseId: null },
      { domain: "codex", opType: "entry.update", entityId },
    );
  }
  scheduleCodexIndex(entityId);
  if (refreshIme) scheduleImeExportRefresh(projectId);

  if (isCurrent) {
    return useCodexStore
      .getState()
      .entries.find((item) => item.id === entityId);
  }
  if (authority && !isCurrentMutationAuthority(authority)) {
    discardCommittedWriteHistory(recorded);
    return;
  }
  let entry: CodexEntry | undefined;
  try {
    entry = await getCodexEntry(projectId, entityId);
    if (!entry) {
      // 行が無いと確かめた時は、読みの前に積んだ段だけを外す。他の段には触れない。
      discardCommittedWriteHistory(recorded);
      return;
    }
  } catch {
    // 読めなくても、確定した記録は残す。返すのは入力と確定 ID だけ。
  }
  if (authority && !isCurrentMutationAuthority(authority)) {
    discardCommittedWriteHistory(recorded);
    return;
  }
  if (!entry) return;
  // 行の値を返すかは、共通の判定の結果で決める。
  const returnable = await canReturnReadBackEntry(projectId, sceneId, entityId);
  if (authority && !isCurrentMutationAuthority(authority)) return;
  return returnable ? entry : undefined;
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

type WriteOutcome = CodexWriteResult | CodexWriteCommit | typeof TURN_STOPPED;

async function runCodexWrite(
  projectId: string,
  bodyEntryId: string | undefined,
  write: () => Promise<WriteOutcome>,
  guard: ReturnType<typeof dispatchGuard>,
) {
  const options = guard
    ? { didCommit: (value: WriteOutcome) => value !== TURN_STOPPED }
    : undefined;
  const outcome =
    bodyEntryId !== undefined
      ? await runOrdinaryTimelapseBodyReplacement(
          {
            projectId,
            documentIdentity: {
              projectId,
              domain: "codex",
              entityType: "codex_entry",
              entityId: bodyEntryId,
            },
          },
          { commit: write, project: async (entry) => entry, ...options },
        )
      : await runOrdinaryTimelapseMutation(
          projectId,
          write,
          ...(options ? [options] : []),
        );
  // 静止処理の待つ書込みは正常に終え、停止の例外は道具だけに返す。
  if (outcome === TURN_STOPPED) throw guard!.failure();
  return outcome;
}

export function agentCreateCodexEntry(
  input: AgentCodexCreateInput,
  chatMessageId?: string | null,
  writeOpts?: TrackedWriteOpts,
): Promise<CodexWriteResult>;
export function agentCreateCodexEntry(
  input: AgentCodexCreateInput,
  chatMessageId: string | null | undefined,
  writeOpts: TrackedWriteOpts | undefined,
  returnCommit: boolean,
): Promise<CodexWriteResult | CodexWriteCommit>;
export async function agentCreateCodexEntry(
  input: AgentCodexCreateInput,
  chatMessageId?: string | null,
  writeOpts?: TrackedWriteOpts,
  returnCommit = false,
) {
  if (!writeOpts?.skipPolicyGate && blockIfPolicyOff("knowledgeWrite")) {
    throw new AiPolicyWriteBlockedError("knowledgeWrite");
  }
  if (input.requestId.trim().length === 0) {
    throw new Error("requestId must be a non-empty string");
  }

  const projectId = writeOpts?.projectId ?? getCurrentProjectId();
  const entryId = input.entryId ?? `codex-entry:${input.requestId}`;
  const content = input.content
    ? markCodexContentAsAi(input.content, {
        model: input.model,
        chatMessageId,
        traceId: input.traceId,
      })
    : undefined;

  const authorshipSpans = buildCodexAuthorshipSpans(
    { summary: input.summary, content },
    {
      model: input.model,
      chatMessageId,
      traceId: input.traceId,
    },
  );
  const writeContext = agentCodexWriteContext(
    writeOpts?.surface,
    input.requestId,
    {
      traceId: input.traceId ?? chatMessageId,
      chatMessageId,
      toolCallId: writeOpts?.toolCallId,
    },
    writeOpts,
  );

  const guard = dispatchGuard(writeOpts?.turnGuard);
  const write = async (): Promise<WriteOutcome> => {
    const authority = captureMutationAuthority(projectId, getCurrentProjectId);
    const args = {
      payload: {
        ...writeContext,
        canonicalPayload: {
          type: input.type,
          name: input.name,
          parentId: input.parentId ?? null,
        },
        entryId,
        projectId,
        surface: writeOpts?.surface ?? null,
        typeSlug: input.type,
        name: input.name,
        summary: input.summary ?? null,
        content: content ?? null,
        aliases: input.aliases ?? null,
        excludedAliases: input.excludedAliases ?? null,
        readings: input.readings ?? null,
        tagsCache: input.tagsCache ?? null,
        parentId: input.parentId ?? null,
        sourceChatMessageId: input.sourceChatMessageId ?? chatMessageId ?? null,
        model: input.model ?? null,
        chatMessageId: chatMessageId ?? null,
        traceId: input.traceId ?? null,
        authorshipSpans,
      },
    };
    const result = await invoke<AgentWriteResult | typeof TURN_STOPPED>(
      "agent_codex_create",
      args,
      ...(guard ? [guard] : []),
    );
    if (result === TURN_STOPPED) return result;

    const entry = await projectCodexWrite(
      "create_codex_entry",
      projectId,
      result.entityId,
      result.undoJournalId,
      true,
      undefined,
      authority,
      writeOpts?.sceneId,
      result.version,
    );
    if (returnCommit) {
      return { entityId: result.entityId, version: result.version };
    }
    return (
      entry ?? {
        id: result.entityId,
        name: input.name,
        type: input.type,
        version: result.version,
        changeEventUid: result.changeEventUid,
      }
    );
  };
  return runCodexWrite(
    projectId,
    input.content !== undefined ? entryId : undefined,
    write,
    guard,
  );
}

type CodexUpdateOptions = {
  baseVersion?: number;
  restoreHuman?: boolean;
  writeOpts?: TrackedWriteOpts;
};

export function agentUpdateCodexEntry(
  input: AgentCodexUpdateInput,
  chatMessageId?: string | null,
  options?: CodexUpdateOptions,
): Promise<CodexWriteResult>;
export function agentUpdateCodexEntry(
  input: AgentCodexUpdateInput,
  chatMessageId: string | null | undefined,
  options: CodexUpdateOptions | undefined,
  returnCommit: boolean,
): Promise<CodexWriteResult | CodexWriteCommit>;
export async function agentUpdateCodexEntry(
  input: AgentCodexUpdateInput,
  chatMessageId?: string | null,
  options?: CodexUpdateOptions,
  returnCommit = false,
) {
  if (
    !options?.writeOpts?.skipPolicyGate &&
    blockIfPolicyOff("knowledgeWrite")
  ) {
    throw new AiPolicyWriteBlockedError("knowledgeWrite");
  }

  const projectId = options?.writeOpts?.projectId ?? getCurrentProjectId();
  const restoreHuman = options?.restoreHuman === true;
  const content =
    !restoreHuman && input.content
      ? markCodexContentAsAi(input.content, {
          model: input.model,
          chatMessageId,
          traceId: input.traceId,
        })
      : input.content;

  const authorshipSpans =
    !restoreHuman && (input.summary !== undefined || content !== undefined)
      ? buildCodexAuthorshipSpans(
          { summary: input.summary, content },
          {
            model: input.model,
            chatMessageId,
            traceId: input.traceId,
          },
        )
      : undefined;
  const writeContext = agentCodexWriteContext(
    options?.restoreHuman ? "manual" : options?.writeOpts?.surface,
    input.requestId,
    {
      traceId: input.traceId ?? chatMessageId,
      chatMessageId,
      toolCallId: options?.writeOpts?.toolCallId,
    },
    options?.writeOpts,
  );

  const guard = dispatchGuard(options?.writeOpts?.turnGuard);
  const write = async (): Promise<WriteOutcome> => {
    const before = useCodexStore
      .getState()
      .entries.find((e) => e.id === input.entryId);
    if (!before) {
      throw new Error(`Codex entry ${input.entryId} not found`);
    }
    const authority = captureMutationAuthority(projectId, getCurrentProjectId);
    const args = {
      payload: {
        ...writeContext,
        canonicalPayload: {
          fields: Object.keys(input)
            .filter((field) => field !== "entryId" && field !== "requestId")
            .sort(),
        },
        projectId,
        surface: options?.writeOpts?.surface ?? null,
        entryId: input.entryId,
        baseVersion:
          options?.baseVersion ??
          (await getCodexEntryVersion(projectId, input.entryId)),
        ...(input.type !== undefined ? { typeSlug: input.type } : {}),
        ...(input.name !== undefined
          ? { name: input.name === null ? "" : input.name }
          : {}),
        ...(input.summary !== undefined
          ? { summary: input.summary === null ? "" : input.summary }
          : {}),
        ...(input.content !== undefined
          ? { content: content === null ? "" : content }
          : {}),
        ...(input.aliases !== undefined
          ? { aliases: input.aliases === null ? "" : input.aliases }
          : {}),
        ...(input.excludedAliases !== undefined
          ? {
              excludedAliases:
                input.excludedAliases === null ? "" : input.excludedAliases,
            }
          : {}),
        ...(input.readings !== undefined
          ? { readings: input.readings === null ? "" : input.readings }
          : {}),
        ...(input.tagsCache !== undefined
          ? { tagsCache: input.tagsCache === null ? "" : input.tagsCache }
          : {}),
        ...(input.parentId !== undefined
          ? { parentId: input.parentId === null ? "" : input.parentId }
          : {}),
        ...(input.contextMode !== undefined
          ? { contextMode: input.contextMode === null ? "" : input.contextMode }
          : {}),
        ...(input.icon !== undefined
          ? { icon: input.icon === null ? "" : input.icon }
          : {}),
        ...(input.childrenBudget !== undefined
          ? {
              childrenBudget:
                input.childrenBudget === null ? "" : input.childrenBudget,
            }
          : {}),
        ...(input.notes !== undefined
          ? { notes: input.notes === null ? "" : input.notes }
          : {}),
        model: restoreHuman ? null : (input.model ?? null),
        chatMessageId: chatMessageId ?? null,
        traceId: input.traceId ?? null,
        authorshipSpans: authorshipSpans ?? null,
        authorshipSpanLanes: authorshipSpans
          ? spanLanes(authorshipSpans)
          : null,
      },
    };
    const result = await invoke<AgentWriteResult | typeof TURN_STOPPED>(
      "agent_codex_update",
      args,
      ...(guard ? [guard] : []),
    );
    if (result === TURN_STOPPED) return result;
    const entry = await projectCodexWrite(
      "update_codex_entry",
      projectId,
      result.entityId,
      result.undoJournalId,
      input.name !== undefined || input.aliases !== undefined,
      undefined,
      authority,
      options?.writeOpts?.sceneId,
      result.version,
    );
    if (returnCommit) {
      return { entityId: result.entityId, version: result.version };
    }
    return (
      entry ?? {
        id: result.entityId,
        name: input.name ?? "",
        type: input.type ?? "",
        version: result.version,
        changeEventUid: result.changeEventUid,
      }
    );
  };
  return runCodexWrite(
    projectId,
    input.content !== undefined ? input.entryId : undefined,
    write,
    guard,
  );
}
