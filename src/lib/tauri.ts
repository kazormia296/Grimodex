import type { RelatedScenesBeginResponse } from "@/../electron/shared/relatedScenesSearchWire";
import type { BrowserMock } from "./browser-mock";
import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import type { AGENT_RUN_CHECKPOINT_COMMAND as SharedAgentRunCheckpointCommand } from "@/../electron/shared/agentRunCheckpointWire";
import type { AGENT_RUN_NOTIFY_COMMAND as SharedAgentRunNotifyCommand } from "@/../electron/shared/agentRunLifecycleWire";
import type { AGENT_RUN_RESUME_COMMANDS } from "@/../electron/shared/agentRunResumeWire";
import { enqueueIpc, enqueueTrackedMutationIpc } from "./ipcQueue";
import { CODEX_HISTORY_CONTENT_ADDED } from "./ipcOutcome";
import { electronBridge, isElectron } from "./shell";
import { PROFILE_ACTIVATION_UI_ENABLED } from "@/features/profile-egress/profileActivationAvailability";
import {
  AI_IPC_TIMEOUT_MS,
  IPC_TIMEOUT_MS,
} from "@/../electron/shared/ipcCallerTimeouts";
export type { BrowserMock };

/**
 * The lane check below only needs the command's name. Importing the shared
 * wire module for a runtime value would keep its parser and word table in the
 * startup graph even while the notify flag is closed, so mirror the literal and
 * let `satisfies` fail the build if the shared name ever changes.
 */
const AGENT_RUN_NOTIFY_COMMAND =
  "agent_run_notify" satisfies typeof SharedAgentRunNotifyCommand;
const AGENT_RUN_CHECKPOINT_COMMAND =
  "agent_run_checkpoint" satisfies typeof SharedAgentRunCheckpointCommand;
const AGENT_RUN_INTERRUPTED_STATUS_COMMAND =
  "agent_run_interrupted_status" satisfies typeof AGENT_RUN_RESUME_COMMANDS.interruptedStatus;
const AGENT_RUN_INTERRUPTED_CONTENT_COMMAND =
  "agent_run_interrupted_content" satisfies typeof AGENT_RUN_RESUME_COMMANDS.interruptedContent;
const AGENT_RUN_CLOSE_AFTER_PRESERVE_COMMAND =
  "agent_run_close_after_preserve" satisfies typeof AGENT_RUN_RESUME_COMMANDS.closeAfterPreserve;
const AGENT_RUN_RESUME_COMMAND =
  "agent_run_resume" satisfies typeof AGENT_RUN_RESUME_COMMANDS.resume;

function isAgentRunTrackedMutation(command: string) {
  return (
    command === AGENT_RUN_NOTIFY_COMMAND ||
    command === AGENT_RUN_CHECKPOINT_COMMAND ||
    command === AGENT_RUN_CLOSE_AFTER_PRESERVE_COMMAND ||
    command === AGENT_RUN_RESUME_COMMAND
  );
}

/** Check at call time, not module-load time, to avoid race with Tauri bridge injection. */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Electron シェル判定（設計書 §3.4）。実体は ./shell.ts（既存テストの
 * 部分 vi.mock("@/lib/tauri") factory と干渉させないため）。
 * 分岐順は isTauri → isElectron → browser-mock。
 */
export { isElectron } from "./shell";

const D2A_EGRESS_DENIED_MARKER = "D2A_EGRESS_DENIED:";

/**
 * D2a denials may be wrapped by Drizzle's query error before reaching a
 * feature store. Walk the standard `cause` chain so expected restricted
 * optional reads can degrade without being reported as runtime failures.
 */
export function isD2aEgressDenied(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current !== null && current !== undefined) {
    if (typeof current === "string") {
      return current.includes(D2A_EGRESS_DENIED_MARKER);
    }
    if (typeof current !== "object") return false;
    if (seen.has(current)) return false;
    seen.add(current);
    if (
      "message" in current &&
      String(
        (current as { readonly message?: unknown }).message ?? "",
      ).includes(D2A_EGRESS_DENIED_MARKER)
    ) {
      return true;
    }
    current =
      "cause" in current
        ? (current as { readonly cause?: unknown }).cause
        : undefined;
  }
  return false;
}

