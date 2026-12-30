import {
  defaultEventCreatePrecision,
  validEventCreateDates,
} from "../shared/chronicleEventDate.js";
import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import type { AgentApprovalCardFacts } from "./agentApprovalCard.js";
import { isRecord, MODEL_TOOL_INPUT_SPECS } from "./agentToolInputDigest.js";
import { runNativeRead, type MainReadHooks } from "./mastraRead/nativeCall.js";

// schema の module を読むと drizzle-orm と temporal-polyfill が main の起動時に載るので、
// 列挙の値だけを写す。元の定義との一致は agentApprovalEventPreview.test.ts が確かめる。
export const AGENT_APPROVAL_EVENT_KINDS = [
  "generic",
  "birth",
  "death",
] as const;
export const AGENT_APPROVAL_EVENT_PRECISIONS = [
  "exact",
  "approx",
  "unknown",
] as const;
export const AGENT_APPROVAL_EVENT_GRANULARITIES = [
  "none",
  "season",
  "year",
  "month",
  "day",
  "time",
] as const;

type EventTool = "create_event" | "update_event" | "set_event_participants";

export type AgentApprovalEventPreviewBackend = Pick<
  NapiBackendLike,
  | "agentEventCreatePreview"
  | "agentEventUpdatePreview"
  | "agentEventParticipantsPreview"
>;

export interface AgentApprovalEventPreviewDependencies {
  readonly backend: AgentApprovalEventPreviewBackend;
  readonly hooks?: MainReadHooks;
}

function isUnpaddedText(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value === value.trim();
}

function validField(tool: EventTool, key: string, value: unknown): boolean {
  switch (key) {
    case "title":
      // The legacy executor trims update titles too. A padded title cannot be previewed verbatim.
      return tool === "create_event"
        ? typeof value === "string" && value.trim() !== ""
        : isUnpaddedText(value);
    case "eventId":
      return typeof value === "string" && value.trim() !== "";
    case "startTime":
    case "endTime":
    case "startMinute":
    case "endMinute":
      return (
        (tool === "create_event" && value === null) || Number.isFinite(value)
      );
    case "kind":
      return AGENT_APPROVAL_EVENT_KINDS.some((kind) => kind === value);
    case "precision":
      return AGENT_APPROVAL_EVENT_PRECISIONS.some(
        (precision) => precision === value,
      );
    case "startGranularity":
      return (
        (tool === "create_event" || value !== "none") &&
        AGENT_APPROVAL_EVENT_GRANULARITIES.some((unit) => unit === value)
      );
    case "endGranularity":
      return AGENT_APPROVAL_EVENT_GRANULARITIES.some((unit) => unit === value);
    case "participantCodexIds":
    case "sceneIds":
    case "codexEntryIds":
      return Array.isArray(value) && Array.from(value).every(isUnpaddedText);
    case "note":
    case "revealSceneId":
      return (tool === "update_event" && value === "") || isUnpaddedText(value);
    default:
      return isUnpaddedText(value);
  }
}

function previewRequest(
  projectId: string,
  tool: EventTool,
  input: Record<string, unknown>,
  event: { readonly id: string; readonly version: number } | undefined,
) {
  const acceptedKeys = MODEL_TOOL_INPUT_SPECS[tool]!.fields;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!acceptedKeys.includes(key)) return;
    if (key === "secret") {
      if (value !== false) return;
      continue;
    }
    if (value === undefined) continue;
    if (!validField(tool, key, value)) return;
    fields[key] = value;
  }

  const { eventId, title, ...patch } = fields;
  if (tool === "create_event") {
    if (
      typeof title !== "string" ||
      !validEventCreateDates(patch) ||
      (patch.startTime != null && patch.precision === undefined)
    )
      return;
    return {
      projectId,
      payload: {
        // The preview only checks that requestId is nonempty and never uses sessionId.
        requestId: "approval-event-preview",
        sessionId: "approval-event-preview",
        projectId,
        title: title.trim(),
        kind: "generic",
        note: null,
        primaryCodexId: null,
        locationCodexId: null,
        startTime: null,
        precision: defaultEventCreatePrecision(patch),
        endTime: null,
        startMinute: null,
        endMinute: null,
        revealSceneId: null,
        participantCodexIds: [],
        sceneIds: [],
        ...patch,
      },
    };
  }

  if (!event || typeof eventId !== "string" || eventId.trim() !== event.id)
    return;
  if (tool === "set_event_participants" && patch.codexEntryIds === undefined)
    return;
  return {
    projectId,
    eventId: event.id,
    payload: {
      ...patch,
      ...(title !== undefined && { title }),
      baseVersion: event.version,
    },
  };
}

