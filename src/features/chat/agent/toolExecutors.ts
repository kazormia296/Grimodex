import i18next from "i18next";
import { invoke } from "@/lib/tauri";
import { isElectron } from "@/lib/shell";
import { readAiVisibleForeshadowIds } from "@/../electron/shared/readDomain/core/foreshadowTools";
import {
  getNode,
  loadSceneContent,
  loadSceneContents,
} from "@/features/tree/api";
import { awaitPendingSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { db } from "@/db/client";
import {
  createReadExecutors,
  type CoreReadToolName,
} from "@/../electron/shared/readDomain/core/readExecutors";
import {
  createCodexReadExecutors,
  type CodexReadToolName,
} from "@/../electron/shared/readDomain/core/codexReadExecutors";
import { isWorkReplacingQuiescenceActive } from "@/application/lifecycle/quiescenceLease";
import { readFailureReply } from "./agentToolFailureLog";
import { LEGACY_CODEX_READ_CONTEXT } from "./codexReadContext";
import { createCodexEntryExecutors } from "@/../electron/shared/readDomain/core/codexEntryExecutors";
import {
  canResolveCodexEntry,
  codexEntryContext,
  LEGACY_CODEX_ENTRY_CONTEXT,
} from "./codexEntryReadContext";
import {
  CoreProjectRequiredError,
  type CoreReadContext,
} from "@/../electron/shared/mastraRead/ports";
import { countTokens } from "../contextBuilder";
import { visibleMentionNames } from "@/features/codex/context/codexMentionAi";
import { useTreeStore } from "@/features/tree/treeStore";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import {
  readForeshadowListWithLabelsWire,
  readOpenForeshadowWire,
} from "@/features/foreshadow/api";
import type { AgentToolAuthorization, ToolResult } from "./agentTypes";
import { PROTECTED_TOOLS, writeGrantFailure } from "./toolWriteAuthorization";
import type {
  ChatReadOnlyToolRunContext,
  ChatToolRunContext,
  ChatTurnToolScope,
} from "./chatTurnToolScope";
import {
  CHAT_AGENT_IR_CHRONICLE_IDS_MAX,
  isChronicleEventIdList,
} from "@/../electron/shared/chatAgentIrWire";
import { CHAT_AGENT_IR_ENABLED } from "./chatAgentIrAvailability";
import {
  CHAT_IR_MAX_CALLS_PER_TURN,
  CHAT_IR_MAX_CHARS_PER_TURN,
  capExceededResult,
  fitChatIrContent,
  precheckChatIrContent,
  type ChatIrOutcomeShape,
  type ChatIrToolContentResult,
} from "./chatIrToolResult";
import { toolFailureScreenText } from "./toolFailureScreenText";
import { UNSUPPORTED_FORESHADOW_SECRET_ERROR } from "./toolWriteInputError";
import {
  agentCreateCodexEntry,
  agentUpdateCodexEntry,
  type CodexWriteCommit,
} from "@/features/agent-writes/codex";
import { getCodexEntryVersion } from "@/features/codex/version";
import { agentCreateSnippet } from "@/features/agent-writes/snippet";
import { agentMarkdownToProseMirrorJson } from "@/features/agent-writes/richTextInput";
import {
  agentToolRequestIdInput,
  type AgentToolRequestIdInput,
} from "@/../electron/shared/agentToolRequestId";
import {
  agentWriteInputError,
  legacyWriteOmissionError,
  normalizeMastraAgentWriteInput,
} from "@/../electron/shared/agentWriteNormalization";
import {
  agentCreateForeshadow,
  agentUpdateForeshadow,
  type AgentForeshadowLoadBearing,
  type AgentAuthorityWriteOptions,
} from "@/features/agent-writes/foreshadow";
import {
  listEventsTool,
  getEventDetailTool,
  getCharacterTimelineTool,
  getChronicleStateTool,
} from "./chronicleReadTools";
import {
  chronicleSearchExecutor,
  denseEventHitsOrEmpty,
  LEGACY_CHRONICLE_SEARCH_CONTEXT,
} from "./chronicleSearchPort";
import {
  chronicleSearchMarks,
  eventSearchFetchLimit,
  eventSearchLimit,
  type ChronicleSearchEntry,
} from "@/../electron/shared/readDomain/core/chronicleSearchTools";
import { agentApplyTreePlan } from "@/features/agent-writes/tree";
import { agentProposeSceneBody } from "@/features/agent-writes/prose";
import { PROSE_ADMISSION_ENABLED } from "@/features/agent-writes/proseAdmission";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import type { AiTreePlan } from "@/features/tree/aiScaffold/types";
import type { EventSearchHit } from "@/features/semantic-search/api";
import {
  isEventBeforeOrAtScene,
  passesIrExclusionApproximation,
} from "@/features/chronicle/chronicleReadingPosition";
import {
  getSharedCodexNameRows,
  getSharedEvents,
  getSharedSceneEvents,
  getSharedReadingOrder,
  invalidateChronicleToolCache,
} from "./chronicleToolCache";

// ---------------------------------------------------------------------------
// Codex の read tool は共有 core へ移した。
// ---------------------------------------------------------------------------

/**
 * search_events の年表の候補（IR の位置 filter の後で、`slice(limit)` の前）。
 * 空の query・project 無しは、そのまま返す応答（`empty`）。呼ぶ位置が挙動の一部なので、
 * await の順は変えない（定数 false の間は今と byte 同一）。
 */
type ChronicleCandidates =
  | { readonly kind: "empty"; readonly result: Omit<ToolResult, "toolCallId"> }
  | {
      readonly kind: "ready";
      readonly query: string;
      readonly projectId: string;
      readonly currentSceneId: string;
      /** model の `limit`（年表の側の値。IR の枠の下限 1 は呼び手が決める）。 */
      readonly limit: number;
      /** IR の位置 filter の後、`slice` の前（30 件以下）。 */
      readonly visible: readonly EventSearchHit[];
      /** △7 (4) の近似の規則（secret の event だけに掛かる）。 */
      readonly passesApproximation: (hit: EventSearchHit) => boolean;
      /** 確度・作中の位置・開示シーンの印（共有 core の search_events と同じ）。 */
      readonly marksOf: ReturnType<typeof chronicleSearchMarks>["marksOf"];
    };

async function chronicleCandidates(
  params: Record<string, unknown>,
  scope?: ChatTurnToolScope,
  turnSceneId?: string | null,
): Promise<ChronicleCandidates> {
  const query = String(params["query"] ?? "").trim();
  if (!query)
    return {
      kind: "empty",
      result: {
        name: "search_events",
        content: [],
        summary: "0 events found",
        tokensUsed: 0,
      },
    };

  // project は IR scope、Scene は turn 固定値があればそれ、無ければ scope/store を使う。
  const projectId = chronicleProjectId(scope);
  if (!projectId)
    return {
      kind: "empty",
      result: {
        name: "search_events",
        content: [],
        summary: "No active project",
        tokensUsed: 0,
      },
    };

  const limit = eventSearchLimit(params);

  // IR の位置 filter で hit が減る場合に備えて over-fetch（≤30=backendMax）→ filter → slice(limit)。
  const fetchLimit = eventSearchFetchLimit(limit);
  const hits = await denseEventHitsOrEmpty({
    projectId,
    query,
    limit: fetchLimit,
  });

  const allEvents = await getSharedEvents(projectId);
  const sceneEvents = await getSharedSceneEvents(projectId);
  const calendarRow =
    await LEGACY_CHRONICLE_SEARCH_CONTEXT.chronicle.getCalendar(projectId);
  const nodes = useTreeStore.getState().nodes;
  const readingOrder = getSharedReadingOrder(nodes);
  // scene pin が無い呼び手だけ、従来どおり await の後で今の Scene を読む。
  const currentSceneId = chronicleSceneId(scope, turnSceneId);
  const visible = hits
    // 位置の filter（chat IR S1-B）。slice(limit) の前。
    // 定数が false の間は掛けない（今の挙動のまま）。
    .filter(
      (h) =>
        !CHAT_AGENT_IR_ENABLED ||
        isEventBeforeOrAtScene({ id: h.eventId }, currentSceneId, {
          readingOrder,
          sceneEvents,
        }),
    );
  const { eventById, marksOf } = chronicleSearchMarks(
    visible,
    { nodes, currentSceneId: currentSceneId || null, readingOrder },
    { events: allEvents, sceneEvents, calendarRow },
  );
  return {
    kind: "ready",
    query,
    projectId,
    currentSceneId,
    limit,
    visible,
    marksOf,
    // 行が見つからない hit は近似の対象外として扱う。
    passesApproximation: (h) =>
      passesIrExclusionApproximation(
        eventById.get(h.eventId) ?? { id: h.eventId, secret: false },
        currentSceneId,
        { readingOrder, sceneEvents },
      ),
  };
}

/**
 * Native へ渡す候補（DR-CHATIR-S1-41）：重複を除き、wire の 1 件の条件（空白だけでない・200 UTF-16
 * 以下）に合わない ID と、30 件を超える分は送らない。送らなかった event は年表にそのまま残る。
 * 条件に合わない ID が 1 つでも混じると wrapper が IPC の前に拒むので、ここで外す。
 */
function chronicleCandidateIds(hits: readonly EventSearchHit[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (seen.has(hit.eventId)) continue;
    seen.add(hit.eventId);
    if (!isChronicleEventIdList([hit.eventId])) continue;
    ids.push(hit.eventId);
    if (ids.length >= CHAT_AGENT_IR_CHRONICLE_IDS_MAX) break;
  }
  return ids;
}

function chronicleEntries(
  hits: readonly EventSearchHit[],
  limit: number,
  marksOf: ReturnType<typeof chronicleSearchMarks>["marksOf"],
): ChronicleSearchEntry[] {
  return hits.slice(0, limit).map((h) => ({
    eventId: h.eventId,
    title: h.title,
    kind: h.kind,
    score: h.score,
    ...marksOf(h.eventId),
  }));
}

/**
 * 作中年表 (Chronicle) 出来事の dense セマンティック検索 (Phase 3)。
 * `events_semantic_search` を叩く dense-only ツール (codex のような FTS 融合なし)。
 * feature 無効ビルド / 未 index / モデル不在では reject → 空配列にグレースフルに退避。
 *
 * IR を呼ばない呼び手（research sub-agent など）の経路でもある。定数が true で turn の
 * scope があるときは、IR の除外の結果が得られないので、secret の event に近似の規則
 * （結ばれた Scene がすべて今の Scene より前）を掛ける（chat IR S1-A2b、DR-CHATIR-S1-45）。
 * 掛ける位置は (4) と同じで、`slice(limit)` の前（落とした分は後ろの候補で補う）。
 * 定数が false の間は何も掛けない（今と byte 同一）。
 */
async function searchEvents(
  params: Record<string, unknown>,
  context?: ChatToolRunContext,
): Promise<Omit<ToolResult, "toolCallId">> {
  // No IR scope: preserve the shared core path, while pinning its Chronicle ports to the turn scene.
  if (!CHAT_AGENT_IR_ENABLED && !context?.scope)
    return chronicleSearchExecutor(params, context?.currentSceneId);
  const candidates = await chronicleCandidates(
    params,
    context?.scope,
    context?.currentSceneId,
  );
  if (candidates.kind === "empty") return candidates.result;
  const pool =
    CHAT_AGENT_IR_ENABLED && context?.scope
      ? candidates.visible.filter(candidates.passesApproximation)
      : candidates.visible;
  const content = chronicleEntries(pool, candidates.limit, candidates.marksOf);
  const json = JSON.stringify(content);
  return {
    name: "search_events",
    content,
    summary: `${content.length} events found`,
    tokensUsed: countTokens(json),
  };
}

/** search_events の基準の project。scope があればそれ、無ければ今の tree store。 */
function chronicleProjectId(scope?: ChatTurnToolScope): string | null {
  return scope ? scope.projectId || null : useTreeStore.getState().projectId;
}

/** search_events の基準の Scene。scope が無ければ読んだ時点の tree store を使う。 */
function chronicleSceneId(
  scope?: ChatTurnToolScope,
  turnSceneId?: string | null,
): string {
  return turnSceneId !== undefined
    ? (turnSceneId ?? "")
    : scope
      ? (scope.currentSceneId ?? "")
      : (useTreeStore.getState().activeSceneId ?? "");
}

/**
 * turn の累積の文字数上限（DR-CHATIR-S1-38）は合計で守る：先頭から、残りの枠に収まる item
 * だけを残す。item はあったのに 1 件も収まらなければ `turn-limit`。
 */
function withinTurnChars(
  status: ChatIrOutcomeShape["status"],
  items: ChatIrOutcomeShape["items"],
  usedChars: number,
): ChatIrOutcomeShape {
  if (!items || items.length === 0) return { status, items };
  let left = CHAT_IR_MAX_CHARS_PER_TURN - usedChars;
  const kept: NonNullable<ChatIrOutcomeShape["items"]>[number][] = [];
  for (const item of items) {
    const chars = JSON.stringify(item).length;
    if (chars > left) break;
    kept.push(item);
    left -= chars;
  }
  return kept.length > 0 ? { status, items: kept } : { status: "turn-limit" };
}

/** The renderer's own refusals before the IPC: not a call of Native, not counted. */
const CHAT_IR_PREFLIGHT_STATUSES: ReadonlySet<string> = new Set([
  "no-current-scene",
  "query-invalid",
  "no-workspace",
]);

/**
 * search_events に承認済みの IR を合流する版（main agent の `EXECUTORS` だけ。
 * chat IR S1-B・S1-A2b、定数が true で IR の capability がある呼び手のときだけ）。
 *
 * 順は直列：年表の候補（IR の位置 filter、`slice` の前）→ 事前判定 → turn の累積上限 →
 * Native を 1 回（候補の eventId を渡す）→ assertCurrent → 除外 → 切り → cap と統合 →
 * noteUsedIds → content（B-T13）。IR の失敗は tool の失敗にせず、status を content に載せる。
 * IR の capability が無い呼び手（sub-agent など）は共有の `searchEvents`（今の配列）。
 *
 * 年表から除くもの（DR-CHATIR-S1-44・45）：
 * - Native が除外の配列を返したとき：本来の (4)。配列の event を `slice` の前に除き、後ろの候補で補う。
 * - 配列が無く、model が起こせる不明（事前判定の `cap-exceeded`・呼ぶ前の `turn-limit`・
 *   `query-invalid`・Native の `ledger-full`）のとき：Native の答えの代わりに、secret の event に
 *   近似の規則を同じ位置で掛ける。`ledger-full` は、Native の ledger（4096 件、追い出し無し）を
 *   model が query を変え続けて満たせるので、満ちた後は process の終わりまで続く（T20）。
 * - それ以外の失敗（一時的・構造的）：何も除かない（今の年表のまま。U-a）。
 */
async function searchEventsWithIr(
  params: Record<string, unknown>,
  _requestId?: string,
  _authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<Omit<ToolResult, "toolCallId">> {
  const ir = context?.ir;
  if (!CHAT_AGENT_IR_ENABLED || !ir) {
    return searchEvents(params, context);
  }
  const candidates = await chronicleCandidates(
    params,
    context.scope,
    context.currentSceneId,
  );
  // 空の query・project 無しは、年表の側の応答（空の配列）のまま返す。
  if (candidates.kind === "empty") return candidates.result;
  const { query, projectId, currentSceneId, visible, marksOf } = candidates;
  // 0 < limit < 1 の小数は年表では 0 件になるが、IR には 1 件分の枠を残す（空の available を避ける）。
  const yearLimit = candidates.limit;
  const limit = Math.max(1, yearLimit);
  const withoutApproximation = chronicleEntries(visible, yearLimit, marksOf);
  const approximated = () =>
    chronicleEntries(
      visible.filter(candidates.passesApproximation),
      yearLimit,
      marksOf,
    );
  const rest = { tokenCap: ir.tokenCap, countTokens };

  let fitted: ChatIrToolContentResult<ChronicleSearchEntry>;
  // 暫定の年表（近似の前）で測る。近似後の年表が大きくなる場合もある。Native を呼ばない場合も
  // 近似は適用し、失うのは Native の 1 回（回数と ledger の枠）だけ。
  if (precheckChatIrContent({ events: withoutApproximation, ...rest })) {
    // 呼ばなければ (4) は掛からないので、model が起こせる不明として近似の規則に進む。
    fitted = capExceededResult(approximated(), ir.tokenCap, countTokens, false);
  } else {
    let outcome: ChatIrOutcomeShape;
    let events: readonly ChronicleSearchEntry[];
    let eventIds: Readonly<Record<string, string>> = {};
    if (
      ir.counter.calls >= CHAT_IR_MAX_CALLS_PER_TURN ||
      ir.counter.chars >= CHAT_IR_MAX_CHARS_PER_TURN
    ) {
      outcome = { status: "turn-limit" };
      events = approximated();
    } else {
      // 定数の枝の中でだけ wrapper を読む（false の間は bundle に入らない）。
      const { selectChatAgentIr } = await import("@/lib/chatIr");
      const answer = await selectChatAgentIr({
        query,
        projectId,
        expectedWorkspacePath: ir.workspacePath ?? "",
        currentSceneId,
        // IR の位置 filter 後の年表の候補だけ。
        chronicleEventIds: chronicleCandidateIds(visible),
      });
      if (
        !(
          answer.kind === "not-answered" &&
          CHAT_IR_PREFLIGHT_STATUSES.has(answer.status)
        )
      ) {
        ir.counter.calls += 1;
      }
      // project／workspace が turn のものでなくなっていれば、item を返さず tool を失敗にする。
      ir.assertCurrent();
      const excluded =
        answer.kind === "answered" ? answer.excludedEventIds : null;
      if (answer.kind === "answered") {
        eventIds = answer.eventIds;
        outcome = withinTurnChars(
          answer.status,
          answer.items,
          ir.counter.chars,
        );
      } else {
        outcome = { status: answer.status };
      }
      if (excluded !== null) {
        // 本来の (4)。Native が答えたので、turn の文字数の枠で 0 件になったときも配列は手元にある。
        const gone = new Set(excluded);
        events = chronicleEntries(
          visible.filter((hit) => !gone.has(hit.eventId)),
          yearLimit,
          marksOf,
        );
      } else if (
        answer.status === "query-invalid" ||
        answer.status === "ledger-full"
      ) {
        // 除外を返さなかった、model が起こせる不明（DR-CHATIR-S1-45）：renderer の検査か Native が
        // query を拒んだ（query-invalid）、または model が query を変え続けて Native の ledger を
        // 満たした（ledger-full。item の digest は query に依る score を含む。T20）。
        events = approximated();
      } else {
        // 一時的・構造的な失敗：(4) も近似の規則も掛けない。
        events = withoutApproximation;
      }
    }
    const byRevision = new Map(Object.entries(eventIds));
    fitted = fitChatIrContent({
      outcome,
      limit,
      events,
      ...rest,
      merge: {
        eventIdOfItem: (item) => byRevision.get(item.revisionId),
        eventIdOfEvent: (event) => event.eventId,
      },
    });
  }

  const { items } = fitted;
  if (items.length > 0) {
    ir.counter.chars += items.reduce(
      (sum, item) => sum + JSON.stringify(item).length,
      0,
    );
    ir.noteUsedIds(
      params,
      items.map((item) => item.revisionId),
      // model が見たものだけ：統合した item の event（重複は 1 つ）。
      [...new Set(Object.values(fitted.eventIds))],
    );
  }
  const json = JSON.stringify(fitted.content);
  return {
    name: "search_events",
    content: fitted.content,
    // 件数だけ。status・本文・題は入れない（契約 §3.5）。
    summary: `manuscript ${items.length}, chronicle ${fitted.content.events.length}`,
    tokensUsed: countTokens(json),
  };
}

// ---------------------------------------------------------------------------
// Mutating executors (knowledgeWrite policy gated)
// ---------------------------------------------------------------------------

function optionalMarkdownBody(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error("content must be a Markdown string");
  }
  return agentMarkdownToProseMirrorJson(value);
}

function isCurrentToolOwner(
  owner: MutationAuthority,
  loadedProjectId?: string | null,
): boolean {
  return (
    isCurrentMutationAuthority(owner) &&
    (loadedProjectId === undefined || getLoadedProjectId() === loadedProjectId)
  );
}

function isCurrentCodexOwner(
  owner?: MutationAuthority,
): owner is MutationAuthority {
  return (
    !!owner?.projectId.trim() &&
    !!owner.workspacePath?.trim() &&
    owner.workspaceOpenRevision !== null &&
    Number.isSafeInteger(owner.workspaceOpenRevision) &&
    owner.workspaceOpenRevision >= 0 &&
    isCurrentToolOwner(owner, owner.projectId)
  );
}

async function confirmCodexWrite(
  id: string,
  commit: CodexWriteCommit,
  owner?: MutationAuthority,
): Promise<string> {
  if (
    !isCurrentCodexOwner(owner) ||
    commit.entityId !== id ||
    !Number.isSafeInteger(commit.version) ||
    commit.version <= 0
  ) {
    throw new Error(i18next.t("common.error"));
  }
  // Read after the writer releases its fence. Missing (0) and rejection cannot confirm a commit.
  const version = await getCodexEntryVersion(owner.projectId, id).catch(
    () => 0,
  );
  if (version !== commit.version || !isCurrentCodexOwner(owner)) {
    throw new Error(i18next.t("common.error"));
  }
  return id;
}

function codexWriteFailure(
  name: "create_codex_entry" | "update_codex_entry",
  e: unknown,
  recordReceipt: boolean,
): Omit<ToolResult, "toolCallId"> {
  const error = recordReceipt
    ? i18next.t("common.error")
    : e instanceof Error
      ? e.message
      : String(e);
  return {
    name,
    content: null,
    // summary も checkpoint に保存されるため、記録時は画面専用の理由を使わない。
    summary: recordReceipt ? error : toolFailureScreenText(e, error),
    tokensUsed: 0,
    error,
  };
}

function turnGuardFor(context?: ChatToolRunContext) {
  return context?.shouldAbort && context.assertCurrent
    ? { shouldAbort: context.shouldAbort, assertCurrent: context.assertCurrent }
    : undefined;
}

async function createCodexEntryTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
  owner?: MutationAuthority,
): Promise<Omit<ToolResult, "toolCallId">> {
  const type = String(params["type"] ?? "").trim();
  const name = String(params["name"] ?? "").trim();
  const inputError =
    agentWriteInputError("create_codex_entry", params) ??
    legacyWriteOmissionError("create_codex_entry", params);
  if (inputError) {
    return {
      name: "create_codex_entry",
      content: null,
      summary: inputError,
      tokensUsed: 0,
      error: inputError,
    };
  }
  const recordReceipt = context?.includeSourceBasis === true;
  try {
    const normalized = normalizeMastraAgentWriteInput(
      "create_codex_entry",
      params,
    );
    if (!requestId) {
      throw new Error("create_codex_entry request identity is missing");
    }
    const turnGuard = turnGuardFor(context);
    const result = await agentCreateCodexEntry(
      {
        requestId,
        type,
        name,
        summary: params["summary"] ? String(params["summary"]) : undefined,
        content:
          params["content"] === null
            ? undefined
            : (normalized["content"] as string | undefined),
        aliases: normalized["aliases"] as string | undefined,
        parentId: params["parentId"] ? String(params["parentId"]) : undefined,
      },
      authorization?.chatMessageId,
      {
        ...(authorization
          ? {
              agentAuthorityCapability: authorization.capability,
              chatMessageId: authorization.chatMessageId,
              toolCallId: authorization.toolCallId,
              executionId: authorization.executionId,
              mainOwnedProvenanceId: authorization.mainOwnedProvenanceId,
            }
          : {}),
        sceneId: turnSceneId(context),
        ...(turnGuard && { turnGuard }),
      },
      recordReceipt,
    );
    let content: { id: string; name: string; type: string };
    const recorded = "entityId" in result;
    if (recorded) {
      const id = await confirmCodexWrite(
        `codex-entry:${requestId}`,
        result,
        owner,
      );
      content = { id, name, type };
    } else {
      content = { id: result.id, name: result.name, type: result.type };
    }
    const json = JSON.stringify(content);
    return {
      name: "create_codex_entry",
      content,
      summary: `Created codex entry '${content.name}' (${content.type})`,
      tokensUsed: countTokens(json),
      ...(recorded ? { exposure: [] } : {}),
    };
  } catch (e) {
    return codexWriteFailure("create_codex_entry", e, recordReceipt);
  } finally {
    // DB 書込成功後に store 再ロード等で throw しても stale 化しないよう finally で破棄。
    invalidateChronicleToolCache();
  }
}