// IPC_TIMEOUT_MS (10 s) and AI_IPC_TIMEOUT_MS (5 min, AI inference on local
// hardware) come from the shared module, which Electron main's read port uses
// too (MP-4b, DR-MP4-4). The values are unchanged.
/**
 * Caller timeout of `chat_agent_ir_select` (chat IR, DR-CHATIR-S1-3). Longer
 * than the longest end of a Native call: its 10 s deadline plus one inference
 * and one audit write, neither of which can be interrupted. The existing 10 s
 * would equal the deadline and give up on calls that are still legitimately
 * running. A caller timeout does not stop Native (it returns its own permit).
 */
const CHAT_AGENT_IR_TIMEOUT_MS = 20_000;

export type IpcInvokeErrorCode =
  | "AI_SETTINGS_CONFLICT"
  | "AI_KEY_DESTINATION_CHANGED"
  | "EXTERNAL_MOUNT_WRITE_CONFLICT"
  | "WORKSPACE_SWITCHING"
  | "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE"
  | "TIMELAPSE_APPEND_AUTHORITY_CHANGED"
  | "WORKSPACE_QUARANTINED"
  | "NO_WORKSPACE_OPEN"
  | "RERANKER_BUSY"
  | "IPC_UNIMPLEMENTED"
  | "IPC_BACKEND_UNAVAILABLE"
  | "IPC_SECRETS_UNAVAILABLE"
  | "IPC_READ_CANCELLED"
  | "IPC_DERIVED_CANCELLED"
  | "IPC_MUTATION_CANCELLED"
  | "IPC_TIMEOUT"
  /** A history replay was rolled back because approvals could not be revoked. */
  | "NEX_EXISTENCE_SYNC_FAILED"
  | typeof CODEX_HISTORY_CONTENT_ADDED
  | "UNKNOWN";

export type IpcInvokeOutcome = "failed" | "unknown";

interface IpcInvokeFailureInfo {
  code: IpcInvokeErrorCode;
  message: string;
  retryable: boolean;
  outcome: IpcInvokeOutcome;
  details?: Record<string, unknown>;
}

/**
 * Typed error for new callers. `message` and `toString()` retain the legacy
 * wire text so existing marker checks continue to work during migration.
 */
export class IpcInvokeError extends Error {
  readonly code: IpcInvokeErrorCode;
  readonly retryable: boolean;
  readonly outcome: IpcInvokeOutcome;
  readonly details?: Record<string, unknown>;
  readonly command: string;

  constructor(command: string, info: IpcInvokeFailureInfo, cause?: unknown) {
    super(info.message);
    this.name = "IpcInvokeError";
    this.command = command;
    this.code = info.code;
    this.retryable = info.retryable;
    this.outcome = info.outcome;
    this.details = info.details;
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", {
        configurable: true,
        value: cause,
      });
    }
  }

  override toString(): string {
    return this.message;
  }
}

export function isUnsettledSaveError(
  error: unknown,
  command: string,
): error is IpcInvokeError {
  return (
    error instanceof IpcInvokeError &&
    error.command === command &&
    error.code === "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE" &&
    error.outcome === "failed" &&
    error.retryable === false
  );
}

/**
 * Read/derived work rejected by a destructive lifecycle is cancellation, not
 * an application failure. Callers that own optional/background projections
 * use this guard to avoid surfacing expected scope teardown as an error.
 */
export function isIpcLifecycleCancellation(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  while (current !== null && typeof current === "object") {
    if (seen.has(current)) return false;
    seen.add(current);
    // Lazy renderer chunks can carry the same typed IPC error through an
    // adapter boundary with a different constructor identity. The canonical
    // code remains the stable contract across those boundaries.
    const code =
      "code" in current
        ? (current as { readonly code?: unknown }).code
        : undefined;
    if (
      code === "IPC_READ_CANCELLED" ||
      code === "IPC_DERIVED_CANCELLED" ||
      code === "IPC_MUTATION_CANCELLED"
    ) {
      return true;
    }
    current =
      "cause" in current
        ? (current as { readonly cause?: unknown }).cause
        : undefined;
  }
  return false;
}