export async function readAgentApprovalEventPreview(
  { backend, hooks }: AgentApprovalEventPreviewDependencies,
  {
    projectId,
    toolName,
    modelInput,
    event,
  }: {
    readonly projectId: string;
    readonly toolName: EventTool;
    readonly modelInput: Record<string, unknown>;
    readonly event:
      | { readonly id: string; readonly version: number }
      | undefined;
  },
  readLabels: (
    select: string,
    ids: Iterable<string>,
  ) => Promise<Map<string, string | null>>,
): Promise<AgentApprovalCardFacts | undefined> {
  const method =
    toolName === "create_event"
      ? backend.agentEventCreatePreview
      : toolName === "update_event"
        ? backend.agentEventUpdatePreview
        : backend.agentEventParticipantsPreview;
  if (typeof method !== "function") return;
  const request = previewRequest(projectId, toolName, modelInput, event);
  if (!request) return;

  // Keep the owner checks outside the preview failure handling, including after a timeout.
  hooks?.assertLive?.();
  let preview: unknown;
  try {
    const raw = await runNativeRead(() => method.call(backend, request), {
      command: toolName,
      timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
      hooks: { trackInFlight: hooks?.trackInFlight },
    });
    if (typeof raw !== "string") return;
    preview = JSON.parse(raw) as unknown;
  } catch {
    return;
  } finally {
    hooks?.assertLive?.();
  }

  if (!isRecord(preview)) return;
  if (toolName === "update_event" && preview.status === "no-change") {
    return { refLabels: new Map(), updateRefusal: "event_no_change" };
  }
  if (preview.status !== "preview") return;
  if (
    toolName === "update_event" &&
    preview.classification === "locked" &&
    preview.eventVersion === event?.version
  ) {
    return { refLabels: new Map(), updateRefusal: "event_field_locked" };
  }
  const canRequestApproval =
    toolName === "update_event" &&
    preview.classification === "needs-approval" &&
    Object.hasOwn(preview, "updateApprovalEnabled") &&
    preview.updateApprovalEnabled === true;
  if (
    toolName !== "create_event" &&
    (preview.eventVersion !== event?.version ||
      (preview.classification !== "allow" && !canRequestApproval))
  )
    return;
  const { updateApprovalEnabled: _enabled, ...eventPreview } = preview;
  if (toolName === "set_event_participants") {
    if (!Array.isArray(preview.before) || !Array.isArray(preview.after)) return;
    return { eventPreview, refLabels: new Map() };
  }
  const planned = preview.plannedState;
  if (!isRecord(planned) || !Array.isArray(planned.fields)) return;

  const codexIds = new Set<string>();
  const sceneIds = new Set<string>();
  for (const field of planned.fields as unknown[]) {
    if (!isRecord(field)) return;
    const path = field.path;
    const ids =
      path === "/primaryCodexId" ||
      path === "/locationCodexId" ||
      path === "/participantCodexIds"
        ? codexIds
        : path === "/revealSceneId" || path === "/sceneIds"
          ? sceneIds
          : undefined;
    if (!ids) continue;
    for (const value of [field.before, field.after]) {
      for (const id of Array.isArray(value) ? value : [value]) {
        if (typeof id === "string") ids.add(id);
      }
    }
  }
  const [codexLabels, sceneLabels] = await Promise.all([
    readLabels("SELECT id, name FROM codex_entries", codexIds),
    readLabels("SELECT id, title FROM tree_nodes", sceneIds),
  ]);
  hooks?.assertLive?.();
  return {
    eventPreview,
    refLabels: new Map([...codexLabels, ...sceneLabels]),
  };
}