async function updateCodexEntryTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
  owner?: MutationAuthority,
): Promise<Omit<ToolResult, "toolCallId">> {
  const id = String(params["id"] ?? "").trim();
  if (!id) {
    return {
      name: "update_codex_entry",
      content: null,
      summary: "id is required",
      tokensUsed: 0,
      error: "id is required",
    };
  }
  const inputError = agentWriteInputError("update_codex_entry", params);
  if (inputError) {
    return {
      name: "update_codex_entry",
      content: null,
      summary: inputError,
      tokensUsed: 0,
      error: inputError,
    };
  }
  const recordReceipt = context?.includeSourceBasis === true;
  try {
    const normalized = normalizeMastraAgentWriteInput(
      "update_codex_entry",
      params,
    );
    if (!isCurrentCodexOwner(owner)) throw new Error("Entry not found");
    const baseVersion = await getCodexEntryVersion(owner.projectId, id).catch(
      () => null,
    );
    const resolved =
      baseVersion !== null &&
      isCurrentCodexOwner(owner) &&
      (await canResolveCodexEntry(
        owner.projectId,
        turnSceneId(context),
        id,
      ).catch(() => false));
    if (!resolved || !isCurrentCodexOwner(owner)) {
      throw new Error("Entry not found");
    }
    const turnGuard = turnGuardFor(context);
    const entry = await agentUpdateCodexEntry(
      {
        requestId,
        entryId: id,
        name: params["name"] !== undefined ? String(params["name"]) : undefined,
        summary:
          params["summary"] !== undefined
            ? String(params["summary"])
            : undefined,
        content:
          params["content"] !== undefined
            ? params["content"] === null
              ? undefined
              : (normalized["content"] as string)
            : undefined,
        aliases: normalized["aliases"] as string | undefined,
      },
      authorization?.chatMessageId,
      {
        baseVersion,
        writeOpts: {
          ...(authorization
            ? {
                agentAuthorityCapability: authorization.capability,
                chatMessageId: authorization.chatMessageId,
                toolCallId: authorization.toolCallId,
                executionId: authorization.executionId,
                mainOwnedProvenanceId: authorization.mainOwnedProvenanceId,
              }
            : {}),
          sceneId: turnSceneId(context),
          ...(turnGuard && { turnGuard }),
        },
      },
      recordReceipt,
    );
    const recorded = "entityId" in entry;
    const content = recorded
      ? { id: await confirmCodexWrite(id, entry, owner) }
      : { id: entry.id, name: entry.name, type: entry.type };
    return {
      name: "update_codex_entry",
      content,
      summary: recorded
        ? `Updated codex entry ${id}`
        : `Updated codex entry '${entry.name}'`,
      tokensUsed: countTokens(JSON.stringify(content)),
      ...(recorded ? { exposure: [] } : {}),
    };
  } catch (e) {
    return codexWriteFailure("update_codex_entry", e, recordReceipt);
  } finally {
    invalidateChronicleToolCache();
  }
}