function classifyLegacyIpcError(
  message: string,
  command?: string,
  kind?: "conflict",
): IpcInvokeFailureInfo {
  const base = { message, outcome: "failed" as const };
  if (
    command === "external_mount_write_file" &&
    (kind === "conflict" || message === "EXTERNAL_MOUNT_WRITE_CONFLICT")
  ) {
    return { ...base, code: "EXTERNAL_MOUNT_WRITE_CONFLICT", retryable: false };
  }
  if (message.includes("WORKSPACE_SWITCHING")) {
    return { ...base, code: "WORKSPACE_SWITCHING", retryable: true };
  }
  if (message.includes("TIMELAPSE_APPEND_AUTHORITY_CHANGED")) {
    return {
      ...base,
      code: "TIMELAPSE_APPEND_AUTHORITY_CHANGED",
      retryable: false,
    };
  }
  if (message.includes("WORKSPACE_QUARANTINED")) {
    return { ...base, code: "WORKSPACE_QUARANTINED", retryable: false };
  }
  if (message.includes("NEX_EXISTENCE_SYNC_FAILED:")) {
    return { ...base, code: "NEX_EXISTENCE_SYNC_FAILED", retryable: true };
  }
  if (message.includes(`${CODEX_HISTORY_CONTENT_ADDED}:`)) {
    return { ...base, code: CODEX_HISTORY_CONTENT_ADDED, retryable: false };
  }
  if (/No workspace is open/i.test(message)) {
    return { ...base, code: "NO_WORKSPACE_OPEN", retryable: true };
  }
  if (message.includes("RERANKER_BUSY:")) {
    return { ...base, code: "RERANKER_BUSY", retryable: true };
  }
  if (message.includes("IPC_UNIMPLEMENTED:")) {
    return { ...base, code: "IPC_UNIMPLEMENTED", retryable: false };
  }
  if (message.includes("IPC_BACKEND_UNAVAILABLE:")) {
    return { ...base, code: "IPC_BACKEND_UNAVAILABLE", retryable: false };
  }
  if (message.includes("IPC_SECRETS_UNAVAILABLE")) {
    return { ...base, code: "IPC_SECRETS_UNAVAILABLE", retryable: false };
  }
  if (message.includes("IPC_READ_CANCELLED:")) {
    return { ...base, code: "IPC_READ_CANCELLED", retryable: true };
  }
  if (message.includes("IPC_DERIVED_CANCELLED:")) {
    return { ...base, code: "IPC_DERIVED_CANCELLED", retryable: true };
  }
  if (message.includes("IPC_MUTATION_CANCELLED:")) {
    return { ...base, code: "IPC_MUTATION_CANCELLED", retryable: true };
  }
  return { ...base, code: "UNKNOWN", retryable: false };
}

function normalizeIpcFailure(command: string, error: unknown): unknown {
  if (error instanceof IpcInvokeError) return error;
  // lint_text's `{type,data}` rejection is an intentional Tauri compatibility
  // exception. Preserve object rejects rather than wrapping them in Error.
  if (
    error !== null &&
    typeof error === "object" &&
    !(error instanceof Error)
  ) {
    return error;
  }

  const message = error instanceof Error ? error.message : String(error);
  const timeout = /^IPC timeout after (\d+)ms: /.exec(message);
  if (timeout) {
    return new IpcInvokeError(
      command,
      {
        code: "IPC_TIMEOUT",
        message,
        retryable: false,
        // The native operation retains its queue slot and may still commit.
        // Retrying automatically could therefore duplicate a mutation.
        outcome: "unknown",
        details: { timeoutMs: Number(timeout[1]) },
      },
      error,
    );
  }
  return new IpcInvokeError(command, classifyLegacyIpcError(message), error);
}

/**
 * Caller-side timeouts default to commands verified to be read-only.
 * Mutating and unknown commands await their actual native result because a
 * timeout cannot cancel native work and retrying an unknown outcome can
 * duplicate a write or publish the wrong workspace authority.
 */
