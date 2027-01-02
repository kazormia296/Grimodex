import { agentMarkdownToProseMirrorJson } from "./agentMarkdownToProseMirror.js";
import {
  CHRONICLE_EVENT_DATE_REQUIRED,
  defaultEventCreatePrecision,
  validEventCreateDates,
} from "./chronicleEventDate.js";
import {
  EVENT_GRANULARITY_VALUES,
  EVENT_KIND_VALUES,
  EVENT_PRECISION_VALUES,
} from "./chronicleEventValues.js";

export { agentMarkdownToProseMirrorJson } from "./agentMarkdownToProseMirror.js";

const MAX_CODEX_ALIASES = 100;
const MAX_CODEX_ALIAS_BYTES = 64_000;

export function agentCodexAliases(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("aliases must be an array of strings");
  }
  if (value.length > MAX_CODEX_ALIASES) {
    throw new Error(`aliases must contain at most ${MAX_CODEX_ALIASES} items`);
  }
  const serialized = JSON.stringify(
    value.map((item) => item.trim()).filter(Boolean),
  );
  if (new TextEncoder().encode(serialized).byteLength > MAX_CODEX_ALIAS_BYTES) {
    throw new Error(`aliases exceed ${MAX_CODEX_ALIAS_BYTES} bytes`);
  }
  return serialized;
}

// Check in field order, regardless of the order in the model's input.
const EVENT_UPDATE_FIELDS = [
  ["title", "string"],
  ["note", "string"],
  ["kind", "string"],
  ["primaryCodexId", "string"],
  ["locationCodexId", "string"],
  ["endTime", "number"],
  ["startMinute", "number"],
  ["endMinute", "number"],
  ["startGranularity", "string"],
  ["endGranularity", "string"],
  ["precision", "string"],
  ["revealSceneId", "string"],
] as const;

export function eventUpdateNullError(
  input: Record<string, unknown>,
): string | null {
  for (const [field, type] of EVENT_UPDATE_FIELDS) {
    if (input[field] === null) {
      return `invalid args \`${field}\` for command \`agent_event_update\`: expected a ${type}`;
    }
  }
  return null;
}

const EVENT_PRECISION_ERROR = `precision must be one of: ${EVENT_PRECISION_VALUES.join(", ")}`;

/**
 * 従来の loop の、出来事の作成の null の検査。粒度と確度の null は書込みの欄に写らず、
 * 許可の照合に合わないので断る。
 */
export function eventCreateNullError(
  input: Record<string, unknown>,
): string | null {
  if (input.startGranularity === null || input.endGranularity === null)
    return CHRONICLE_EVENT_DATE_REQUIRED;
  return input.precision === null ? EVENT_PRECISION_ERROR : null;
}

const LOAD_BEARING_VALUES = ["critical", "supporting", "optional"];
const EVENT_LINK_FIELDS = [
  "primaryCodexId",
  "locationCodexId",
  "revealSceneId",
] as const;
const isOneOf = (values: readonly string[], value: unknown) =>
  typeof value === "string" && values.includes(value);

/** 伏線の重みの検査。断る時は AI へ返す文、通る時は null。 */
export function loadBearingInputError(value: unknown): string | null {
  return value == null || isOneOf(LOAD_BEARING_VALUES, value)
    ? null
    : `loadBearing must be one of critical|supporting|optional, got '${String(value)}'`;
}

/**
 * 書込みの道具の引数の検査。断る時は AI へ返す文、通る時は null。従来の loop と Mastra の回で共有する。
 * 値を黙って直したり落としたりすると許可の照合に合わないので、許可を使う前に断る。
 */