// ---------------------------------------------------------------------------
// Dispatch map
// ---------------------------------------------------------------------------

type Executor = (
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
  owner?: MutationAuthority,
) => Promise<Omit<ToolResult, "toolCallId">>;

// ---------------------------------------------------------------------------
// 共有 core の read tool（MP-4b PR-4。B1・B2 の 7 本、PR-5a で B3 の search_scenes・search_snippets、PR-5b で B4 の list_open_foreshadows・get_foreshadow_detail）
// ---------------------------------------------------------------------------

/**
 * renderer の ports。getter は呼出しの時点で live な値を返す（store・`db`・本文の
 * barrier 付き読取り）。import は arrow の中で読む：tool の実行時に束縛を引くので、
 * 試験の `vi.mock`（`@/db/client` の chain、`@/features/tree/api` の部分 mock、
 * `useTreeStore` の差し替え）が今までどおり効く。本文は renderer の
 * `loadSceneContent(s)`（未着の書込みを待ってから SELECT する）のまま。
 */
const READ_PORTS: Pick<
  CoreReadContext,
  "getDb" | "body" | "native" | "countTokens"
> = {
  getDb: () => db,
  body: {
    barrier: "pending-writes-awaited",
    readSceneBody: (sceneId) => loadSceneContent(sceneId),
    readSceneWithVersion: async (sceneId) => {
      await awaitPendingSceneContentWrite(sceneId);
      const row = await getNode(sceneId);
      return row && { ...row, content: row.content ?? "" };
    },
    // 一括読みの失敗は空の Map に握る（移す前の `loadSceneContents(...).catch(...)` と同じ。
    // get_thread_scenes は空の excerpt で成功する）。握るのは legacy の port の側で、
    // core は port の error をそのまま伝える（DR-MP4-32b。main の port は握らない）。
    readSceneBodies: (sceneIds) =>
      loadSceneContents([...sceneIds]).catch(() => new Map<string, string>()),
  },
  // fts は args を加工せずそのまま渡す（command・引数・scope・limit は core が決める）。
  // invoke は arrow の中で読むので、試験の `vi.mock("@/lib/tauri")` が効く。
  // foreshadow の ports は wire を返すだけ（組み立ては core）。arrow の中で読むことで試験の mock が効く。
  native: {
    fts: (args) => invoke("fts_search", args),
    foreshadowOpen: async ({ projectId }) => {
      const wire = await readOpenForeshadowWire(projectId);
      if (isElectron()) return wire;
      // ブラウザーでは、一覧の取得中に消えた伏線も結果から除く。
      const visible = await readAiVisibleForeshadowIds(db, projectId);
      const { foreshadows, setups } = wire as {
        foreshadows: { id: string }[];
        setups: unknown[];
      };
      return {
        foreshadows: foreshadows.filter((f) => visible.has(f.id)),
        setups,
      };
    },
    foreshadowListWithLabels: (args) =>
      readForeshadowListWithLabelsWire(args.projectId),
  },
  countTokens: (text) => countTokens(text),
};