const READ_ONLY_COMMAND_TIMEOUTS = new Map<string, number>([
  ["get_global_settings", IPC_TIMEOUT_MS],
  ["author_memory_settings_get", IPC_TIMEOUT_MS],
  ["author_memory_note_get", IPC_TIMEOUT_MS],
  ["mastra_memory_consent_status", IPC_TIMEOUT_MS],
  // モデル能力の registry の写し（PR-C2）：main が file を読んで返すだけの読み取り専用。
  // 載せないと mutation 扱いになり、timeout が無く、workspace 切替・終了の静止を待たせる。
  ["get_model_capability_snapshot", IPC_TIMEOUT_MS],
  ["narrative_extraction_capture_workspace_binding", IPC_TIMEOUT_MS],
  ["chronicle_temporal_inputs_read", IPC_TIMEOUT_MS],
  ["narrative_author_order_list", IPC_TIMEOUT_MS],
  ["validate_workspace_path", IPC_TIMEOUT_MS],
  ["list_backups", IPC_TIMEOUT_MS],
  ["list_system_fonts", IPC_TIMEOUT_MS],
  ["foreshadow_load_anchors_for_scene", IPC_TIMEOUT_MS],
  // 伏線 1 件の読み取り（ID で読む。書込みはしない）。
  ["foreshadow_get", IPC_TIMEOUT_MS],
  ["list_annotations_for_scene", IPC_TIMEOUT_MS],
  ["fts_search", IPC_TIMEOUT_MS],
  ["nir1_evidence_qualify", IPC_TIMEOUT_MS],
  ["nir1_pack_context", IPC_TIMEOUT_MS],
  ["nir1_entity_relation_bulk_review_list", IPC_TIMEOUT_MS],
  ["nir1_entity_relation_revision_read", IPC_TIMEOUT_MS],
  ["nir1_entity_relation_approved_codex_filter", IPC_TIMEOUT_MS],
  ["nir1_entity_relation_revision_read_current", IPC_TIMEOUT_MS],
  ["nir1_entity_relation_revision_restore", IPC_TIMEOUT_MS],
  ["nir1_change_review_read", IPC_TIMEOUT_MS],
  // M3 D3 の履歴の一覧（読み取りだけ）。載せないと mutation 扱いになり、timeout が無く、
  // 作品の切替・終了の静止を待たせる（src/lib/codexStateHistory.ts）。
  ["codex_state_history_list", IPC_TIMEOUT_MS],
  ["narrative_structure_health_list", IPC_TIMEOUT_MS],
  // chat IR (DR-CHATIR-S1-3): a read lane with a caller timeout. Left out, the
  // command would be a mutation: no timeout, and a hold on the workspace
  // switch and close quiescence. The route itself is closed (S1-A).
  ["chat_agent_ir_select", CHAT_AGENT_IR_TIMEOUT_MS],
  // The Mastra start settles when the whole turn does, so it is a mutation with
  // no caller timeout. Answer and cancel use the tracked turn-control lane below
  // to bypass queue slots while remaining visible to lifecycle drains.
  // CB-3: the author's screen reads a Scene's declaration state. It must not
  // wait behind a declare (a confirmation dialog of up to 60 s) in the
  // mutation queue.
  ["narrative_scene_body_declaration_state", IPC_TIMEOUT_MS],
  // These reads can legitimately include process/network startup or a model
  // cold-load, so retain the existing five-minute caller budget.
  ["detect_cli_binary", AI_IPC_TIMEOUT_MS],
  ["list_ai_models", AI_IPC_TIMEOUT_MS],
  ["list_cli_models", AI_IPC_TIMEOUT_MS],
  ["codex_app_list_models", AI_IPC_TIMEOUT_MS],
  ["semantic_search", AI_IPC_TIMEOUT_MS],
  ["semantic_reranker_shadow_score", AI_IPC_TIMEOUT_MS],
  ["codex_semantic_search", AI_IPC_TIMEOUT_MS],
  ["events_semantic_search", AI_IPC_TIMEOUT_MS],
  ["chat_message_search", AI_IPC_TIMEOUT_MS],
  ["segment_bunsetsu", AI_IPC_TIMEOUT_MS],
  ["extract_codex_entity_seeds", AI_IPC_TIMEOUT_MS],
  ["vivliostyle_detect", AI_IPC_TIMEOUT_MS],
]);

// An update check only reads remote availability and updates ephemeral updater
// metadata. It must not hold document close open if its network request fails.
// Keep its existing no-timeout caller behavior; download/install remain writes.
const NON_PERSISTENT_READ_COMMANDS = new Set(["updater_check"]);

