import {
  CHRONICLE_EVENT_DATE_REQUIRED,
  defaultEventCreatePrecision,
  validEventCreateDates,
} from "@/../electron/shared/chronicleEventDate";
import { deleteAuthorityRefusalText } from "@/../electron/shared/agentDeleteRefusalText";
import { eventUpdateNullError } from "@/../electron/shared/agentWriteNormalization";
import i18next from "@/lib/i18n";
import { countTokens } from "../contextBuilder";
import {
  agentCreateEvent,
  agentUpdateEvent,
  agentDeleteEvent,
  agentSetEventParticipants,
  agentLinkSceneEvent,
  agentUnlinkSceneEvent,
  agentAddEventRelation,
  agentRemoveEventRelation,
  type AgentEventCreateInput,
  type TrackedWriteOpts,
} from "@/features/agent-writes/event";
import { isVersionConflictError } from "@/lib/versionConflict";
import { toolFailureScreenText } from "./toolFailureScreenText";
import { UNSUPPORTED_EVENT_SECRET_ERROR } from "./toolWriteInputError";
import {
  EVENT_KINDS,
  EVENT_GRANULARITIES,
  EVENT_PRECISIONS,
} from "@/db/schema";
import type { EventKind, EventGranularity, EventPrecision } from "@/db/schema";
import { useTreeStore } from "@/features/tree/treeStore";
import type { EventRow } from "@/features/chronicle/api";
import {
  getSharedEvents,
  invalidateChronicleToolCache,
} from "./chronicleToolCache";
import type { ToolResult } from "./agentTypes";
import type { ChatToolRunContext } from "./chatTurnToolScope";
import { agentToolLoopOf, type AgentToolLoop } from "./toolTurnCache";
import { canResolveCodexEntry } from "./codexEntryReadContext";

type ToolReturn = Omit<ToolResult, "toolCallId">;

function turnGuardFor(context?: ChatToolRunContext) {
  return context?.shouldAbort && context.assertCurrent
    ? { shouldAbort: context.shouldAbort, assertCurrent: context.assertCurrent }
    : undefined;
}

function agentWriteOptions(
  requestId: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): TrackedWriteOpts {
  const turnGuard = turnGuardFor(context);
  return {
    requestId,
    ...(turnGuard && { turnGuard }),
    ...(authorization
      ? {
          agentAuthorityCapability: authorization.capability,
          chatMessageId: authorization.chatMessageId,
          toolCallId: authorization.toolCallId,
          executionId: authorization.executionId,
          mainOwnedProvenanceId: authorization.mainOwnedProvenanceId,
        }
      : {}),
  };
}

const ok = (name: string, content: unknown, summary: string): ToolReturn => ({
  name,
  content,
  summary,
  tokensUsed: countTokens(JSON.stringify(content)),
});
const fail = (name: string, msg: string, screen = msg): ToolReturn => ({
  name,
  content: null,
  summary: screen,
  tokensUsed: 0,
  error: msg,
});
/** 例外で失敗した書き込み。方針の壊れた値と未読込では画面の行の文を替える。 */
const failFrom = (name: string, e: unknown): ToolReturn => {
  const msg = e instanceof Error ? e.message : String(e);
  return fail(name, msg, toolFailureScreenText(e, msg));
};

const str = (v: unknown): string => String(v ?? "").trim();
function strArray(v: unknown): string[] {
  return Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : [];
}
function optNum(v: unknown): number | null {
  return typeof v === "number" ? v : null;
}
/**
 * 出来事の詳細の読みを AI に案内する。全部の欄が渡らなかった詳細は、同じ読みを勧めない。
 * id は AI が渡した値のまま。
 */
const readDetailFirst = (
  name: string,
  eventId: string,
  loop: AgentToolLoop,
): ToolReturn =>
  fail(
    name,
    loop.wasDetailCut(eventId)
      ? `Event '${eventId}' is too long to read in full in this turn: its note and participants cannot be changed and it cannot be deleted here. The author can change participants or delete it in the app; a model with a larger context window can read it in full. Its title, kind and start date can still be changed (if that fails, read list_events again, filtered by this event's kind).`
      : `Read event '${eventId}' with get_event_detail before changing its note or participants, or deleting it.`,
  );