function visibleCodexNamesForScene(
  getTreeState: CoreReadContext["getTreeState"],
): NonNullable<CoreReadContext["visibleCodexNames"]> {
  return async (projectId, ids) => {
    const sceneId = getTreeState().activeSceneId?.trim() || null;
    try {
      const rows = await getSharedCodexNameRows(projectId);
      return visibleMentionNames(ids, rows, projectId, [sceneId]);
    } catch {
      return new Map();
    }
  };
}

function coreReadsForScene(currentSceneId?: string | null) {
  const getTreeState = () => {
    const tree = useTreeStore.getState();
    return currentSceneId === undefined
      ? tree
      : { ...tree, activeSceneId: currentSceneId };
  };
  return createReadExecutors({
    ...READ_PORTS,
    getTreeState,
    visibleCodexNames: visibleCodexNamesForScene(getTreeState),
  });
}

const CORE_READ_EXECUTORS = coreReadsForScene();

/**
 * project が無いときの結果（core は projectId を必須にして throw する。DR-MP4-3）。
 * 引数の検査は core が先に行い、project の検査はその次なので、順序は移す前のまま。
 * content は毎回新しく作る（呼び手が書き換えても次の結果に漏れない）。
 */
const LEGACY_NO_PROJECT_CONTENT: Record<CoreReadToolName, () => unknown> = {
  list_chapters: () => [],
  get_chapter_summaries: () => [],
  get_scene_timeline_neighbors: () => ({
    previous: [],
    next: [],
    currentSceneStoryTimeLabel: null,
  }),
  // 他の list_* ツールと揃えて空配列を返す（null だと「列挙失敗」に見える）。
  list_plot_threads: () => [],
  get_thread_scenes: () => null,
  get_scene: () => null,
  search_scenes: () => [],
  search_snippets: () => [],
  list_open_foreshadows: () => [],
  get_foreshadow_detail: () => null,
};