/**
 * Rebuildable semantic indexes are not manuscript authority. Rust pins every
 * request to the Database/cache epoch captured at command start, and its
 * content-hash checks make a late result safe. Keep these jobs in a bounded
 * background lane so a project backfill cannot occupy every native slot or
 * hold strict document quiescence open during exit/workspace switching.
 */
const DERIVED_INDEX_COMMANDS = new Set([
  "semantic_index_scene",
  "semantic_reindex_all",
  "codex_index_entry",
  "codex_reindex_all",
  "events_index_entry",
  "events_reindex_all",
  "chat_index_message",
  "chat_reindex_all",
  "related_scenes_begin",
  "related_scenes_continue",
  "related_scenes_graph_continue",
]);

const AUDIT_EXPORT_READ_COMMANDS = new Set([
  "ai_audit_read_snapshot",
  "ai_audit_verify",
  "chronicle_ai_event_list",
]);

function sqlCodeOnly(sql: string): string | null {
  let code = "";
  let index = 0;

  while (index < sql.length) {
    const current = sql[index]!;
    const next = sql[index + 1];
    if (current === "-" && next === "-") {
      index += 2;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") {
        index++;
      }
      code += " ";
      continue;
    }
    if (current === "/" && next === "*") {
      const commentEnd = sql.indexOf("*/", index + 2);
      if (commentEnd < 0) return null;
      index = commentEnd + 2;
      code += " ";
      continue;
    }
    if (
      current === "'" ||
      current === '"' ||
      current === "`" ||
      current === "["
    ) {
      const closing = current === "[" ? "]" : current;
      index++;
      let closed = false;
      while (index < sql.length) {
        if (sql[index] !== closing) {
          index++;
          continue;
        }
        if (sql[index + 1] === closing) {
          index += 2;
          continue;
        }
        index++;
        closed = true;
        break;
      }
      if (!closed) return null;
      code += " ";
      continue;
    }
    code += current;
    index++;
  }

  return code;
}

function isReadOnlyDbExecute(
  args: Record<string, unknown> | undefined,
): boolean {
  const sql = args?.sql;
  const method = args?.method;
  if (
    typeof sql !== "string" ||
    !["all", "get", "values"].includes(String(method))
  ) {
    return false;
  }
  const code = sqlCodeOnly(sql);
  if (code === null) return false;
  const normalized = code.trim();
  if (!/^(?:SELECT|WITH)\b/i.test(normalized)) return false;
  return !/\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|ANALYZE|PRAGMA)\b/i.test(
    normalized,
  );
}

function callerTimeoutForCommand(
  command: string,
  args?: Record<string, unknown>,
): number | null {
  if (command === "db_execute" && isReadOnlyDbExecute(args)) {
    return IPC_TIMEOUT_MS;
  }
  if (
    AGENT_RUN_NOTIFY_ENABLED &&
    (command === AGENT_RUN_INTERRUPTED_STATUS_COMMAND ||
      command === AGENT_RUN_INTERRUPTED_CONTENT_COMMAND)
  ) {
    return IPC_TIMEOUT_MS;
  }
  return READ_ONLY_COMMAND_TIMEOUTS.get(command) ?? null;
}

/**
 * The settle form of `related_scenes_graph_continue` (CP-3a, DR-CP3A-45) ends
 * the Graph await that occupies the single derived slot. Queued behind that
 * await it could never reach Native in time to end it, so it takes the same
 * lane as `related_scenes_release`: no new command, the lane follows the args.
 */
function isRelatedScenesGraphSettle(
  command: string,
  args?: Record<string, unknown>,
): boolean {
  return (
    command === "related_scenes_graph_continue" && args?.settle !== undefined
  );
}

/**
 * RS-JOIN (DR-RSJ-2): the IR continue and the Graph await of one Related
 * Scenes operation share its ticket as their derived pair, so the Graph await
 * runs beside the IR continue instead of after it (`ipcQueue.ts`).
 */
function derivedPairForCommand(
  command: string,
  args?: Record<string, unknown>,
): string | null {
  return (command === "related_scenes_continue" ||
    command === "related_scenes_graph_continue") &&
    typeof args?.operationTicket === "string"
    ? args.operationTicket
    : null;
}