export function agentWriteInputError(
  name: string,
  input: Record<string, unknown>,
): string | null {
  const isBlank = (field: string) => !String(input[field] ?? "").trim();
  const blankError = (...fields: string[]) => {
    const field = fields.find((key) => input[key] != null && isBlank(key));
    return field ? `${field} must not be empty` : null;
  };
  switch (name) {
    case "create_codex_entry":
      return isBlank("type") || isBlank("name")
        ? "type and name are required"
        : blankError("parentId");
    case "update_codex_entry":
      return blankError("name");
    case "create_snippet":
      return isBlank("title") ? "title is required" : blankError("sceneId");
    case "create_foreshadow":
      if (isBlank("title")) return "title is required";
      return loadBearingInputError(input.loadBearing);
    case "update_foreshadow":
      return blankError("title") ?? loadBearingInputError(input.loadBearing);
    case "create_event": {
      if (isBlank("title")) return "title is required";
      const idError = blankError(...EVENT_LINK_FIELDS);
      if (idError) return idError;
      // 作成で省ける欄の null は、省略と同じに扱う。
      const units = {
        startGranularity: input.startGranularity ?? undefined,
        endGranularity: input.endGranularity ?? undefined,
      };
      if (
        !validEventCreateDates({ ...input, ...units }) ||
        Object.values(units).some(
          (unit) =>
            unit !== undefined && !isOneOf(EVENT_GRANULARITY_VALUES, unit),
        )
      )
        return CHRONICLE_EVENT_DATE_REQUIRED;
      break;
    }
    case "update_event": {
      if (isBlank("eventId")) return "eventId is required";
      const titleError = blankError("title");
      if (titleError) return titleError;
      // 空文字は結び付けを外す指定。空白だけの値は、外す指定とも ID とも扱わない。
      const linkError = blankError(
        ...EVENT_LINK_FIELDS.filter((field) => input[field] !== ""),
      );
      if (linkError) return linkError;
      const { startTime, startGranularity, endGranularity } = input;
      if (startTime !== undefined && !Number.isFinite(startTime))
        return CHRONICLE_EVENT_DATE_REQUIRED;
      const nullError = eventUpdateNullError(input);
      if (nullError) return nullError;
      if (
        startGranularity === "none" ||
        [startGranularity, endGranularity].some(
          (unit) =>
            unit !== undefined && !isOneOf(EVENT_GRANULARITY_VALUES, unit),
        )
      )
        return CHRONICLE_EVENT_DATE_REQUIRED;
      break;
    }
    default:
      return null;
  }
  if (
    input.precision != null &&
    !isOneOf(EVENT_PRECISION_VALUES, input.precision)
  )
    return EVENT_PRECISION_ERROR;
  return input.kind == null || isOneOf(EVENT_KIND_VALUES, input.kind)
    ? null
    : `kind must be one of: ${EVENT_KIND_VALUES.join(", ")}`;
}

/** Convert public model tool fields to the native writer's established names. */
export function normalizeMastraAgentWriteInput(
  name: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const payload = { ...input };
  // 許可の照合も、この欄は前後の空白を除いて比べる。
  for (const field of ["title", "name", "type", "id", "eventId"])
    if (typeof payload[field] === "string")
      payload[field] = payload[field].trim();
  switch (name) {
    case "update_foreshadow":
      payload.foreshadowId = payload.id;
      delete payload.id;
      break;
    case "create_codex_entry":
      payload.typeSlug = payload.type;
      delete payload.type;
      if (payload.content !== undefined && payload.content !== null) {
        if (typeof payload.content !== "string")
          throw new Error("content must be a Markdown string");
        payload.content = agentMarkdownToProseMirrorJson(payload.content);
      }
      payload.aliases = agentCodexAliases(payload.aliases);
      break;
    case "update_codex_entry":
      payload.entryId = payload.id;
      delete payload.id;
      if (payload.content !== undefined && payload.content !== null) {
        if (typeof payload.content !== "string")
          throw new Error("content must be a Markdown string");
        payload.content = agentMarkdownToProseMirrorJson(payload.content);
      }
      payload.aliases = agentCodexAliases(payload.aliases);
      break;
    case "create_event":
    case "update_event":
      if (name === "create_event") {
        for (const field of ["participantCodexIds", "sceneIds"]) {
          const ids = payload[field];
          if (Array.isArray(ids))
            payload[field] = ids.map((id) => String(id).trim()).filter(Boolean);
        }
        // null は許可の照合に合うよう、そのまま渡す。Native が省略と同じに扱う。
        if (payload.precision === undefined)
          payload.precision = defaultEventCreatePrecision(payload);
      }
      if (payload.detail !== undefined && payload.detail !== null) {
        if (typeof payload.detail !== "string")
          throw new Error("detail must be a Markdown string");
        payload.detail = agentMarkdownToProseMirrorJson(payload.detail);
      }
      break;
    case "create_snippet":
      if (payload.content !== undefined && payload.content !== null) {
        if (typeof payload.content !== "string")
          throw new Error("content must be a Markdown string");
        payload.content = agentMarkdownToProseMirrorJson(payload.content);
      }
      break;
    case "set_event_participants":
      payload.codexEntryIds =
        payload.participantCodexIds ?? payload.codexEntryIds;
      delete payload.participantCodexIds;
      break;
    default:
      break;
  }
  return payload;
}