function coreReadExecutor(name: CoreReadToolName): Executor {
  return async (params, _requestId, _authorization, context) => {
    const sceneId = turnSceneId(context);
    const run = (
      sceneId === undefined ? CORE_READ_EXECUTORS : coreReadsForScene(sceneId)
    )[name];
    try {
      // 版を返さない tool の executor は、2 つ目の引数を受けない。
      return await run(params, context?.includeSourceBasis);
    } catch (e) {
      if (e instanceof CoreProjectRequiredError) {
        return {
          name,
          content: LEGACY_NO_PROJECT_CONTENT[name](),
          summary: "No active project",
          tokensUsed: 0,
        };
      }
      throw e;
    }
  };
}

// ---------------------------------------------------------------------------
// Codex の可視性判定を通る read tools。本体は共有 core、renderer の ports は `codexReadContext.ts`。
// ---------------------------------------------------------------------------

/** scope が無いときの Codex read（load 時に 1 度作る。作るだけでは何も読まない）。 */
const CORE_CODEX_EXECUTORS = createCodexReadExecutors(
  LEGACY_CODEX_READ_CONTEXT,
);
const CORE_CODEX_ENTRY_EXECUTORS = createCodexEntryExecutors({
  ...LEGACY_CODEX_ENTRY_CONTEXT,
  visibleCodexNames: visibleCodexNamesForScene(
    LEGACY_CODEX_ENTRY_CONTEXT.getTreeState,
  ),
});

/**
 * project が無いときの結果の content（core は projectId を必須にして throw する。DR-MP4-3）。
 * 引数の検査は core が先に行い、project の検査はその次なので、順序は移す前のまま。
 */
const CODEX_NO_PROJECT_CONTENT: Record<CodexReadToolName, () => unknown> = {
  search_codex: () => [],
  list_codex_by_type: () => [],
  list_codex_tags: () => [],
  search_codex_by_tags: () => [],
  find_related_entries: () => [],
};

/**
 * Codex read の executor。turn scene があればその値にした ctx を呼出しごとに作る
 * （作るだけでは何も読まない）。projectId は今までどおり store から読む。
 * null・空・空白だけの scene は core が「場面を解決できない」として同じに扱う。
 */
function codexReadExecutor(name: CodexReadToolName): Executor {
  return async (params, _requestId, _authorization, context) => {
    const currentSceneId = turnSceneId(context);
    const run = (
      currentSceneId !== undefined
        ? createCodexReadExecutors({
            ...LEGACY_CODEX_READ_CONTEXT,
            getTreeState: () => ({
              ...useTreeStore.getState(),
              activeSceneId: currentSceneId,
            }),
          })
        : CORE_CODEX_EXECUTORS
    )[name];
    try {
      return await run(
        params,
        context?.includeSourceBasis,
        context?.includeSourceBasis,
      );
    } catch (e) {
      if (e instanceof CoreProjectRequiredError) {
        return {
          name,
          content: CODEX_NO_PROJECT_CONTENT[name](),
          summary: "No active project",
          tokensUsed: 0,
        };
      }
      throw e;
    }
  };
}

/** `get_codex_entry` は回の場面と store の作品を項目の読取 context に渡す。 */
function codexEntryExecutor(): Executor {
  return async (params, _requestId, _authorization, context) => {
    const ctx = codexEntryContext(turnSceneId(context));
    const run = (
      ctx === LEGACY_CODEX_ENTRY_CONTEXT
        ? CORE_CODEX_ENTRY_EXECUTORS
        : createCodexEntryExecutors({
            ...ctx,
            visibleCodexNames: visibleCodexNamesForScene(ctx.getTreeState),
          })
    ).get_codex_entry;
    try {
      return await run(
        params,
        context?.includeSourceBasis,
        context?.includeSourceBasis,
      );
    } catch (e) {
      if (e instanceof CoreProjectRequiredError) {
        return {
          name: "get_codex_entry",
          content: null,
          summary: "No active project",
          tokensUsed: 0,
        };
      }
      throw e;
    }
  };
}