function ipcCategoryForCommand(
  command: string,
  args?: Record<string, unknown>,
): "mutation" | "read" | "derived" {
  if (isRelatedScenesGraphSettle(command, args)) return "mutation";
  if (DERIVED_INDEX_COMMANDS.has(command)) return "derived";
  if (NON_PERSISTENT_READ_COMMANDS.has(command)) return "read";
  if (AUDIT_EXPORT_READ_COMMANDS.has(command)) return "read";
  return callerTimeoutForCommand(command, args) === null ? "mutation" : "read";
}

function relatedScenesPendingTicket(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const ir = (value as { readonly ir?: unknown }).ir;
  if (ir === null || typeof ir !== "object" || Array.isArray(ir)) return null;
  const pending = ir as {
    readonly status?: unknown;
    readonly operationTicket?: unknown;
  };
  return pending.status === "pending" &&
    typeof pending.operationTicket === "string" &&
    pending.operationTicket.trim().length > 0
    ? pending.operationTicket
    : null;
}

/**
 * A lifecycle can detach the renderer caller while Native finishes a begin
 * against its pinned scope. If that late result allocated a ticket, release it
 * through the normal mutation path because no feature session can bind it.
 */
function createRelatedScenesBeginLateResultCleanup() {
  const unset = Symbol("related-scenes-begin-result-unset");
  let result: unknown | typeof unset = unset;
  let lifecycleCancelled = false;
  let releaseStarted = false;

  const releaseIfOrphaned = () => {
    if (!lifecycleCancelled || result === unset || releaseStarted) return;
    const operationTicket = relatedScenesPendingTicket(result);
    if (operationTicket === null) return;
    releaseStarted = true;
    void invoke("related_scenes_release", { operationTicket }).catch(
      (error: unknown) => {
        console.warn(
          "[tauri] Late Related Scenes ticket release failed",
          error,
        );
      },
    );
  };

  return {
    observeResult(value: unknown): void {
      result = value;
      releaseIfOrphaned();
    },
    observeCallerFailure(error: unknown): void {
      if (!isIpcLifecycleCancellation(error)) return;
      lifecycleCancelled = true;
      releaseIfOrphaned();
    },
  };
}

let browserMock: BrowserMock | null = null;
let browserMockReady: Promise<BrowserMock> | null = null;

export function installBrowserMock(mock: BrowserMock): void {
  browserMock = mock;
  browserMockReady = Promise.resolve(mock);
}

function getBrowserMock(): Promise<BrowserMock> {
  if (browserMock) return Promise.resolve(browserMock);
  if (!browserMockReady) {
    browserMockReady = import("./browser-mock").then(async (m) => {
      // Node-side integration tests seed protected domain rows through the
      // Drizzle fixture surface. Keep that fixture-only escape hatch scoped to
      // Vitest's lazy BrowserMock; production BrowserRuntime instances still
      // create their mock with the default fail-closed Writer Authority.
      const allowProtectedWriterTestFixtures =
        typeof process !== "undefined" && process.env?.NODE_ENV === "test";
      browserMock = await m.createBrowserMock({
        allowProtectedWriterTestFixtures,
      });
      return browserMock;
    });
  }
  return browserMockReady;
}

/**
 * Listen to a Tauri event (or browser CustomEvent in non-Tauri env).
 * Returns an unlisten function.
 */
export async function listen<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => void> {
  if (isTauri()) {
    const { listen: tauriListen } = await import("@tauri-apps/api/event");
    return tauriListen<T>(event, (e) => handler(e.payload));
  }
  if (isElectron()) {
    // bridge.listen は同期 unlisten 返し（§5.4 — ここで Promise 化）。
    // allowlist（electron/shared/ipcContract.ts の列挙制）外のチャネルは
    // preload が throw し、この async 関数の reject になる。
    return electronBridge().listen(event, (payload) => {
      handler(payload as T);
    });
  }
  // Browser fallback: use CustomEvent
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<T>).detail;
    handler(detail);
  };
  window.addEventListener(event, listener);
  return () => window.removeEventListener(event, listener);
}