/** ループの中では、版が合わない失敗も詳細の読みへ案内する。 */
const failEventWrite = (
  name: string,
  eventId: string,
  loop: AgentToolLoop | undefined,
  e: unknown,
): ToolReturn =>
  loop && isVersionConflictError(e)
    ? readDetailFirst(name, eventId, loop)
    : failFrom(name, e);

/** 一覧だけを渡した出来事でも更新できる引数。ほかは詳細の読みが要る。 */
const LIST_UPDATE_FIELDS = new Set([
  "eventId",
  "baseVersion",
  "title",
  "kind",
  "primaryCodexId",
  "startTime",
  "startMinute",
  "startGranularity",
  "precision",
]);

/** 現在の project にある出来事なら対象。別 project・存在しない id は見つからない。 */
async function visibleEventForWrite(eventId: string): Promise<EventRow | null> {
  const projectId = useTreeStore.getState().projectId;
  if (!projectId) return null;
  const events = await getSharedEvents(projectId);
  return events.find((event) => event.id === eventId) ?? null;
}

async function isEventVisibleForWrite(eventId: string): Promise<boolean> {
  return (await visibleEventForWrite(eventId)) !== null;
}

async function codexIdsAreResolvable(
  ids: string[],
  context?: ChatToolRunContext,
): Promise<boolean> {
  // 確かめる ID が無い時は、project の有無に関係なく通す（今まで通っていた形を保つ）。
  if (ids.length === 0) return true;
  const projectId = useTreeStore.getState().projectId;
  return Boolean(
    projectId &&
    (
      await Promise.all(
        ids.map((id) =>
          canResolveCodexEntry(projectId, context?.currentSceneId, id).catch(
            () => false,
          ),
        ),
      )
    ).every(Boolean),
  );
}

const NOT_FOUND = "Event not found";
const CODEX_NOT_FOUND = "Entry not found";

/** kind 文字列を正準 enum に正規化（不正は undefined）。EVENT_KINDS が正本。 */
function coerceKind(v: unknown): EventKind | undefined {
  const s = str(v);
  return (EVENT_KINDS as readonly string[]).includes(s)
    ? (s as EventKind)
    : undefined;
}
/** granularity 文字列を正準 enum に正規化（不正は undefined）。 */
function coerceGranularity(v: unknown): EventGranularity | undefined {
  const s = str(v);
  return (EVENT_GRANULARITIES as readonly string[]).includes(s)
    ? (s as EventGranularity)
    : undefined;
}
function coercePrecision(v: unknown): EventPrecision | undefined {
  const s = str(v);
  return (EVENT_PRECISIONS as readonly string[]).includes(s)
    ? (s as EventPrecision)
    : undefined;
}