function displayScope(context?: ChatToolRunContext) {
  const scene = turnSceneId(context);
  return {
    projectId: context?.scope?.projectId ?? getLoadedProjectId(),
    currentSceneId:
      scene === undefined ? useTreeStore.getState().activeSceneId : scene,
  };
}

function turnSceneId(
  context?: ChatToolRunContext | ChatReadOnlyToolRunContext,
): string | null | undefined {
  return context?.currentSceneId !== undefined
    ? context.currentSceneId
    : context?.scope?.currentSceneId;
}

/**
 * ツール名 → executor の dispatch マップ。
 *
 * 契約（security review F-2）: **ここに載る executor は全て read-only でなければ
 * ならない**。本文・DB を変更する mutating tool を追加する場合は、必ず次の 3 点を
 * 同時に満たすこと:
 *   1. `toolExecutors.test.ts` の read-only allowlist テストを更新する
 *      （allowlist を更新しないとテストが落ちるので、追加が意識的になる）。
 *   2. `agentLoop.ts` の declaredToolNames ゲートにより、その mutating tool が
 *      宣言されたターンでのみ発火することを確認する。
 *   3. AiPolicy bodyWrite ゲート（[[grimodex-bodywrite-chat-suppression]]）と連動させ、
 *      bodyWrite=off のとき呼ばれない／無効化されることを保証する。
 *
 * `ask_user` は意図的にここに含めない（mutating ではなく、chatStore の
 * guardedExecuteTool が UI 往復として横取りする）。
 */
/** Read-only tools — frozen allowlist (security review F-2). */
export const READ_ONLY_EXECUTORS: Record<string, Executor> = {
  search_codex: codexReadExecutor("search_codex"),
  list_codex_by_type: codexReadExecutor("list_codex_by_type"),
  get_codex_entry: codexEntryExecutor(),
  list_codex_tags: codexReadExecutor("list_codex_tags"),
  search_codex_by_tags: codexReadExecutor("search_codex_by_tags"),
  find_related_entries: codexReadExecutor("find_related_entries"),
  list_chapters: coreReadExecutor("list_chapters"),
  get_scene: coreReadExecutor("get_scene"),
  search_scenes: coreReadExecutor("search_scenes"),
  search_snippets: coreReadExecutor("search_snippets"),
  get_chapter_summaries: coreReadExecutor("get_chapter_summaries"),
  list_open_foreshadows: coreReadExecutor("list_open_foreshadows"),
  get_foreshadow_detail: coreReadExecutor("get_foreshadow_detail"),
  get_scene_timeline_neighbors: coreReadExecutor(
    "get_scene_timeline_neighbors",
  ),
  list_plot_threads: coreReadExecutor("list_plot_threads"),
  get_thread_scenes: coreReadExecutor("get_thread_scenes"),
  list_events: listEventsTool,
  get_event_detail: getEventDetailTool,
  get_character_timeline: getCharacterTimelineTool,
  get_chronicle_state: getChronicleStateTool,
  search_events: (params, _requestId, _authorization, context) =>
    searchEvents(params, context),
  // アプリの使い方ヘルプ。実装（ヘルプ文書・locale の展開）は初回の呼び出しで読む。
  get_app_help_index: async (params) =>
    (await import("./appHelpTools")).getAppHelpIndexTool(params),
  get_app_help: async (params) =>
    (await import("./appHelpTools")).getAppHelpTool(params),
  get_ui_state: async () => (await import("./appHelpTools")).getUiStateTool(),
};
Object.freeze(READ_ONLY_EXECUTORS);

async function createSnippetTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<Omit<ToolResult, "toolCallId">> {
  const title = String(params["title"] ?? "").trim();
  const inputError = agentWriteInputError("create_snippet", params);
  if (inputError) {
    return {
      name: "create_snippet",
      content: null,
      summary: inputError,
      tokensUsed: 0,
      error: inputError,
    };
  }
  try {
    if (!requestId) {
      throw new Error("create_snippet request identity is missing");
    }
    const turnGuard = turnGuardFor(context);
    const snippet = await agentCreateSnippet(
      {
        requestId,
        title,
        content: optionalMarkdownBody(params["content"]),
        sceneId: params["sceneId"] ? String(params["sceneId"]) : undefined,
      },
      authorization?.chatMessageId,
      authorization
        ? {
            agentAuthorityCapability: authorization.capability,
            chatMessageId: authorization.chatMessageId,
            toolCallId: authorization.toolCallId,
            executionId: authorization.executionId,
            mainOwnedProvenanceId: authorization.mainOwnedProvenanceId,
          }
        : undefined,
      ...(turnGuard ? [turnGuard] : []),
    );
    const content = { id: snippet.id, title: snippet.title };
    const json = JSON.stringify(content);
    return {
      name: "create_snippet",
      content,
      summary: `Created snippet '${snippet.title}'`,
      tokensUsed: countTokens(json),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      name: "create_snippet",
      content: null,
      summary: toolFailureScreenText(e, msg),
      tokensUsed: 0,
      error: msg,
    };
  }
}

async function applyAiTreePlanTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<Omit<ToolResult, "toolCallId">> {
  const kind = params["kind"];
  const ops = params["ops"];
  if (kind !== "scaffold" && kind !== "reorganize") {
    return {
      name: "apply_ai_tree_plan",
      content: null,
      summary: "kind must be scaffold or reorganize",
      tokensUsed: 0,
      error: "invalid kind",
    };
  }
  if (!Array.isArray(ops)) {
    return {
      name: "apply_ai_tree_plan",
      content: null,
      summary: "ops must be an array",
      tokensUsed: 0,
      error: "invalid ops",
    };
  }
  try {
    const plan = { kind, ops } as AiTreePlan;
    const turnGuard = turnGuardFor(context);
    const result = await agentApplyTreePlan(plan, {
      ...(turnGuard && { turnGuard }),
      requestId,
      agentAuthorityCapability: authorization?.capability,
      chatMessageId: authorization?.chatMessageId,
      toolCallId: authorization?.toolCallId,
      executionId: authorization?.executionId,
      mainOwnedProvenanceId: authorization?.mainOwnedProvenanceId,
    });
    const content = result;
    const json = JSON.stringify(content);
    return {
      name: "apply_ai_tree_plan",
      content,
      summary: `Applied tree plan: ${result.createdIds.length} created, ${result.movedIds.length} moved, ${result.renamedIds.length} renamed`,
      tokensUsed: countTokens(json),
    };
  } catch (e) {
    // 待つ間の切替で断った error は文を持たない。受け手は文の有無で失敗を見分ける。
    const msg =
      (e instanceof Error ? e.message : String(e)) ||
      "agent tool mutation authority changed";
    return {
      name: "apply_ai_tree_plan",
      content: null,
      summary: toolFailureScreenText(e, msg),
      tokensUsed: 0,
      error: msg,
    };
  } finally {
    // tree 変更は readingOrder / scene 可視性判定に効くため共有キャッシュを破棄。
    invalidateChronicleToolCache();
  }
}

