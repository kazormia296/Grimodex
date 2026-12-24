import i18next from "i18next";
import { invoke } from "@/lib/tauri";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { AiPolicyWriteBlockedError } from "@/features/ai-policy/writeBlockedError";
import { getRecorderSessionId } from "@/features/timelapse/recorder";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import {
  extractAiSpansFromPmJson,
  type AgentAuthorshipSpanInput,
} from "./authorshipSpans";
import { markCodexContentAsAi } from "./codex";
import {
  discardCommittedWriteHistory,
  pushCommittedWriteHistory,
} from "./committedWriteHistory";
import { snippetStickyKeys } from "@/features/editor/stickies/ownerStickyMemory";
import { getSnippet, type Snippet } from "@/features/snippets/api";
import {
  useGlobalHistoryStore,
  type HistoryCommand,
} from "@/store/globalHistoryStore";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  createCanonicalWriteContext,
  type CanonicalWriteAuthorityOptions,
} from "@/features/native-writes/writeContext";
import {
  runOrdinaryTimelapseBodyReplacement,
  runOrdinaryTimelapseMutation,
} from "@/features/timelapse/bodyWriteMode";

export interface AgentSnippetCreateInput {
  /** Stable identity of the logical request; distinct from the created entity. */
  requestId: string;
  /** Reuse this domain ID when retrying the same logical create. */
  snippetId?: string;
  title: string;
  content?: string;
  sceneId?: string;
  sourceChatMessageId?: string;
  model?: string | null;
  traceId?: string | null;
}

interface AgentWriteResult {
  entityId: string;
  version: number;
  changeEventUid: string;
  undoJournalId: string;
}

type SnippetWriteResult =
  | Snippet
  | (Pick<Snippet, "id" | "title"> &
      Pick<AgentWriteResult, "version" | "changeEventUid">);

export async function projectSnippetWrite(
  projectId: string,
  entityId: string,
  journalId: string,
  isCurrent?: () => boolean,
  authority?: MutationAuthority,
): Promise<Snippet | undefined> {
  if (isCurrent && !isCurrent()) return;
  const registerUndo = (): HistoryCommand | undefined => {
    return pushCommittedWriteHistory(
      projectId,
      {
        kind: "snippets",
        label: i18next.t("snippets.store.agentHistoryCreate"),
        operationId: journalId,
        entityId,
      },
      (isProjectCurrent) =>
        useSnippetStore
          .getState()
          .loadEntries({ afterWrite: isProjectCurrent }),
      () => snippetStickyKeys(entityId),
    );
  };
  // The verified Native journal remains undoable even if this view cannot refresh.
  // AI 経路は、書込みの応答の直後（一覧の読みより前）に積む。作品が変わった後には積まない。
  let recorded: HistoryCommand | undefined;
  if (isCurrent) {
    registerUndo();
  } else if (!authority || isCurrentMutationAuthority(authority)) {
    // 再生中（isReplaying）は積まない。master の判定を、積む時点で行う。
    if (!useGlobalHistoryStore.getState().isReplaying) {
      recorded = registerUndo();
    }
  }
  await useSnippetStore
    .getState()
    .loadEntries(
      isCurrent ? { afterWrite: isCurrent, propagateError: true } : undefined,
    );
  if (isCurrent && !isCurrent()) return;
  if (isCurrent) {
    return useSnippetStore
      .getState()
      .entries.find((item) => item.id === entityId);
  }
  if (authority && !isCurrentMutationAuthority(authority)) {
    discardCommittedWriteHistory(recorded);
    return;
  }
  let entry: Snippet | undefined;
  try {
    entry = await getSnippet(projectId, entityId);
    if (!entry) {
      // 行が無いと確かめた時は、読みの前に積んだ段だけを外す。
      discardCommittedWriteHistory(recorded);
      return;
    }
  } catch {
    // 読みの失敗時も確定した記録を残す。
  }
  if (authority && !isCurrentMutationAuthority(authority)) {
    discardCommittedWriteHistory(recorded);
    return;
  }
  return entry;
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

export async function agentCreateSnippet(
  input: AgentSnippetCreateInput,
  chatMessageId?: string | null,
  authority?: Pick<
    CanonicalWriteAuthorityOptions,
    | "agentAuthorityCapability"
    | "chatMessageId"
    | "toolCallId"
    | "executionId"
    | "mainOwnedProvenanceId"
  >,
  turnGuard?: TurnGuard,
): Promise<SnippetWriteResult> {
  if (blockIfPolicyOff("knowledgeWrite")) {
    throw new AiPolicyWriteBlockedError("knowledgeWrite");
  }
  if (input.requestId.trim().length === 0) {
    throw new Error("requestId must be a non-empty string");
  }

  const projectId = getCurrentProjectId();
  const snippetId = input.snippetId ?? `snippet:${input.requestId}`;
  const content = input.content
    ? markCodexContentAsAi(input.content, {
        model: input.model,
        chatMessageId,
        traceId: input.traceId,
      })
    : undefined;

  const authorshipSpans: AgentAuthorshipSpanInput[] = content
    ? extractAiSpansFromPmJson(content, {
        model: input.model,
        chatMessageId,
        traceId: input.traceId,
      })
    : [];
  const authorityContext = createCanonicalWriteContext(
    "ai-apply",
    undefined,
    input.requestId,
    {
      authorityRoute: "interactive-agent-command",
      provenance: {
        requestId: input.requestId,
        traceId: input.traceId ?? chatMessageId ?? input.requestId,
        ...(chatMessageId ? { chatMessageId } : {}),
        ...(authority?.toolCallId ? { toolCallId: authority.toolCallId } : {}),
      },
      ...authority,
    },
  );

  const guard = dispatchGuard(turnGuard);
  type WriteOutcome = SnippetWriteResult | typeof TURN_STOPPED;
  const write = async (): Promise<WriteOutcome> => {
    const scope = captureMutationAuthority(projectId, getCurrentProjectId);
    const args = {
      payload: {
        ...authorityContext,
        requestId: input.requestId,
        snippetId,
        projectId,
        sessionId: getRecorderSessionId(),
        title: input.title,
        content: content ?? null,
        sceneId: input.sceneId ?? null,
        sourceChatMessageId: input.sourceChatMessageId ?? chatMessageId ?? null,
        model: input.model ?? null,
        chatMessageId: chatMessageId ?? null,
        traceId: input.traceId ?? null,
        authorshipSpans,
      },
    };
    const result = await invoke<AgentWriteResult | typeof TURN_STOPPED>(
      "agent_snippet_create",
      args,
      ...(guard ? [guard] : []),
    );
    if (result === TURN_STOPPED) return result;

    const entry = await projectSnippetWrite(
      projectId,
      result.entityId,
      result.undoJournalId,
      undefined,
      scope,
    );
    return (
      entry ?? {
        id: result.entityId,
        title: input.title,
        version: result.version,
        changeEventUid: result.changeEventUid,
      }
    );
  };
  const options = guard
    ? { didCommit: (value: WriteOutcome) => value !== TURN_STOPPED }
    : undefined;
  const outcome =
    input.content !== undefined
      ? await runOrdinaryTimelapseBodyReplacement(
          {
            projectId,
            documentIdentity: {
              projectId,
              domain: "snippet",
              entityType: "snippet",
              entityId: snippetId,
            },
          },
          { commit: write, project: async (entry) => entry, ...options },
        )
      : await runOrdinaryTimelapseMutation(
          projectId,
          write,
          ...(options ? [options] : []),
        );
  if (outcome === TURN_STOPPED) throw guard!.failure();
  return outcome;
}