/** 作中年表に出来事を作成（tracked-write・undo 可）。 */
export async function createEventTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  if (Object.hasOwn(params, "secret") && params["secret"] !== false) {
    return fail("create_event", UNSUPPORTED_EVENT_SECRET_ERROR);
  }
  const title = str(params["title"]);
  if (!title) return fail("create_event", "title is required");
  if (
    !validEventCreateDates(params) ||
    [params.startGranularity, params.endGranularity].some(
      (unit) => unit !== undefined && unit !== coerceGranularity(unit),
    )
  ) {
    return fail("create_event", CHRONICLE_EVENT_DATE_REQUIRED);
  }
  const precision =
    params.precision === undefined
      ? defaultEventCreatePrecision(params)
      : coercePrecision(params.precision);
  if (!precision) {
    return fail(
      "create_event",
      "precision must be one of: exact, approx, unknown",
    );
  }
  if (!requestId?.trim()) {
    return fail("create_event", "request identity is required");
  }
  const codexIds = [
    str(params["primaryCodexId"]),
    str(params["locationCodexId"]),
    ...strArray(params["participantCodexIds"]),
  ].filter(Boolean);
  if (!(await codexIdsAreResolvable(codexIds, context))) {
    return fail("create_event", CODEX_NOT_FOUND);
  }
  try {
    const input: AgentEventCreateInput = {
      requestId,
      eventId: authorization?.expectedEntityId,
      title,
      note: params["note"] ? str(params["note"]) : null,
      kind: coerceKind(params["kind"]) ?? "generic",
      primaryCodexId: params["primaryCodexId"]
        ? str(params["primaryCodexId"])
        : null,
      locationCodexId: params["locationCodexId"]
        ? str(params["locationCodexId"])
        : null,
      startTime: optNum(params["startTime"]),
      endTime: optNum(params["endTime"]),
      startMinute: optNum(params["startMinute"]),
      endMinute: optNum(params["endMinute"]),
      startGranularity: coerceGranularity(params["startGranularity"]),
      endGranularity: coerceGranularity(params["endGranularity"]),
      precision,
      // 空白のみ入力も null（自動導出）へ正規化（TS 層で契約を明示）。
      revealSceneId: str(params["revealSceneId"]) || null,
      participantCodexIds: strArray(params["participantCodexIds"]),
      sceneIds: strArray(params["sceneIds"]),
    };
    const options = agentWriteOptions(requestId, authorization, context);
    const createOptions = authorization
      ? options
      : options.turnGuard
        ? { turnGuard: options.turnGuard }
        : undefined;
    const loop = agentToolLoopOf(params);
    let createdVersion: number | undefined;
    const ev = loop
      ? await agentCreateEvent(input, createOptions, (version) => {
          createdVersion = version;
        })
      : createOptions
        ? await agentCreateEvent(input, createOptions)
        : await agentCreateEvent(input);
    if (createdVersion != null) {
      loop?.noteWritten(ev.id, createdVersion);
    }
    return ok(
      "create_event",
      { id: ev.id, title: ev.title },
      `Created event '${ev.title}'`,
    );
  } catch (e) {
    return failFrom("create_event", e);
  } finally {
    // write 後はターン内共有キャッシュを必ず破棄（stale 読み防止）。
    invalidateChronicleToolCache();
  }
}

/** 出来事を更新（渡したフィールドのみ・tracked）。 */
export async function updateEventTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  if (Object.hasOwn(params, "secret") && params["secret"] !== false) {
    return fail("update_event", UNSUPPORTED_EVENT_SECRET_ERROR);
  }
  const eventId = str(params["eventId"]);
  if (!eventId) return fail("update_event", "eventId is required");
  if (
    params["startTime"] !== undefined &&
    (typeof params["startTime"] !== "number" ||
      !Number.isFinite(params["startTime"]))
  ) {
    return fail("update_event", CHRONICLE_EVENT_DATE_REQUIRED);
  }
  const nullError = eventUpdateNullError(params);
  if (nullError) return fail("update_event", nullError);
  if (params["startGranularity"] !== undefined) {
    const granularity = coerceGranularity(params["startGranularity"]);
    if (!granularity || granularity === "none") {
      return fail("update_event", CHRONICLE_EVENT_DATE_REQUIRED);
    }
  }
  const precision =
    params["precision"] !== undefined
      ? coercePrecision(params["precision"])
      : undefined;
  if (params["precision"] !== undefined && !precision) {
    return fail(
      "update_event",
      "precision must be one of: exact, approx, unknown",
    );
  }
  const visibleEvent = await visibleEventForWrite(eventId);
  if (!visibleEvent) return fail("update_event", NOT_FOUND);
  const codexIds = [
    str(params["primaryCodexId"]),
    str(params["locationCodexId"]),
  ].filter(Boolean);
  if (!(await codexIdsAreResolvable(codexIds, context))) {
    return fail("update_event", CODEX_NOT_FOUND);
  }
  if (!requestId?.trim()) {
    return fail("update_event", "request identity is required");
  }
  const loop = agentToolLoopOf(params);
  try {
    const input = {
      eventId,
      baseVersion: loop?.versionFor(eventId) ?? visibleEvent.version,
      title: params["title"] ? str(params["title"]) : undefined,
      note: params["note"] !== undefined ? str(params["note"]) : undefined,
      kind:
        params["kind"] !== undefined ? coerceKind(params["kind"]) : undefined,
      primaryCodexId:
        params["primaryCodexId"] != null
          ? str(params["primaryCodexId"])
          : undefined,
      locationCodexId:
        params["locationCodexId"] != null
          ? str(params["locationCodexId"])
          : undefined,
      startTime:
        params["startTime"] !== undefined
          ? (params["startTime"] as number)
          : undefined,
      endTime:
        params["endTime"] !== undefined ? optNum(params["endTime"]) : undefined,
      startMinute:
        params["startMinute"] !== undefined
          ? optNum(params["startMinute"])
          : undefined,
      endMinute:
        params["endMinute"] !== undefined
          ? optNum(params["endMinute"])
          : undefined,
      startGranularity:
        params["startGranularity"] !== undefined
          ? coerceGranularity(params["startGranularity"])
          : undefined,
      endGranularity:
        params["endGranularity"] !== undefined
          ? coerceGranularity(params["endGranularity"])
          : undefined,
      precision,
      revealSceneId:
        params["revealSceneId"] !== undefined
          ? str(params["revealSceneId"])
          : undefined,
    };
    const needsDetail = Object.entries(input).some(
      ([field, value]) => value !== undefined && !LIST_UPDATE_FIELDS.has(field),
    );
    if (needsDetail && loop) {
      const fullVersion = loop.fullVersionFor(eventId);
      if (fullVersion === undefined) {
        return readDetailFirst("update_event", eventId, loop);
      }
      input.baseVersion = fullVersion;
    }
    const result = await agentUpdateEvent(
      input,
      agentWriteOptions(requestId, authorization, context),
    );
    if (result?.version != null) {
      loop?.noteWritten(eventId, result.version, input.baseVersion);
    }
    return ok("update_event", { id: eventId }, `Updated event ${eventId}`);
  } catch (e) {
    return failEventWrite("update_event", eventId, loop, e);
  } finally {
    invalidateChronicleToolCache();
  }
}