async function proposeSceneBodyTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
): Promise<Omit<ToolResult, "toolCallId">> {
  const sceneId = String(params["sceneId"] ?? "").trim();
  const text = String(params["text"] ?? "").trim();
  if (!sceneId || !text) {
    return {
      name: "propose_scene_body",
      content: null,
      summary: "sceneId and text are required",
      tokensUsed: 0,
      error: "sceneId and text are required",
    };
  }
  const rawMode = params["mode"];
  const mode = rawMode === "insert" ? "insert" : "append";
  const useAdmission = PROSE_ADMISSION_ENABLED;
  try {
    const result = await agentProposeSceneBody({
      requestId,
      sceneId,
      text,
      mode,
      agentAuthorityCapability: authorization?.capability,
      chatMessageId: authorization?.chatMessageId,
      toolCallId: authorization?.toolCallId,
      executionId: authorization?.executionId,
      mainOwnedProvenanceId: authorization?.mainOwnedProvenanceId,
    });
    if (!useAdmission) {
      useProseStagingStore.getState().enqueueArrival({
        stagingId: result.stagingId,
        sceneId: result.sceneId,
        text,
        mode,
      });
    }
    const content = {
      stagingId: result.stagingId,
      sceneId: result.sceneId,
      status: result.status,
    };
    const json = JSON.stringify(content);
    return {
      name: "propose_scene_body",
      content,
      summary: `Proposed body prose for scene (${mode}); awaiting user accept/reject`,
      tokensUsed: countTokens(json),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      name: "propose_scene_body",
      content: null,
      summary: toolFailureScreenText(e, msg),
      tokensUsed: 0,
      error: msg,
    };
  }
}

async function createForeshadowTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<Omit<ToolResult, "toolCallId">> {
  if (Object.hasOwn(params, "secret") && params["secret"] !== false) {
    return {
      name: "create_foreshadow",
      content: null,
      summary: UNSUPPORTED_FORESHADOW_SECRET_ERROR,
      tokensUsed: 0,
      error: UNSUPPORTED_FORESHADOW_SECRET_ERROR,
    };
  }
  const title = String(params["title"] ?? "").trim();
  const inputError = agentWriteInputError("create_foreshadow", params);
  if (inputError) {
    return {
      name: "create_foreshadow",
      content: null,
      summary: inputError,
      tokensUsed: 0,
      error: inputError,
    };
  }
  try {
    if (!requestId) {
      throw new Error("create_foreshadow request identity is missing");
    }
    const input = {
      requestId,
      foreshadowId: authorization?.expectedEntityId,
      title,
      intent: params["intent"] ? String(params["intent"]) : undefined,
      notes: params["notes"] ? String(params["notes"]) : undefined,
      loadBearing: params["loadBearing"]
        ? (String(params["loadBearing"]) as AgentForeshadowLoadBearing)
        : undefined,
      secret: false,
    };
    const item = await agentCreateForeshadow(
      input,
      ...foreshadowOptions(authorization, context),
    );
    const content = { id: item.id, title: item.title };
    const json = JSON.stringify(content);
    return {
      name: "create_foreshadow",
      content,
      summary: `Created foreshadow '${item.title}'`,
      tokensUsed: countTokens(json),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      name: "create_foreshadow",
      content: null,
      summary: toolFailureScreenText(e, msg),
      tokensUsed: 0,
      error: msg,
    };
  }
}

function foreshadowOptions(
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
): [
  authority?: AgentAuthorityWriteOptions,
  turnGuard?: ReturnType<typeof turnGuardFor>,
] {
  const turnGuard = turnGuardFor(context);
  const authority = authorization
    ? {
        agentAuthorityCapability: authorization.capability,
        chatMessageId: authorization.chatMessageId,
        toolCallId: authorization.toolCallId,
        executionId: authorization.executionId,
        mainOwnedProvenanceId: authorization.mainOwnedProvenanceId,
      }
    : undefined;
  if (turnGuard) return [authority, turnGuard];
  return authority ? [authority] : [];
}

async function updateForeshadowTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
  owner?: MutationAuthority,
): Promise<Omit<ToolResult, "toolCallId">> {
  if (Object.hasOwn(params, "secret")) {
    return {
      name: "update_foreshadow",
      content: null,
      summary: UNSUPPORTED_FORESHADOW_SECRET_ERROR,
      tokensUsed: 0,
      error: UNSUPPORTED_FORESHADOW_SECRET_ERROR,
    };
  }
  const id = String(
    normalizeMastraAgentWriteInput("update_foreshadow", params)[
      "foreshadowId"
    ] ?? "",
  ).trim();
  if (!id) {
    return {
      name: "update_foreshadow",
      content: null,
      summary: "id is required",
      tokensUsed: 0,
      error: "id is required",
    };
  }
  const inputError = agentWriteInputError("update_foreshadow", params);
  if (inputError) {
    return {
      name: "update_foreshadow",
      content: null,
      summary: inputError,
      tokensUsed: 0,
      error: inputError,
    };
  }
  const baseVersion = params["baseVersion"];
  if (
    typeof baseVersion !== "number" ||
    !Number.isSafeInteger(baseVersion) ||
    baseVersion < 0
  ) {
    return {
      name: "update_foreshadow",
      content: null,
      summary: "baseVersion is required and must be a non-negative integer",
      tokensUsed: 0,
      error: "baseVersion is required and must be a non-negative integer",
    };
  }
  try {
    if (!requestId || !owner) {
      throw new Error("update_foreshadow request identity is missing");
    }
    const isVisible = async () =>
      (await readAiVisibleForeshadowIds(db, owner.projectId, id)).has(id);
    const visible = await isVisible().catch(() => {
      throw new Error(i18next.t("aiVisibility.unconfirmed"));
    });
    if (!visible || !isCurrentToolOwner(owner)) {
      throw new Error("foreshadow not found in project");
    }
    const input = {
      requestId,
      foreshadowId: id,
      baseVersion,
      title:
        params["title"] !== undefined ? String(params["title"]) : undefined,
      intent:
        params["intent"] !== undefined ? String(params["intent"]) : undefined,
      notes:
        params["notes"] !== undefined ? String(params["notes"]) : undefined,
      loadBearing:
        params["loadBearing"] !== undefined
          ? (String(params["loadBearing"]) as AgentForeshadowLoadBearing)
          : undefined,
      payoffConfirmed:
        typeof params["payoffConfirmed"] === "boolean"
          ? params["payoffConfirmed"]
          : undefined,
      abandoned:
        typeof params["abandoned"] === "boolean"
          ? params["abandoned"]
          : undefined,
    };
    const item = await agentUpdateForeshadow(
      input,
      ...foreshadowOptions(authorization, context),
    );
    // 読み直し中に除外された場合も、確定した更新は入力の欄だけで返す。
    const state =
      item.id === id &&
      isCurrentToolOwner(owner) &&
      (await isVisible().catch(() => false)) &&
      isCurrentToolOwner(owner)
        ? item
        : input;
    const content = {
      id: item.id,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(state.payoffConfirmed !== undefined
        ? { payoffConfirmed: state.payoffConfirmed }
        : {}),
      ...(state.abandoned !== undefined ? { abandoned: state.abandoned } : {}),
    };
    const json = JSON.stringify(content);
    return {
      name: "update_foreshadow",
      content,
      summary: `Updated foreshadow '${input.title ?? item.id}'`,
      tokensUsed: countTokens(json),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      name: "update_foreshadow",
      content: null,
      summary: toolFailureScreenText(e, msg),
      tokensUsed: 0,
      error: msg,
    };
  }
}

/** Mutating tools — knowledgeWrite / structureWrite / bodyWrite gated per tool. */
const chronicleWrite = () => import("./chronicleWriteTools");