/**
 * Emit a Tauri event to all windows (or a browser CustomEvent in non-Tauri env).
 * Tauri v2 の emit は全ウィンドウへ配信される（external_mount/watch.rs と同契約）。
 * ブラウザ fallback は同一窓内のみ（ブラウザにマルチウインドウ配信は無い）。
 */
export async function emit<T = unknown>(
  event: string,
  payload?: T,
): Promise<void> {
  if (isTauri()) {
    const { emit: tauriEmit } = await import("@tauri-apps/api/event");
    await tauriEmit(event, payload);
    return;
  }
  if (isElectron()) {
    // main が allowlist 検証のうえ全窓へ broadcast（自己配信含む =
    // Tauri v2 の emit 契約と同じ。§7.1）。
    await electronBridge().emit(event, payload);
    return;
  }
  window.dispatchEvent(new CustomEvent(event, { detail: payload }));
}

type MastraAgentTurnControlCommand =
  | "mastra_agent_turn_answer"
  | "mastra_agent_turn_cancel";

export function invokeMastraAgentTurnControl<T = unknown>(
  cmd: MastraAgentTurnControlCommand,
  args?: Record<string, unknown>,
): Promise<T> {
  return invokeCommand<T>(cmd, args, true);
}

interface IpcDispatchGuard<T> {
  allow: () => boolean;
  cancelledValue: T;
}

export function invoke(
  cmd: "related_scenes_begin",
  args?: Record<string, unknown>,
): Promise<RelatedScenesBeginResponse>;
export function invoke<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
  guard?: IpcDispatchGuard<T>,
): Promise<T>;
export function invoke<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
  guard?: IpcDispatchGuard<T>,
): Promise<T> {
  return invokeCommand<T>(cmd, args, false, guard);
}

function enqueueCommand<T>(
  cmd: string,
  run: () => Promise<T>,
  timeoutMs: number | null,
  category: "mutation" | "read" | "derived",
  pair: string | null,
  urgentMutation: boolean,
  guard?: IpcDispatchGuard<T>,
): Promise<T> {
  if (!urgentMutation) {
    // A turn withdrawn while queued never reaches the bridge. Its local
    // cancellation is a settled admission decision for lifecycle drains.
    const dispatch = guard
      ? () => (guard.allow() ? run() : Promise.resolve(guard.cancelledValue))
      : run;
    return enqueueIpc(cmd, dispatch, timeoutMs, category, pair);
  }
  if (AGENT_RUN_NOTIFY_ENABLED && isAgentRunTrackedMutation(cmd)) {
    // This idempotent mutation can ignore late replies. Give main's 5 s
    // deadline time to settle before releasing the caller and drain at 10 s.
    return enqueueTrackedMutationIpc(cmd, run, IPC_TIMEOUT_MS);
  }
  if (
    cmd === "mastra_agent_turn_answer" ||
    cmd === "mastra_agent_turn_cancel"
  ) {
    return enqueueTrackedMutationIpc(cmd, run);
  }
  return Promise.reject(new Error(`Unsupported turn-control command: ${cmd}`));
}