/** 出来事を削除（participants/scene/relation も cascade・undo で全復元）。 */
export async function deleteEventTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  const eventId = str(params["eventId"]);
  if (!eventId) return fail("delete_event", "eventId is required");
  const visibleEvent = await visibleEventForWrite(eventId);
  if (!visibleEvent) return fail("delete_event", NOT_FOUND);
  if (!requestId?.trim()) {
    return fail("delete_event", "request identity is required");
  }
  const loop = agentToolLoopOf(params);
  const fullVersion = loop?.fullVersionFor(eventId);
  if (loop && fullVersion === undefined) {
    return readDetailFirst("delete_event", eventId, loop);
  }
  try {
    await agentDeleteEvent(eventId, {
      baseVersion: fullVersion ?? visibleEvent.version,
      ...agentWriteOptions(requestId, authorization, context),
    });
    loop?.forget(eventId);
    return ok("delete_event", { id: eventId }, `Deleted event ${eventId}`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const refusal = deleteAuthorityRefusalText(message, i18next.language);
    return refusal
      ? failFrom("delete_event", refusal)
      : failEventWrite("delete_event", eventId, loop, e);
  } finally {
    invalidateChronicleToolCache();
  }
}

/** シーンに出来事を stamp（紐づけ）。 */
export async function stampSceneEventTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  const sceneId = str(params["sceneId"]);
  const eventId = str(params["eventId"]);
  if (!sceneId || !eventId)
    return fail("stamp_scene_event", "sceneId and eventId are required");
  if (!(await isEventVisibleForWrite(eventId)))
    return fail("stamp_scene_event", NOT_FOUND);
  if (!requestId?.trim()) {
    return fail("stamp_scene_event", "request identity is required");
  }
  try {
    await agentLinkSceneEvent(
      sceneId,
      eventId,
      agentWriteOptions(requestId, authorization, context),
    );
    return ok(
      "stamp_scene_event",
      { sceneId, eventId },
      `Stamped event ${eventId} on scene ${sceneId}`,
    );
  } catch (e) {
    return failFrom("stamp_scene_event", e);
  } finally {
    invalidateChronicleToolCache();
  }
}

