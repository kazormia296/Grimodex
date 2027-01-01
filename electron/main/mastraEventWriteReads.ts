import {
  type AgentToolLoop,
  eventUpdateVersion,
  isVersionConflictMessage,
  readEventDetailFirstText,
} from "../shared/agentEventReads.js";
import type { MastraAgentWriteToolName } from "../shared/mastraAgentTurnWire.js";

type EventVersions = Pick<
  AgentToolLoop,
  "versionFor" | "fullVersionFor" | "wasDetailCut" | "noteWritten" | "forget"
>;
type WriteInput = Readonly<Record<string, unknown>>;

/** 読んだ版で書く道具。 */
const EVENT_VERSION_TOOLS = new Set<MastraAgentWriteToolName>([
  "update_event",
  "delete_event",
  "set_event_participants",
]);

export const writesReadEvent = (name: MastraAgentWriteToolName): boolean =>
  EVENT_VERSION_TOOLS.has(name);

/** 読みの道具と同じく、前後の空白を除く。 */
export const eventIdOf = (input: WriteInput): string =>
  String(input.eventId ?? "").trim();

/**
 * 出来事の書き込みに使う版。全部の欄を AI に渡した版が要る書き込みで、まだ渡していなければ
 * 詳細の読みを案内して断る。
 */
export function eventWriteVersion(
  name: MastraAgentWriteToolName,
  input: WriteInput,
  reads: EventVersions,
  current: number,
): number {
  const eventId = eventIdOf(input);
  // secret は false だけが通り、保存する欄ではない。
  const { secret: _secret, ...fields } = input;
  const version =
    name === "update_event"
      ? eventUpdateVersion(eventId, fields, reads, current)
      : reads.fullVersionFor(eventId);
  return requireDelivered(eventId, version, reads);
}

function requireDelivered(
  eventId: string,
  version: number | undefined,
  reads: EventVersions,
): number {
  if (version === undefined)
    throw new Error(readEventDetailFirstText(eventId, reads));
  return version;
}

/** 承認を頼む前の確認。詳細を読んでいない出来事の削除を、作者に頼まない。 */
export function assertEventDetailRead(
  name: MastraAgentWriteToolName,
  input: unknown,
  reads: EventVersions,
): void {
  if (name !== "delete_event") return;
  const eventId =
    input && typeof input === "object" && !Array.isArray(input)
      ? eventIdOf(input as WriteInput)
      : "";
  if (eventId) requireDelivered(eventId, reads.fullVersionFor(eventId), reads);
}

/** 書き込みの結果の版を記録する。`base` は照合に使った版。 */
export function noteEventWrite(
  name: MastraAgentWriteToolName,
  input: WriteInput,
  content: { readonly entityId: string; readonly version?: unknown },
  reads: EventVersions,
): void {
  if (name === "delete_event") {
    reads.forget(eventIdOf(input));
    return;
  }
  const { version } = content;
  if (typeof version !== "number" || !Number.isSafeInteger(version)) return;
  if (name === "create_event") reads.noteWritten(content.entityId, version);
  else if (writesReadEvent(name))
    reads.noteWritten(eventIdOf(input), version, Number(input.baseVersion));
}

/** 版が合わない失敗を、詳細の読みの案内に替える。ほかの失敗はそのまま返す。 */
export function eventWriteFailure(
  name: MastraAgentWriteToolName,
  input: WriteInput,
  error: unknown,
  reads: EventVersions,
): unknown {
  if (!writesReadEvent(name)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return isVersionConflictMessage(message)
    ? new Error(readEventDetailFirstText(eventIdOf(input), reads), {
        cause: error,
      })
    : error;
}

/** 出来事に結ぶ Codex の ID。空の値は結ばない。 */
export function linkedCodexIds(
  name: MastraAgentWriteToolName,
  input: WriteInput,
): string[] {
  const values =
    name === "create_event" || name === "update_event"
      ? [
          input.primaryCodexId,
          input.locationCodexId,
          ...(name === "create_event" &&
          Array.isArray(input.participantCodexIds)
            ? (input.participantCodexIds as unknown[])
            : []),
        ]
      : name === "set_event_participants" && Array.isArray(input.codexEntryIds)
        ? (input.codexEntryIds as unknown[])
        : [];
  return [
    ...new Set(
      values.map((value) => String(value ?? "")).filter((id) => id.trim()),
    ),
  ];
}