async function invokeCommand<T = unknown>(
  cmd: string,
  args: Record<string, unknown> | undefined,
  urgentMutation: boolean,
  guard?: IpcDispatchGuard<T>,
): Promise<T> {
  // DA-2b の PUB-G 前の必須 3（DR-DA2B-R22、R25）：閉なら（lazy な状態の表示が台帳の
  // 関数を global に置いたら）、Main の gate が拒否する command を IPC に出さず、Main と
  // 同じ文で拒否する（どの transport でも）。防御は Main の gate と Native のまま。定数が
  // false の間はこの分岐ごと消える。台帳は起動時の chunk に載せない
  // （`src/features/profile-egress/profileEgressClosure.ts`）。
  if (PROFILE_ACTIVATION_UI_ENABLED) {
    const refusal =
      globalThis.__grimodexProfileEgressLocalRefusal?.(cmd) ?? null;
    if (refusal !== null) {
      throw new IpcInvokeError(cmd, classifyLegacyIpcError(refusal));
    }
  }
  const agentRunTrackedMutation =
    AGENT_RUN_NOTIFY_ENABLED && isAgentRunTrackedMutation(cmd);
  urgentMutation ||= agentRunTrackedMutation;
  if (isTauri()) {
    if (!agentRunTrackedMutation)
      console.debug(`[tauri] invoke: ${cmd} (native)`);
    const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
    const ms = callerTimeoutForCommand(cmd, args);
    try {
      return await enqueueCommand(
        cmd,
        () => tauriInvoke<T>(cmd, args),
        ms,
        ipcCategoryForCommand(cmd, args),
        null,
        urgentMutation,
        guard,
      );
    } catch (error) {
      throw normalizeIpcFailure(cmd, error);
    }
  }
  if (isElectron()) {
    if (!agentRunTrackedMutation)
      console.debug(`[tauri] invoke: ${cmd} (electron)`);
    const bridge = electronBridge();
    const ms = callerTimeoutForCommand(cmd, args);
    const lateBeginCleanup =
      cmd === "related_scenes_begin"
        ? createRelatedScenesBeginLateResultCleanup()
        : null;
    try {
      return await enqueueCommand(
        cmd,
        async () => {
          const envelope = await bridge.invoke<T>(cmd, args);
          if (!envelope.ok) {
            // lint_text の LintError は Tauri が object（{type,data}）で
            // serialize する唯一のコマンド。互換性のため raw object のまま。
            if (envelope.errorValue !== undefined) {
              throw envelope.errorValue;
            }
            const info = envelope.errorInfo
              ? {
                  code: envelope.errorInfo.code,
                  // The legacy wire remains the displayed/stringified value.
                  // `errorInfo.message` is expected to match but must not
                  // silently change compatibility behavior if it drifts.
                  message: envelope.error,
                  retryable: envelope.errorInfo.retryable,
                  outcome: envelope.errorInfo.outcome,
                  details: envelope.errorInfo.details,
                }
              : classifyLegacyIpcError(envelope.error, cmd, envelope.kind);
            throw new IpcInvokeError(cmd, info);
          }
          lateBeginCleanup?.observeResult(envelope.value);
          return envelope.value;
        },
        ms,
        ipcCategoryForCommand(cmd, args),
        derivedPairForCommand(cmd, args),
        urgentMutation,
        guard,
      );
    } catch (error) {
      const normalized = normalizeIpcFailure(cmd, error);
      lateBeginCleanup?.observeCallerFailure(normalized);
      throw normalized;
    }
  }
  const ms = callerTimeoutForCommand(cmd, args);
  try {
    return await enqueueCommand(
      cmd,
      async () => {
        const mock = await getBrowserMock();
        return mock.invoke<T>(cmd, args);
      },
      ms,
      ipcCategoryForCommand(cmd, args),
      null,
      urgentMutation,
      guard,
    );
  } catch (error) {
    throw normalizeIpcFailure(cmd, error);
  }
}

export interface CaptureCurrentChatInputSubmission {
  submissionId: string;
  messageId: string;
  chatSessionId: string;
  sceneId: string;
  content: string;
  createdAt: string;
}

export interface CaptureCurrentChatInputReceipt {
  status: "accepted";
  projectId: string;
  chatSessionId: string;
  sceneId: string;
  messageId: string;
}

export interface LegacyOnlyChatInputResult {
  status: "legacy-only";
}

export interface CancelCurrentChatInputReceipt {
  status: "cancelled" | "not-current" | "not-found";
  submissionId: string;
  messageId: string;
}

export interface RetireCurrentChatInputReceipt {
  status: "retired" | "not-current";
  chatSessionId: string;
}

export function retireCurrentChatInput(
  chatSessionId: string,
): Promise<RetireCurrentChatInputReceipt | LegacyOnlyChatInputResult> {
  return invoke("retire_current_chat_input", { chatSessionId });
}

export function captureCurrentChatInput(
  submission: CaptureCurrentChatInputSubmission,
): Promise<CaptureCurrentChatInputReceipt | LegacyOnlyChatInputResult> {
  return invoke("capture_current_chat_input", { submission });
}

export function cancelCurrentChatInput(
  submission: Omit<CaptureCurrentChatInputSubmission, "content" | "createdAt">,
): Promise<CancelCurrentChatInputReceipt> {
  return invoke("cancel_current_chat_input", { submission });
}