export const MUTATING_EXECUTORS: Record<string, Executor> = {
  create_codex_entry: createCodexEntryTool,
  update_codex_entry: updateCodexEntryTool,
  create_foreshadow: createForeshadowTool,
  update_foreshadow: updateForeshadowTool,
  create_snippet: createSnippetTool,
  apply_ai_tree_plan: applyAiTreePlanTool,
  propose_scene_body: proposeSceneBodyTool,
  // 年表の書く道具。実装は初回の呼び出しで読む（起動時の JS の予算）。
  create_event: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).createEventTool(
      params,
      requestId,
      authorization,
      context,
    ),
  update_event: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).updateEventTool(
      params,
      requestId,
      authorization,
      context,
    ),
  delete_event: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).deleteEventTool(
      params,
      requestId,
      authorization,
      context,
    ),
  stamp_scene_event: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).stampSceneEventTool(
      params,
      requestId,
      authorization,
      context,
    ),
  unstamp_scene_event: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).unstampSceneEventTool(
      params,
      requestId,
      authorization,
      context,
    ),
  set_event_participants: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).setEventParticipantsTool(
      params,
      requestId,
      authorization,
      context,
    ),
  add_event_relation: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).addEventRelationTool(
      params,
      requestId,
      authorization,
      context,
    ),
  remove_event_relation: async (params, requestId, authorization, context) =>
    (await chronicleWrite()).removeEventRelationTool(
      params,
      requestId,
      authorization,
      context,
    ),
  // アプリの UI 操作（view のみ）。実装（layout／tab の store）は初回の呼び出しで読む。
  run_app_command: async (params) =>
    (await import("./appUiTools")).runAppCommandTool(params),
  apply_layout_preset: async (params) =>
    (await import("./appUiTools")).applyLayoutPresetTool(params),
  show_figure: async (params, _requestId, _authorization, context) => {
    const scope = displayScope(context);
    return (await import("./chatFigureTools")).showFigureTool(params, scope);
  },
  show_page: async (params, _requestId, _authorization, context) => {
    const scope = displayScope(context);
    return (await import("./chatFigureTools")).showPageTool(params, scope);
  },
  // 設定変更の提案。設定は変えず、検証済みの提案を返す（適用は利用者のカードのクリック）。
  // 実装は初回の呼び出しまで読み込まない。DURABLE_MUTATION_TOOLS には入れない（DB を書かない）。
  propose_setting_change: async (params) =>
    (await import("./settingProposalTools")).proposeSettingChangeTool(params),
};
Object.freeze(MUTATING_EXECUTORS);

export const EXECUTORS: Record<string, Executor> = {
  ...READ_ONLY_EXECUTORS,
  ...MUTATING_EXECUTORS,
  // main agent の search_events だけ、承認済みの IR を合流する版で上書きする。
  // sub-agent の `executeReadOnlyTool` は READ_ONLY_EXECUTORS だけを見るので、IR は出ない。
  search_events: searchEventsWithIr,
};
// 実行時の mutation を封じる（read-only 不変条件の defense-in-depth）。
Object.freeze(EXECUTORS);

const DURABLE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  ...PROTECTED_TOOLS.keys(),
  "propose_scene_body",
]);

export { SOURCE_CHAT_MESSAGE_TOOLS } from "./sourceChatMessageTools";

async function toolMutationRequestId(
  input: AgentToolRequestIdInput,
): Promise<string> {
  const bytes = new TextEncoder().encode(agentToolRequestIdInput(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `agent-tool:${hex}`;
}

function executorError(
  name: string,
  toolCallId: string,
  e: unknown,
): ToolResult {
  if (READ_ONLY_EXECUTORS[name]) {
    return {
      toolCallId,
      name,
      content: null,
      tokensUsed: 0,
      // executor は停止の合図を受け取らないので、作品の切替えの静止の状態を見る。
      ...readFailureReply(name, e, {
        stopping: isWorkReplacingQuiescenceActive(),
      }),
    };
  }
  const msg = e instanceof Error ? e.message : String(e);
  return {
    toolCallId,
    name,
    content: null,
    summary: `Error: ${msg}`,
    tokensUsed: 0,
    error: msg,
  };
}

/** Execute a named tool and return a ToolResult (always succeeds — errors are wrapped). */
export async function executeTool(
  name: string,
  toolCallId: string,
  params: Record<string, unknown>,
  authorization?: AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolResult> {
  const executor = EXECUTORS[name];
  if (!executor) {
    const msg = `Unknown tool: ${name}`;
    return {
      toolCallId,
      name,
      content: null,
      summary: msg,
      tokensUsed: 0,
      error: msg,
    };
  }
  try {
    const denied = writeGrantFailure(name, toolCallId, params, authorization);
    if (denied) return denied;
    const boundAuthorization = authorization
      ? { ...authorization, toolCallId }
      : undefined;
    const mutationAuthority = DURABLE_MUTATION_TOOLS.has(name)
      ? captureMutationAuthority(getCurrentProjectId(), getCurrentProjectId)
      : null;
    // An unloaded project and the real default-project share the legacy write ID.
    const codexProjectId =
      name === "update_codex_entry" ||
      (name === "create_codex_entry" && context?.includeSourceBasis === true)
        ? getLoadedProjectId()
        : undefined;
    const requestId =
      mutationAuthority && authorization?.executionId
        ? await toolMutationRequestId({
            toolName: name,
            projectId: mutationAuthority.projectId,
            executionId: authorization.executionId,
            toolCallId,
          })
        : undefined;
    // SHA-256 yields before the domain writer captures its own Project. Do not
    // let a pre-switch tool call resume against a replacement Project/Workspace.
    if (
      mutationAuthority &&
      !isCurrentToolOwner(mutationAuthority, codexProjectId)
    ) {
      throw new Error("agent tool mutation authority changed");
    }
    const result = await executor(
      params,
      requestId,
      boundAuthorization,
      context,
      mutationAuthority &&
        (name === "update_foreshadow" ||
          codexProjectId === mutationAuthority.projectId)
        ? mutationAuthority
        : undefined,
    );
    return { toolCallId, ...result };
  } catch (e) {
    return executorError(name, toolCallId, e);
  }
}

/**
 * 読み取り専用ツールのみを dispatch する（リサーチ・サブエージェント用）。
 * READ_ONLY_EXECUTORS 以外（mutating / ask_user / run_research）は構造的に拒否し、
 * 子エージェントが書き込み・質問・再帰を行えないことを defense-in-depth で保証する。
 * サブエージェントには getResearchSubagentTools() の読み取りサブセットしか宣言しない
 * ため通常ここに非読み取りツールは来ないが、宣言ゲートが万一破られても
 * read-only 不変条件を二重に守る。
 */
export async function executeReadOnlyTool(
  name: string,
  toolCallId: string,
  params: Record<string, unknown>,
  context?: ChatReadOnlyToolRunContext,
): Promise<ToolResult> {
  const executor = READ_ONLY_EXECUTORS[name];
  if (!executor) {
    const msg = `Tool not available in research sub-agent (read-only): ${name}`;
    return {
      toolCallId,
      name,
      content: null,
      summary: msg,
      tokensUsed: 0,
      error: msg,
    };
  }
  try {
    const result = await executor(params, undefined, undefined, context);
    return { toolCallId, ...result };
  } catch (e) {
    return executorError(name, toolCallId, e);
  }
}