/** シーンと出来事の紐づけを解除。 */
export async function unstampSceneEventTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  const sceneId = str(params["sceneId"]);
  const eventId = str(params["eventId"]);
  if (!sceneId || !eventId)
    return fail("unstamp_scene_event", "sceneId and eventId are required");
  if (!(await isEventVisibleForWrite(eventId)))
    return fail("unstamp_scene_event", NOT_FOUND);
  if (!requestId?.trim()) {
    return fail("unstamp_scene_event", "request identity is required");
  }
  try {
    await agentUnlinkSceneEvent(
      sceneId,
      eventId,
      agentWriteOptions(requestId, authorization, context),
    );
    return ok(
      "unstamp_scene_event",
      { sceneId, eventId },
      `Unstamped event ${eventId} from scene ${sceneId}`,
    );
  } catch (e) {
    return failFrom("unstamp_scene_event", e);
  } finally {
    invalidateChronicleToolCache();
  }
}

/** 出来事の参加者集合を置換（codex id 配列）。 */
export async function setEventParticipantsTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  const eventId = str(params["eventId"]);
  if (!eventId) return fail("set_event_participants", "eventId is required");
  const visibleEvent = await visibleEventForWrite(eventId);
  if (!visibleEvent) return fail("set_event_participants", NOT_FOUND);
  if (!requestId?.trim()) {
    return fail("set_event_participants", "request identity is required");
  }
  const codexIds = strArray(params["codexEntryIds"]);
  if (!(await codexIdsAreResolvable(codexIds, context))) {
    return fail("set_event_participants", CODEX_NOT_FOUND);
  }
  const loop = agentToolLoopOf(params);
  const fullVersion = loop?.fullVersionFor(eventId);
  if (loop && fullVersion === undefined) {
    return readDetailFirst("set_event_participants", eventId, loop);
  }
  try {
    const baseVersion = fullVersion ?? visibleEvent.version;
    const result = await agentSetEventParticipants(eventId, codexIds, {
      baseVersion,
      ...agentWriteOptions(requestId, authorization, context),
    });
    if (result?.version != null) {
      loop?.noteWritten(eventId, result.version, baseVersion);
    }
    return ok(
      "set_event_participants",
      { eventId, count: codexIds.length },
      `Set ${codexIds.length} participant(s)`,
    );
  } catch (e) {
    return failEventWrite("set_event_participants", eventId, loop, e);
  } finally {
    invalidateChronicleToolCache();
  }
}

/** 因果エッジを追加（cause→effect）。 */
export async function addEventRelationTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  const causeId = str(params["causeEventId"]);
  const effectId = str(params["effectEventId"]);
  if (!causeId || !effectId)
    return fail(
      "add_event_relation",
      "causeEventId and effectEventId are required",
    );
  if (
    !(await isEventVisibleForWrite(causeId)) ||
    !(await isEventVisibleForWrite(effectId))
  )
    return fail("add_event_relation", NOT_FOUND);
  if (!requestId?.trim()) {
    return fail("add_event_relation", "request identity is required");
  }
  try {
    await agentAddEventRelation(
      causeId,
      effectId,
      agentWriteOptions(requestId, authorization, context),
    );
    return ok(
      "add_event_relation",
      { causeId, effectId },
      `Linked ${causeId} → ${effectId}`,
    );
  } catch (e) {
    return failFrom("add_event_relation", e);
  } finally {
    invalidateChronicleToolCache();
  }
}

/** 因果エッジを削除。 */
export async function removeEventRelationTool(
  params: Record<string, unknown>,
  requestId?: string,
  authorization?: import("./agentTypes").AgentToolAuthorization,
  context?: ChatToolRunContext,
): Promise<ToolReturn> {
  const causeId = str(params["causeEventId"]);
  const effectId = str(params["effectEventId"]);
  if (!causeId || !effectId)
    return fail(
      "remove_event_relation",
      "causeEventId and effectEventId are required",
    );
  if (
    !(await isEventVisibleForWrite(causeId)) ||
    !(await isEventVisibleForWrite(effectId))
  )
    return fail("remove_event_relation", NOT_FOUND);
  if (!requestId?.trim()) {
    return fail("remove_event_relation", "request identity is required");
  }
  try {
    await agentRemoveEventRelation(
      causeId,
      effectId,
      agentWriteOptions(requestId, authorization, context),
    );
    return ok(
      "remove_event_relation",
      { causeId, effectId },
      `Unlinked ${causeId} → ${effectId}`,
    );
  } catch (e) {
    return failFrom("remove_event_relation", e);
  } finally {
    invalidateChronicleToolCache();
  }
}
