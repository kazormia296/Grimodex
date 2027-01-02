/**
 * typed IPC ブリッジの契約実体（設計書 §5.2 / §5.4、Phase 2 S4）。
 *
 * - **envelope 方式**: Electron の `ipcMain.handle` の throw は
 *   `"Error invoking remote method …"` プレフィックスでワイヤを汚すため、
 *   main は決して throw せず `{ ok, value | error }` を resolve する。
 *   renderer 側（src/lib/tauri.ts の electron 分岐、S5）が typed
 *   `IpcInvokeError` に解封する。`message` / `toString()` は旧 `error`
 *   文字列を維持し、`WORKSPACE_SWITCHING` 等の既存部分一致判定を保存する。
 * - **コマンド表**: Phase 2 の napi 垂直スライス 12 コマンドを起点に、Phase 3 の
 *   バッチごとに段階拡張する。引数アダプタ（Tauri の camelCase→snake_case
 *   自動変換の写像）はコマンドごとに明示する。この表が実装済みコマンド写像の
 *   正本になる（全145コマンドの静的棚卸し正本は docs のコマンド台帳）。
 * - **イベント allowlist**: 前方一致ではなく列挙制。listen は全イベントを
 *   受け付けるが、emit / backend 配信は送信元別の allowlist で制限する（§5.4）。
 *
 * このモジュールは main / preload の両方にバンドルされるため、electron にも
 * Node 組み込みにも依存しない純粋モジュールに保つ（vitest.electron.config.ts
 * の node 環境単体テスト対象）。
 */

// ─────────────────────────────────────────────────────────────────────────────
// envelope
// ─────────────────────────────────────────────────────────────────────────────

import {
  AI_KEY_DESTINATION_CHANGED,
  AI_SETTINGS_CONFLICT,
} from "./aiSettingsRoute.js";
import { saveAiSettings } from "./aiSettingsSave.js";
import {
  RELATED_RULE_SCENE_LIMITS,
  type RelatedRuleScene,
  type RelatedScenesBeginResponse,
} from "./relatedScenesSearchWire.js";
import {
  MAX_REMOVED_FORESHADOW_ID_LENGTH,
  MAX_REMOVED_FORESHADOW_MARKS,
} from "./removedForeshadowMarks.js";
import {
  containsAgentSettingKey,
  findInvalidAgentSettingChanges,
} from "./agentSettingCatalog.js";
import {
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_CHANGED_EVENT,
  AGENT_APPROVAL_GET_COMMAND,
} from "./agentApprovalChannel.js";
import type {
  AgentApprovalAnswerResult,
  AgentApprovalBeginResult,
  AgentApprovalGetResult,
} from "./agentApprovalWire.js";
import {
  AGENT_RUN_CHECKPOINT_COMMAND,
  type AgentRunCheckpointResponse,
} from "./agentRunCheckpointWire.js";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  type AgentRunNotifyResponse,
} from "./agentRunLifecycleWire.js";
import type {
  AgentRunResumeCommand,
  AgentRunResumeResponses,
} from "./agentRunResumeWire.js";
import {
  isAuthorMemorySettingChange,
  type AuthorMemorySettingChange,
} from "./authorMemorySettings.js";
import {
  assertNoHumanApprovalInRequest,
  assertNoHumanApprovalKey,
  MAIN_EVENT_UPDATE_APPROVAL_SIDECAR,
  readMainEventUpdateApproval,
} from "./humanApprovalGuard.js";
import { MODEL_CAPABILITY_SNAPSHOT_COMMAND } from "./modelCapabilitySnapshotWire.js";
import {
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_CANCEL_COMMAND,
  MASTRA_AGENT_TURN_START_COMMAND,
} from "./mastraAgentTurnWire.js";
import { validateAiAuditInjectedInput } from "./aiAuditEvents.js";
import { nir1LocalAuditReservedField } from "./nir1LocalAuditNamespace.js";
import {
  PROFILE_ACTIVATION_REQUEST_COMMAND,
  PROFILE_EGRESS_STATE_EVENT,
  PROFILE_EGRESS_STATUS_COMMAND,
} from "./profileEgressStatusWire.js";
import {
  REPORT_UNSAVED_EDITS_COMMAND,
  UNSAVED_EDITS_RETAINED_EVENT,
} from "./unsavedEditsWire.js";
import { parseWorkspaceRestoreOutcome } from "./workspaceRestoreOutcome.js";

export type IpcErrorCode =
  | typeof AI_SETTINGS_CONFLICT
  | typeof AI_KEY_DESTINATION_CHANGED
  | "WORKSPACE_SWITCHING"
  | "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE"
  | "TIMELAPSE_APPEND_AUTHORITY_CHANGED"
  | "WORKSPACE_QUARANTINED"
  | "WORKSPACE_SAFE_MODE"
  | "NO_WORKSPACE_OPEN"
  | "RERANKER_BUSY"
  | "IPC_UNIMPLEMENTED"
  | "IPC_BACKEND_UNAVAILABLE"
  | "IPC_SECRETS_UNAVAILABLE"
  | "IPC_DERIVED_CANCELLED"
  | "UNKNOWN";

export type IpcErrorOutcome = "failed" | "unknown";

export interface IpcErrorInfo {
  code: IpcErrorCode;
  message: string;
  retryable: boolean;
  /**
   * `unknown` means the caller stopped waiting but the native operation may
   * still complete. Main-process failures are always `failed`; renderer-side
   * IPC timeouts use `unknown`.
   */
  outcome: IpcErrorOutcome;
  details?: Record<string, unknown>;
}

export type Envelope<T = unknown> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: string;
      kind?: "conflict";
      /** Typed wire for new callers; `error` remains for legacy substring checks. */
      errorInfo?: IpcErrorInfo;
      /**
       * Tauri がエラーを **object** で serialize するコマンド（現状 lint_text の
       * `LintError` = `{type, data}` のみ）の reject 値。renderer 側の解封は
       * `errorValue` は raw object のまま throw する — FE `formatLintError`
       * の `{type, data}` 分岐を保存するため（§5.2 の例外規定）。
       */
      errorValue?: unknown;
    };

export type RecoveryCandidateKind =
  | "automatic-backup"
  | "manual-backup"
  | "migration-snapshot";

export type RecoveryChecksumStatus = "verified" | "unverified" | "invalid";

export interface RecoveryCandidate {
  id: string;
  kind: RecoveryCandidateKind;
  createdAt: string;
  schemaVersion: number | null;
  appVersion: string | null;
  sizeBytes: number;
  checksumStatus: RecoveryChecksumStatus;
}

export interface MigrationReceipt {
  fromSchema: number;
  toSchema: number;
  receiptPath: string;
  recovered: boolean;
  errorCode?: string;
}

export interface OpenWorkspacePayload {
  name: string;
  isExisting: boolean;
  workspaceId: string;
}

export interface WorkspaceLifecycleOpenProof {
  schemaVersion: 1;
  revision: number;
  status: "ready";
  bindingToken: string;
  activation: "ready";
}

export type WorkspaceOpenOutcome =
  | {
      status: "ready";
      workspace: OpenWorkspacePayload;
      lifecycle?: WorkspaceLifecycleOpenProof;
    }
  | {
      status: "migrated";
      workspace: OpenWorkspacePayload;
      migration: MigrationReceipt;
      lifecycle?: WorkspaceLifecycleOpenProof;
    }
  | {
      status: "recovery-required";
      reason: string;
      errorCode: string;
      snapshotId?: string;
      candidates: RecoveryCandidate[];
    }
  | {
      status: "safe-mode";
      reason: string;
      candidates: RecoveryCandidate[];
    };

/**
 * dispatchInvoke の catch に「object reject へ復元せよ」と伝えるためのラッパー。
 * `message` には人間可読な文字列（= error フィールド）を残す。
 */
export class WireErrorValue extends Error {
  constructor(
    public readonly value: unknown,
    message: string,
  ) {
    super(message);
    this.name = "WireErrorValue";
  }
}

// Electron main attaches the approval it issued with these (DR-AWA-11-3).
export {
  attachMainEventUpdateApproval,
  MAIN_EVENT_UPDATE_APPROVAL_SIDECAR,
  readMainEventUpdateApproval,
  type AgentEventUpdateApproval,
} from "./humanApprovalGuard.js";

/**
 * 未知コマンドの安定マーカー（§4.3）。renderer 側の debugLog 集計
 * （A6 fail-soft 監査 / Phase 3 の優先順位付け実測データ）が前方一致で拾う。
 */
export const IPC_UNIMPLEMENTED_MARKER = "IPC_UNIMPLEMENTED:";

/** napi Backend (.node) のロードに失敗した状態で napi コマンドを呼んだ場合。 */
export const IPC_BACKEND_UNAVAILABLE_MARKER = "IPC_BACKEND_UNAVAILABLE:";

/** A CLI subprocess may not start without a durable audit dispatch proof. */
export const AI_AUDIT_DISPATCH_PRECONDITION_FAILED_MARKER =
  "AI_AUDIT_DISPATCH_PRECONDITION_FAILED:";

export function unimplementedError(cmd: string): string {
  return `${IPC_UNIMPLEMENTED_MARKER} ${cmd}`;
}

/**
 * reject 文字列への正規化。`Error` は message のみ（`String(err)` だと
 * `"Error: "` プレフィックスが乗りワイヤを汚す）。napi の `napi::Error` は
 * `AppError` の Display（`{e:#}` 整形済み anyhow 文字列）が message に
 * そのまま入っているので、これで Tauri ワイヤと同形になる。
 */
export function toErrorString(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === "string" ? e : String(e);
}

/**
 * Derive typed information only for stable, public error markers. Unknown
 * backend prose remains on the legacy wire and is normalized by the renderer
 * to `UNKNOWN` without guessing from unstable wording.
 */
export function classifyKnownIpcError(
  message: string,
): IpcErrorInfo | undefined {
  const base = {
    message,
    outcome: "failed" as const,
  };
  if (
    message === AI_SETTINGS_CONFLICT ||
    message === AI_KEY_DESTINATION_CHANGED
  ) {
    return { ...base, code: message, retryable: false };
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
  // Held until restart: retrying cannot clear it, unlike a workspace switch.
  if (message.includes("WORKSPACE_QUARANTINED")) {
    return { ...base, code: "WORKSPACE_QUARANTINED", retryable: false };
  }
  if (message.includes("WORKSPACE_SAFE_MODE")) {
    return { ...base, code: "WORKSPACE_SAFE_MODE", retryable: false };
  }
  if (/No workspace is open/i.test(message)) {
    return { ...base, code: "NO_WORKSPACE_OPEN", retryable: true };
  }
  if (message.includes("RERANKER_BUSY:")) {
    return { ...base, code: "RERANKER_BUSY", retryable: true };
  }
  if (message.includes(IPC_UNIMPLEMENTED_MARKER)) {
    return { ...base, code: "IPC_UNIMPLEMENTED", retryable: false };
  }
  if (message.includes(IPC_BACKEND_UNAVAILABLE_MARKER)) {
    return { ...base, code: "IPC_BACKEND_UNAVAILABLE", retryable: false };
  }
  if (message.includes("IPC_SECRETS_UNAVAILABLE")) {
    return { ...base, code: "IPC_SECRETS_UNAVAILABLE", retryable: false };
  }
  if (message.includes("IPC_DERIVED_CANCELLED:")) {
    return { ...base, code: "IPC_DERIVED_CANCELLED", retryable: true };
  }
  return undefined;
}

function failureEnvelope(
  error: string,
  errorValue?: unknown,
): Extract<Envelope, { ok: false }> {
  const errorInfo = classifyKnownIpcError(error);
  return {
    ok: false,
    error,
    ...(errorInfo ? { errorInfo } : {}),
    ...(errorValue !== undefined ? { errorValue } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// ipc チャネル名（grim: プレフィックスで renderer 側イベント名と衝突させない）
// ─────────────────────────────────────────────────────────────────────────────

export const IPC = {
  /** invoke ルーター（ipcMain.handle、返り値は必ず Envelope）。 */
  invoke: "grim:invoke",
  /** main → renderer のイベント配信（preload がチャネル多重化する）。 */
  event: "grim:event",
  /** renderer 発 emit（ipcMain.on、main が allowlist 検証 → 全窓 broadcast）。 */
  emit: "grim:emit",
  /** windowControls（min/max/close/fullscreen と状態取得）。 */
  windowControl: "grim:window-control",
  /** main → renderer: resize / maximize 状態変化の通知（main 側配線は S6）。 */
  windowResized: "grim:window-resized",
  /** main → preload: 終了の問い合わせ（CloseRequest）。 */
  closeRequested: "grim:close-requested",
  /** preload → main: 同じ問い合わせへの応答（CloseReply）。 */
  closeReply: "grim:close-reply",
  /**
   * renderer → main: onCloseRequested ハンドラ登録数の通知（payload: number）。
   * 未登録や担当の交替では終了を通さない。
   */
  closeHandlerChanged: "grim:close-handler-changed",
  dialogOpenFolder: "grim:dialog-open-folder",
  dialogOpenFile: "grim:dialog-open-file",
  /** User-picked Web Editor handoffをmain側の固定上限内で読み込む。 */
  dialogOpenWebEditorHandoff: "grim:dialog-open-web-editor-handoff",
  fsReadTextFile: "grim:fs-read-text-file",
  fsReadDir: "grim:fs-read-dir",
  openExternal: "grim:open-external",
  getVersion: "grim:get-version",
  /** 起動時 GPU 状態から WebGL2 が blocklist／無効化で確定しているかを返す（boolean）。 */
  getWebGl2GpuBlocked: "grim:get-webgl2-gpu-blocked",
  setZoomFactor: "grim:set-zoom-factor",
  /** パネル別窓（§6.5）。main 側実装は S7（S4 は IPC_UNIMPLEMENTED スタブ）。 */
  panelOpen: "grim:panel-open",
  panelFocus: "grim:panel-focus-by-label",
  panelExists: "grim:panel-exists-by-label",
} as const;

export type CloseRequest =
  | { requestId: number; phase: "request" | "continue" | "cancel" }
  | { requestId: number; phase: "final"; discard: boolean };
export type CloseReply = CloseRequest & { veto: boolean };
export type CloseControl =
  | { requestId: number; phase: "continue"; discard: boolean }
  | { requestId: number; phase: "cancel" };

function isCloseMessage(value: unknown, control: boolean): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const message = value as Record<string, unknown>;
  const { requestId, phase } = message;
  const keys = Object.keys(message);
  const needsChoice = phase === (control ? "continue" : "final");
  return (
    keys.includes("requestId") &&
    typeof requestId === "number" &&
    Number.isSafeInteger(requestId) &&
    requestId > 0 &&
    keys.includes("phase") &&
    (phase === "cancel" ||
      phase === "continue" ||
      (!control && (phase === "request" || phase === "final"))) &&
    (control || (keys.includes("veto") && typeof message.veto === "boolean")) &&
    (!needsChoice ||
      (keys.includes("discard") && typeof message.discard === "boolean")) &&
    keys.length === (control ? 2 : 3) + Number(needsChoice)
  );
}

export function isCloseReply(value: unknown): value is CloseReply {
  return isCloseMessage(value, false);
}

export function isCloseControl(value: unknown): value is CloseControl {
  return isCloseMessage(value, true);
}

// ─────────────────────────────────────────────────────────────────────────────
// イベントチャネル allowlist（列挙制、§5.4）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * renderer が全窓へ配信できるイベント。送信元窓を含む自己配信が必要な
 * Codex 窓間同期だけを許可する。
 */
export const RENDERER_EVENT_CHANNEL_ALLOWLIST = [
  "codex:data-changed",
  "codex:lock-event",
  "codex:select-entry",
] as const;

/**
 * native backend と main 内の trusted manager が発行するイベント。renderer
 * の `emit` からは送信できない。
 */
export const BACKEND_EVENT_CHANNEL_ALLOWLIST = [
  // AI ストリーミング（ai.rs / ai_responses.rs / cli_ai.rs の
  // format!("{prefix}:stream-…") 展開形）
  "chat:stream-chunk",
  "chat:stream-done",
  "chat:stream-error",
  "cli:stream-chunk",
  "cli:stream-done",
  "cli:stream-error",
  "inline-ai:stream-chunk",
  "inline-ai:stream-done",
  "inline-ai:stream-error",
  // backend / trusted manager 発: license / post_effect / semantic / vivliostyle
  "license:state_changed",
  "post_effect:progress",
  "post_effect:partial",
  "post_effect:done",
  "post_effect:error",
  "semantic:model_download_progress",
  "semantic:reindex_progress",
  "related-scenes:invalidated",
  "related-scenes:index-ready",
  // CP-3a: the Graph owner's "a late result is now cached" notice (CP2a-D11).
  "related-scenes:graph-ready",
  "vivliostyle:log",
  "vivliostyle:done",
  "vivliostyle:error",
  "vivliostyle:preview-exited",
  // external-mount watcher（useExternalMountListener.ts）
  "external-mount://file-added",
  "external-mount://file-changed",
  "external-mount://file-removed",
  "external-mount://file-renamed",
  // napi の TSFn end-to-end 実証チャネル（§7.1、FE 購読者なし）
  "backend:ready",
  "workspace:opened",
  // Shared lifecycle snapshot projection.  Native emits the raw observer
  // event; main validates and forwards only the strict opaque DTO.
  "workspace:lifecycle-state",
  // Codex App Server main-only normalized event envelope.
  "codex-app:event",
] as const;

/** Electron main 専用のイベント。renderer / backend callback からは送れない。 */
export const MASTRA_AGENT_TURN_PROGRESS_EVENT = "mastra:agent-turn-progress";
/** Main asks the renderer to run one UI tool; the event carries its bounded arguments. */
export const MASTRA_AGENT_TURN_QUESTION_EVENT = "mastra:agent-turn-question";
/** Main reports a completed write to the originating renderer without its body. */
export const MASTRA_AGENT_WRITE_COMPLETED_EVENT =
  "mastra:agent-write-completed";

export interface MastraAgentWriteCompletedEvent {
  readonly targetId: string;
  readonly undoId: string;
}

const MASTRA_AGENT_WRITE_EVENT_ID_UTF16_MAX = 200;

/** Parse the exact identifier-only completion event payload. */
export function parseMastraAgentWriteCompletedEvent(
  value: unknown,
): MastraAgentWriteCompletedEvent | null {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  ) {
    return null;
  }
  const payload = value as Record<string, unknown>;
  const keys = Object.keys(payload);
  const validId = (id: unknown): id is string => {
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      id.length > MASTRA_AGENT_WRITE_EVENT_ID_UTF16_MAX ||
      id.trim() !== id
    ) {
      return false;
    }
    for (const character of id) {
      const code = character.charCodeAt(0);
      if (code < 32 || code === 127) return false;
    }
    return true;
  };
  if (
    keys.length !== 2 ||
    !keys.includes("targetId") ||
    !keys.includes("undoId") ||
    !validId(payload.targetId) ||
    !validId(payload.undoId)
  ) {
    return null;
  }
  return { targetId: payload.targetId, undoId: payload.undoId };
}

export const MAIN_EVENT_CHANNEL_ALLOWLIST = [
  AGENT_APPROVAL_CHANGED_EVENT,
  MASTRA_AGENT_TURN_QUESTION_EVENT,
  MASTRA_AGENT_WRITE_COMPLETED_EVENT,
  // Mastra agent turn progress goes from Main to the window that started the
  // turn. Only `response-text` carries reply text; the rest is numeric /
  // identifier-only.
  MASTRA_AGENT_TURN_PROGRESS_EVENT,
  // electron-updater の byte progress（Phase 4）
  "updater:download-progress",
  // Web Editor handoff deep link: UIを開く合図のみ。path/contentは含めない。
  "web-editor-handoff:requested",
  // DA-2 (DR-DA2-9): the profile egress state, a closed union without
  // plaintext or ids. Main sends it itself, so it is not a backend event and
  // the profile gate's backend-event filter does not apply.
  PROFILE_EGRESS_STATE_EVENT,
  // PUB-G #36 (DR-PUBG-36-1): a window whose owner chose "go back" before a
  // fatal exit is told to show a sticky "copy your text out" notice.
  UNSAVED_EDITS_RETAINED_EVENT,
] as const;

/** listen 用の全イベント一覧。送信元別 allowlist の union。 */
export const EVENT_CHANNEL_ALLOWLIST: readonly string[] = [
  ...BACKEND_EVENT_CHANNEL_ALLOWLIST,
  ...MAIN_EVENT_CHANNEL_ALLOWLIST,
  ...RENDERER_EVENT_CHANNEL_ALLOWLIST,
];

const EVENT_CHANNEL_SET: ReadonlySet<string> = new Set(EVENT_CHANNEL_ALLOWLIST);
const RENDERER_EVENT_CHANNEL_SET: ReadonlySet<string> = new Set(
  RENDERER_EVENT_CHANNEL_ALLOWLIST,
);
const BACKEND_EVENT_CHANNEL_SET: ReadonlySet<string> = new Set(
  BACKEND_EVENT_CHANNEL_ALLOWLIST,
);
const MAIN_EVENT_CHANNEL_SET: ReadonlySet<string> = new Set(
  MAIN_EVENT_CHANNEL_ALLOWLIST,
);

export function isAllowedEventChannel(channel: string): boolean {
  return EVENT_CHANNEL_SET.has(channel);
}

export function isAllowedRendererEventChannel(channel: string): boolean {
  return RENDERER_EVENT_CHANNEL_SET.has(channel);
}

export function isAllowedBackendEventChannel(channel: string): boolean {
  return BACKEND_EVENT_CHANNEL_SET.has(channel);
}

export function isAllowedMainEventChannel(channel: string): boolean {
  return MAIN_EVENT_CHANNEL_SET.has(channel);
}

// ─────────────────────────────────────────────────────────────────────────────
// 外部 URL スキーム再検証（openExternal — src/lib/safeUrl.ts と二重防御）
// ─────────────────────────────────────────────────────────────────────────────

const SAFE_EXTERNAL_SCHEMES: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "mailto:",
]);

/** http(s)/mailto のみ true。相対 URL・パース不能・危険スキームは false。 */
export function isSafeExternalUrl(url: string): boolean {
  try {
    return SAFE_EXTERNAL_SCHEMES.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// zoom（uiScale.ts の setZoom 写像。main 経由に統一 — §3.4）
// ─────────────────────────────────────────────────────────────────────────────

export const ZOOM_FACTOR_MIN = 0.25;
export const ZOOM_FACTOR_MAX = 4;

/** 非数・非有限は 1 に、範囲外はクランプ（renderer 入力を信用しない）。 */
export function clampZoomFactor(factor: unknown): number {
  if (typeof factor !== "number" || !Number.isFinite(factor)) return 1;
  return Math.min(ZOOM_FACTOR_MAX, Math.max(ZOOM_FACTOR_MIN, factor));
}

// ─────────────────────────────────────────────────────────────────────────────
// napi Backend の構造型（electron/native/grimodex-node/index.d.ts と同形。
// 生成物 index.js は gitignore のため import せず構造的に一致させる）
// ─────────────────────────────────────────────────────────────────────────────

export interface EntitySeedCanonicalRangeV1 {
  readonly start: number;
  readonly end: number;
}

export interface EntitySeedCanonicalSourceV1 {
  readonly sourceRef: string;
  readonly documentRef: string;
  readonly documentRange: EntitySeedCanonicalRangeV1;
  readonly text: string;
}

export interface ExtractCodexEntitySeedsRequestV1 {
  readonly schemaVersion: 1;
  readonly normalizerVersion: "gdx-canonical-text/1";
  readonly language: string;
  readonly minimumOccurrenceCount: number;
  readonly sources: readonly EntitySeedCanonicalSourceV1[];
}

export interface RetireCurrentChatInputRequest {
  readonly chatSessionId: string;
}

export interface RetireCurrentChatInputReceipt {
  readonly status: "retired" | "not-current";
  readonly chatSessionId: string;
}

export interface LegacyOnlyChatInputResult {
  readonly status: "legacy-only";
}

type RetireCurrentChatInputResult =
  | RetireCurrentChatInputReceipt
  | LegacyOnlyChatInputResult;
type CaptureCurrentChatInputResult =
  | CaptureCurrentChatInputReceipt
  | LegacyOnlyChatInputResult;

export interface CaptureCurrentChatInputSubmission {
  readonly submissionId: string;
  readonly messageId: string;
  readonly chatSessionId: string;
  readonly sceneId: string;
  readonly content: string;
  readonly createdAt: string;
}

export interface CaptureCurrentChatInputReceipt {
  readonly status: "accepted";
  readonly projectId: string;
  readonly chatSessionId: string;
  readonly sceneId: string;
  readonly messageId: string;
}

export interface CancelCurrentChatInputSubmission {
  readonly submissionId: string;
  readonly messageId: string;
  readonly chatSessionId: string;
  readonly sceneId: string;
}

export interface CancelCurrentChatInputReceipt {
  readonly status: "cancelled" | "not-current" | "not-found";
  readonly submissionId: string;
  readonly messageId: string;
}

export interface IdentityCorrectionSurfaceInput {
  readonly surface: string;
  readonly sceneIds: readonly string[];
}

export type IdentityCorrectionSurfaceOutcome =
  | {
      readonly kind: "bound";
      readonly entryId: string;
      readonly ruleRevisionId: string;
      readonly scope: "scene" | "project";
    }
  | { readonly kind: "conflict"; readonly ruleRevisionIds: readonly string[] }
  | { readonly kind: "none" };

export interface IdentityCorrectionSurfaceResolution {
  readonly byScene: readonly {
    readonly sceneId: string | null;
    readonly outcome: IdentityCorrectionSurfaceOutcome;
  }[];
  readonly excludedEntries?: readonly {
    readonly entryId: string;
    readonly ruleRevisionId: string;
  }[];
}

export interface IdentityCorrectionSurfaceResolveResult {
  readonly resolutions: readonly IdentityCorrectionSurfaceResolution[];
  readonly unmatchedRuleCounts: {
    readonly deletedEntry: number;
    readonly otherProjectEntry: number;
  };
}

export type IdentityCorrectionExtractionApplyOutcome =
  | "applied"
  | "unchanged"
  | "conflict"
  | "scene-split";

export interface IdentityCorrectionExtractionApplyItemInput {
  readonly proposalId: string;
  readonly expectedRevisionId: string;
  /** The proposal's surface and the scenes the rules were read for; Native re-resolves them. */
  readonly surface: string;
  readonly sceneIds: readonly string[];
  readonly ruleRevisionIds: readonly string[];
  /** Additional exclusions when the same proposal also has a binding-rule outcome. */
  readonly excludedRuleRevisionIds?: readonly string[];
  readonly outcome: IdentityCorrectionExtractionApplyOutcome;
  readonly reasonCode:
    | "rule-bound"
    | "already-bound"
    | "surface-entry-excluded"
    | "rule-conflict"
    | "scene-split";
  readonly payloadJson?: Readonly<Record<string, unknown>>;
  readonly inheritReconciliationEnvelope?: {
    readonly parentRevisionId: string;
    readonly expectedEnvelopeDigest: string;
  };
}

export interface LinkSnapshot {
  receiptId: string;
  count: number;
  unreadable: number;
}

export const LINK_KINDS = [
  "detail",
  "relation",
  "tag",
  "scenePin",
  "quickPin",
  "dismissed",
  "participant",
  "foreshadow",
  "spotlight",
  "anchor",
  "reveal",
  "authorReveal",
  "unknown",
  "label",
  "setups",
  "payoffScene",
  "payoffs",
  "payoffSupport",
  "codexLink",
  "plot",
  "sceneEvent",
  "phaseAnchor",
  "snippetScene",
  "chatSession",
  "mapPosition",
  "mapEdge",
  "versions",
  "povCharacter",
  "location",
  "eventPrimary",
  "eventLocation",
  "childEntry",
] as const;
export const LINK_REASONS = [
  "missing",
  "mismatch",
  "occupied",
  "unreadable",
  "withheld",
  "notRestored",
  "notSaved",
  "pending",
  "limit",
  "expired",
] as const;

export interface SkippedLink {
  kind: (typeof LINK_KINDS)[number];
  reason: (typeof LINK_REASONS)[number];
  count: number;
  versionCounts?: { total: number; restored: number };
}

export interface LinkRestoreResult {
  skippedLinks?: SkippedLink[];
  linksExpired?: boolean;
}

export interface CodexRestoreResult extends LinkRestoreResult {
  brokenLinks?: ("entryHidden" | "phaseHidden")[];
}

export interface DeletedSnippetFields {
  linkSnapshot?: LinkSnapshot;
  usageCount?: number;
  sourceChatMessageId?: string | null;
}

export interface DeletedCodexPhase {
  id: string;
  entryId: string;
  anchorNodeId: string | null;
  label: string;
  summaryOverride: string | null;
  contentOverride: string | null;
  contextModeOverride: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  detailOverrides: { definitionId: string; value: string | null }[];
}

/** codex_delete の応答。控えは削除を実行した時だけ添える。 */
export interface CodexDeleteResult {
  linkSnapshot?: LinkSnapshot;
  entityId: string;
  version: number;
  changeEventUid: string;
  maintenanceTransactionId: string;
  undoJournalId: string;
  deletedPhases?: DeletedCodexPhase[];
  deletedStickiesUnreadable?: boolean;
  deletedStickies?: {
    id: string;
    projectId: string;
    documentKey: { kind: "codex"; id: string; phaseId: string | null };
    body: string;
    paletteId: string;
    colorSlot: number;
    inlineOffset: number;
    blockOffset: number;
    zIndex: number;
    version: number;
    createdAt: string;
    updatedAt: string;
  }[];
}

/** Identity correction fields on Codex Entity rows in the Native review bundle. */
export interface CodexEntityIdentityReviewFlags {
  /** The canonical name from the proposal's first revision. */
  readonly identityOriginSurface?: string;
  /** The current binding was chosen by a learned rule. */
  readonly identityRuleBound?: boolean;
  /** A learned rule has changed since the current binding was chosen. */
  readonly identityRuleChanged?: boolean;
  /** A current negative rule excludes the existing entry for this surface. */
  readonly identityRuleExcluded?: boolean;
  /** A negative rule previously filtered candidates for this proposal. */
  readonly identityRuleExclusionApplied?: boolean;
}

export interface IdentityCorrectionExtractionApplyRequest {
  readonly projectId: string;
  readonly runId: string;
  readonly items: readonly IdentityCorrectionExtractionApplyItemInput[];
}

export type IdentityCorrectionExtractionApplyItemResult =
  | {
      readonly proposalId: string;
      readonly outcome: "applied";
      readonly revisionId: string;
      readonly reconciliationEnvelopeDigest: string;
    }
  | {
      readonly proposalId: string;
      readonly outcome: "unchanged" | "conflict" | "scene-split" | "stale";
      readonly revisionId?: never;
      readonly reconciliationEnvelopeDigest?: never;
    };

export interface IdentityCorrectionExtractionApplyResult {
  readonly items: readonly IdentityCorrectionExtractionApplyItemResult[];
  readonly outcomeCounts: {
    readonly applied: number;
    readonly unchanged: number;
    readonly conflict: number;
    readonly "scene-split": number;
    readonly stale: number;
  };
}

export interface IdentityCorrectionRuleReapplyPayload {
  readonly projectId: string;
  readonly ruleRevisionId: string;
}

export interface IdentityCorrectionRuleReapplyResult {
  readonly counts: {
    readonly bound: number;
    readonly unbound: number;
    readonly restored: number;
    readonly unchanged: number;
    readonly conflict: number;
    readonly sceneSplit: number;
    readonly stale: number;
    readonly authorEdited: number;
    readonly heldByAuthor: number;
    readonly approved: number;
    readonly relatedDecided: number;
    readonly entryUnavailable: number;
    readonly unsupported: number;
  };
}

interface DetachedApprovalRef {
  runId: string;
  runVersion: number;
  interactionId: string;
  interactionVersion: number;
  executionId: string;
  toolCallId: string;
}

export interface NapiBackendLike {
  // Main-only AgentRun storage (DR-A3-19). These methods return JSON strings.
  agentRunStart?(payload: unknown): Promise<string>;
  agentRunStartSuperseding?(payload: unknown): Promise<string>;
  agentRunInterrupt?(payload: unknown): Promise<string>;
  agentRunBeginFinalizing?(payload: unknown): Promise<string>;
  agentRunFinishFinalizing?(payload: unknown): Promise<string>;
  agentRunFinishWithoutMessages?(payload: unknown): Promise<string>;
  agentRunDiscard?(payload: unknown): Promise<string>;
  agentRunDiscardUnfinished?(payload: unknown): Promise<string>;
  agentRunClaim?(payload: unknown): Promise<string>;
  agentRunAppendToolCalls?(payload: unknown): Promise<string>;
  agentRunAddAuditExecutionId?(payload: unknown): Promise<string>;
  agentRunUpdateToolCall?(payload: unknown): Promise<string>;
  agentRunWriteCheckpoint?(payload: unknown): Promise<string>;
  agentRunMarkNotResumable?(payload: unknown): Promise<string>;
  agentRunTouchActivity?(payload: unknown): Promise<string>;
  agentRunOpenQuestion?(payload: unknown): Promise<string>;
  agentRunAnswer?(payload: unknown): Promise<string>;
  agentRunOpenApproval?(payload: unknown): Promise<string>;
  agentRunDecideApproval?(payload: unknown): Promise<string>;
  agentRunInvalidateApproval?(payload: unknown): Promise<string>;
  agentRunOpenDetachedApproval?(payload: {
    runId: string;
    expectedVersion: number;
    interactionId: string;
    executionId: string;
    toolCallId: string;
    toolName: string;
    argsDigest: string;
    request: string;
    targetBasis?: ReadonlyArray<
      { sourceKind: string; sourceId: string } & (
        | { version: string }
        | { contentHash: string }
      )
    > | null;
  }): Promise<string>;
  agentRunDecideDetachedApproval?(
    payload: DetachedApprovalRef & { decision: "approved" | "rejected" },
  ): Promise<string>;
  agentRunInvalidateDetachedApproval?(
    payload: DetachedApprovalRef,
  ): Promise<string>;
  agentRunExpireDetachedApproval?(
    payload: DetachedApprovalRef,
  ): Promise<string>;
  agentRunGetPendingApproval?(payload: unknown): Promise<string>;
  agentRunRecover?(payload: unknown): Promise<string>;
  agentRunRecoverFinalizing?(payload: unknown): Promise<string>;
  agentRunListOwned?(payload: unknown): Promise<string>;
  agentRunListFinalizing?(payload: unknown): Promise<string>;
  agentRunGetStatus?(payload: unknown): Promise<string>;
  agentRunGetRunView?(payload: unknown): Promise<string>;
  agentRunReadToolCommitEvidence?(
    payload: unknown,
  ): Promise<"committed" | "not_found" | "unknown">;
  agentRunReadResumeState?(payload: unknown): Promise<string>;
  agentRunReadFinalizingOrigin?(payload: unknown): Promise<string>;
  agentRunReadTurnPersistence?(payload: unknown): Promise<string>;
  agentRunReadInteractions?(payload: {
    projectId: string;
    chatSessionId: string;
    runId: string;
  }): Promise<string>;
  agentRunGetUnfinishedForSession?(payload: unknown): Promise<string>;
  /** Main-only D2a startup barrier; never registered in renderer IPC. */
  initializeProfileEgress?(): Promise<string>;
  /** Main-only registration of a main-issued caller identity. */
  registerProfileEgressCaller?(identity: string): void;
  /** Main-only invalidation after the trusted workspace binding changes. */
  invalidateProfileEgressCallers?(): void;
  /**
   * Main-issued JSON identity for the restricted profile's generic DB seam.
   * Renderer claims are ignored by Electron main; Native validates the exact
   * registered tuple before dispatch.
   */
  dbExecute(
    sql: string,
    params: unknown,
    method: string,
    callerIdentity?: string,
    /**
     * Main-only `own-data-read` classification of this statement (K3/2). Native
     * then requires the prepared statement to be read-only. Never taken from
     * the renderer.
     */
    ownDataRead?: boolean,
  ): Promise<string>;
  dbExecuteBatch(
    statements: unknown,
    callerIdentity?: string,
    /** One Main-only `own-data-read` flag per statement. */
    ownDataRead?: boolean[],
  ): Promise<string>;
  captureCurrentChatInput?(
    submission: CaptureCurrentChatInputSubmission,
    callerIdentity: string,
  ): Promise<string>;
  cancelCurrentChatInput?(
    submission: CancelCurrentChatInputSubmission,
    callerIdentity: string,
  ): Promise<string>;
  retireCurrentChatInput?(
    request: RetireCurrentChatInputRequest,
    callerIdentity: string,
  ): Promise<string>;
  narrativeRuntimePolicyGet?(): Promise<string>;
  narrativeRuntimePolicySet?(payload: unknown): Promise<string>;
  // DA-2b typed writers (DR-DA2-50..53). Ordinary `internal` commands; the
  // CW entries take Main's caller identity as the trailing sidecar.
  chatMessagesDelete?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  chatSessionDelete?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  chatProjectHistoryClear?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  chatSessionRename?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  chatMessageMetadataRecord?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  revisionCreate?(payload: unknown): Promise<string>;
  revisionPrune?(payload: unknown): Promise<string>;
  projectSnapshotDelete?(payload: unknown): Promise<string>;
  impactReviewBaselineUpdateVisibility?(payload: unknown): Promise<string>;
  editorStickyList?(projectId: string, documentKey: string): Promise<string>;
  editorStickyCreate?(payload: unknown): Promise<string>;
  editorStickyUpdate?(payload: unknown): Promise<string>;
  editorStickyDelete?(payload: unknown): Promise<void>;
  lintIgnoreList?(projectId: string): Promise<string>;
  lintIgnoreListScene?(projectId: string, sceneId: string): Promise<string>;
  lintIgnoreCreate?(payload: unknown): Promise<string>;
  lintIgnoreDelete?(projectId: string, id: string): Promise<void>;
  lintIgnoreCopy?(payload: unknown): Promise<string>;
  lintIgnoreMove?(payload: unknown): Promise<string>;
  lintTermDictionaryList?(projectId: string): Promise<string>;
  lintTermDictionaryInsert?(payload: unknown): Promise<string>;
  lintTermDictionaryUpdate?(payload: unknown): Promise<string>;
  lintTermDictionarySetEnabled?(
    projectId: string,
    id: string,
    enabled: boolean,
    updatedAt: number,
  ): Promise<string>;
  lintTermDictionaryDelete?(projectId: string, id: string): Promise<void>;
  eventGetVersion?(projectId: string, eventId: string): Promise<string>;
  chronicleEventRecordComparison?(
    projectId: string,
    eventId: string,
  ): Promise<string>;
  codexRelationExtractionRecordIds?(projectId: string): Promise<string>;
  chronicleAiEventList?(projectId: string): Promise<string>;
  authorDeclarationSummary?(projectId: string): Promise<string>;
  eventSetParticipants?(payload: unknown): Promise<string>;
  projectCalendarUpsert?(payload: unknown): Promise<string>;
  authorshipReplaceLane?(payload: unknown): Promise<void>;
  entityTagsSet?(payload: unknown): Promise<number | null>;
  codexRenameUndo?(payload: unknown): Promise<string>;
  codexRenameApply?(payload: unknown): Promise<string>;
  scanStagingProjectCreate?(payload: unknown): Promise<void>;
  scanStagingProjectPublish?(payload: unknown): Promise<string>;
  projectCreate?(payload: unknown): Promise<string>;
  projectPatch?(payload: unknown): Promise<string>;
  projectDelete?(payload: unknown): Promise<void>;
  aiTreePlanApply?(payload: unknown): Promise<string>;
  aiTreePlanUndo?(payload: unknown): Promise<string>;
  mapWriteBundle?(payload: unknown): Promise<string>;
  projectSnapshotCreate?(payload: unknown): Promise<void>;
  projectSnapshotRestoreContext?(
    projectId: string,
    snapshotId: string,
    scopes: unknown,
  ): Promise<string>;
  projectSnapshotApplyRestore?(payload: unknown): Promise<string>;
  revisionSceneRestore?(payload: unknown): Promise<string>;
  saveSceneBodyBundle?(payload: unknown): Promise<string>;
  agentApplyProseStage?(payload: unknown): Promise<string>;
  agentRevertProseStage?(payload: unknown): Promise<string>;
  runtimePerformanceSeed?(
    ownerToken: string,
    payload: unknown,
  ): Promise<string>;
  vacuumDatabase(): Promise<void>;
  openWorkspace(path: string): Promise<string>;
  /** Main-only lifecycle snapshot; never exposed as a renderer command. */
  getWorkspaceLifecycleView?(): Promise<string>;
  /** Main-only idempotent lifecycle shutdown; never exposed to renderer IPC. */
  shutdownWorkspaceLifecycle?(): Promise<string>;
  validateWorkspacePath(path: string): boolean;
  /** Main-only one-shot bridge; intentionally absent from NAPI_COMMANDS. */
  readLegacyApiKeysForMigration?(): Promise<string>;
  /** Main/CI-only release feature gate; intentionally absent from IPC. */
  getNativeBuildCapabilities?(): Promise<string>;
  /** Main-only bridge used to build standalone MCP sidecar config. */
  getActiveWorkspacePath?(): Promise<string>;
  /** Main-only Codex App Server thread binding bridge. */
  getChatRuntimeThreadBinding?(
    projectId: string,
    sessionId: string,
    runtime: string,
    expectedWorkspacePath: string,
  ): Promise<string>;
  upsertChatRuntimeThreadBinding?(
    binding: unknown,
    expectedWorkspacePath: string,
  ): Promise<void>;
  /**
   * Main-only session task plan bridge (SessionTasks, DR-RB-4). JSON in and out.
   * Intentionally absent from NAPI_COMMANDS: no renderer IPC route reaches it.
   */
  sessionWorkMain?(payload: unknown): Promise<string>;
  /** Main-only pending-to-committed CAS bridge; absent from NAPI_COMMANDS. */
  advanceChatRuntimeThreadHistoryRevision?(
    expectedWorkspacePath: string,
    projectId: string,
    sessionId: string,
    runtime: string,
    externalThreadId: string,
    lastTurnId: string,
    pendingHistoryRevision: string,
    nextHistoryRevision: string,
    updatedAt: string,
  ): Promise<boolean>;
  deleteChatRuntimeThreadBinding?(
    projectId: string,
    sessionId: string,
    runtime: string,
    expectedWorkspacePath: string,
  ): Promise<void>;
  listBackups?(): Promise<string>;
  restoreBackup?(fileName: string): Promise<string>;
  listRecoveryCandidates?(): Promise<string>;
  verifyRecoveryCandidate?(candidateId: string): Promise<string>;
  restoreRecoveryCandidate?(candidateId: string): Promise<void>;
  quarantineLiveDatabase?(): Promise<string>;
  exportSafeModeDiagnostics?(): Promise<string>;
  getGlobalSettings(): Promise<string>;
  saveGlobalSettings(settings: unknown): Promise<void>;
  seedSampleWorkspace?(language: string, aiPolicy: string): Promise<string>;
  importWebEditorWorkspace?(handoffJson: string): Promise<string>;
  timelapseAppendBatch(
    projectId: string,
    sessionId: string,
    events: unknown,
    expectedAuthorityInstanceId: string,
  ): Promise<string>;
  /** Optional so a stale native binding reports an explicit version-skew error. */
  timelapseGenesisBaselinesAppend?(
    expectedWorkspacePath: string,
    projectId: string,
    kind: string,
    entityIds: string[],
    anchorTimestamp: number,
  ): Promise<string>;
  /** Renderer body rebaseline: identities only; Native reads trusted bodies. */
  timelapseBodyBaselinesAppend?(
    expectedWorkspacePath: string,
    projectId: string,
    targets: unknown,
    expectedAnchorSequence: number | null,
  ): Promise<string>;
  /**
   * Logically reset one project: canonical change_events/hash chain remain,
   * project state_snapshots are deleted, and Native advances the trusted
   * resetSequence cutoff. The result contains the logical hidden-event count
   * and deleted-snapshot count.
   */
  timelapseHistoryPurge?(
    expectedWorkspacePath: string,
    projectId: string,
  ): Promise<string>;
  authorMemorySettingsGet?(
    expectedWorkspacePath: string,
    projectId: string,
  ): Promise<string>;
  authorMemorySettingSet?(
    expectedWorkspacePath: string,
    projectId: string,
    change: AuthorMemorySettingChange,
  ): Promise<string>;
  authorMemoryNoteGet?(
    expectedWorkspacePath: string,
    projectId: string,
  ): Promise<string>;
  authorMemoryNoteSet?(
    expectedWorkspacePath: string,
    projectId: string,
    note: string | null,
  ): Promise<string>;
  authorMemoryObservationsClear?(
    expectedWorkspacePath: string,
    projectId: string,
    threadId: string,
  ): Promise<string>;
  /** Set timelapse.enabled under the exact workspace binding. */
  timelapseEnabledSet?(
    expectedWorkspacePath: string,
    projectId: string,
    enabled: boolean,
  ): Promise<string>;
  /** Fixed layout/workspace/workspace snapshot scope. */
  timelapseLayoutSnapshotRecord?(
    expectedWorkspacePath: string,
    projectId: string,
    payload: unknown,
    expectedAnchorSequence: number | null,
  ): Promise<string>;
  /** Main-only: no consent publication or background audit entry is exposed to the renderer. */
  mastraMemoryConsentStatus?(role: string, selection: unknown): Promise<string>;
  mastraMemoryConsentAccept?(
    role: string,
    selection: unknown,
    displayed: unknown,
  ): Promise<void>;
  mastraMemoryConsentRevoke?(role: string): Promise<void>;
  mastraMemoryAuthorizeSend?(role: string, selection: unknown): Promise<void>;
  mastraMemoryAppendAuditBatch?(
    expectedWorkspacePath: string,
    projectId: string,
    events: unknown,
    selection: unknown,
  ): Promise<string>;
  aiAuditAppendBatch(
    expectedWorkspacePath: string,
    projectId: string | null,
    events: unknown,
  ): Promise<string>;
  /** Main-owned, single-transaction claim for a CLI dispatch. */
  aiAuditClaimCliDispatch(
    expectedWorkspacePath: string,
    projectId: string | null,
    executionId: string,
    operationId: string,
    parentExecutionId: string | null,
    pathId: string,
    expectedRequestSha256: string,
  ): Promise<string>;
  aiAuditReadSnapshot(
    expectedWorkspacePath: string,
    projectId: string | null,
    afterSequence: number | undefined,
    highWaterSequence: number | undefined,
    limit: number | undefined,
  ): Promise<string>;
  aiAuditVerify(
    expectedWorkspacePath: string,
    projectId: string | null,
    highWaterSequence: number | undefined,
  ): Promise<string>;
  imeExportRefresh(
    projectId: string,
    expectedWorkspacePath: string,
    options: unknown,
  ): Promise<string>;
  imeExportSetActiveProject(
    projectId: string | null | undefined,
    expectedWorkspacePath: string | null | undefined,
    mode: string,
  ): Promise<string>;
  /** Electron main の終了処理専用。renderer IPC には公開しない。 */
  imeExportDeactivateOnExit(): void;
  imeExportGetStatus(mode: string): Promise<string>;
  imeExportClearAll(): Promise<void>;
  imeExportRemoveProject(
    projectId: string,
    expectedWorkspacePath: string,
  ): Promise<void>;
  trashBinCreate(payload: unknown): Promise<string>;
  trashBinRestore(payload: unknown): Promise<string>;
  trashBinList(projectId: string, limit?: number | null): Promise<string>;
  trashBinDelete(id: string): Promise<void>;
  trashBinClearAll(projectId: string): Promise<void>;
  trashBinPrune(
    projectId: string,
    retentionDays: number,
    maxCount: number,
  ): Promise<string>;
  ftsOptimize(): Promise<void>;
  ftsRebuild(): Promise<void>;
  ftsRebuildEn(): Promise<void>;
  ftsSearch(
    projectId: string,
    query: string,
    scope: string,
    limit: number,
  ): Promise<string>;
  integrityCheck(projectId: string): Promise<string>;
  repairIntegrity(payload: unknown): Promise<string>;
  lintText(
    blocks: unknown,
    language: string,
    scope: unknown,
    config: unknown,
    disables?: unknown,
  ): Promise<string>;
  segmentBunsetsu(text: string): Promise<string>;
  listSystemFonts(): Promise<string>;
  /** 返り値は、その項目の組の照合器を指名する鍵。 */
  codexRebuildMatcher(entries: unknown): Promise<string>;
  /** 鍵の照合器が無い時は JSON の null（空配列ではない）。 */
  codexMatchText(
    text: string,
    excludeEntryIds: string[],
    matcherKey: string,
  ): Promise<string>;
  /**
   * 履歴の一覧（DR-M3-68）。読み取りだけ。戻りは JSON（`{items, nextCursor}`）。
   * Optional so an older native binding fails with an explicit version-skew marker.
   */
  codexStateHistoryList?(
    projectId: string,
    entryId: string,
    includeDeleted: boolean,
    limit: number,
    cursor: string | null,
  ): Promise<string>;
  extractCodexCandidates(
    projectId: string,
    minCount?: number | null,
  ): Promise<string>;
  /** Optional so an older native binding fails with an explicit version-skew marker. */
  extractCodexEntitySeeds?(
    request: ExtractCodexEntitySeedsRequestV1,
  ): Promise<string>;
  // Semantic Phase 3 Batch 4。optional は旧 .node とのversion skewを
  // requireNapiMethodで明示エラーにするため。usize相当はIPCでu32へ狭める。
  semanticDownloadModel?(language: string): Promise<string>;
  semanticCancelBackground?(): Promise<string>;
  semanticIndexScene?(
    expectedWorkspacePath: string,
    projectId: string,
    sceneId: string,
  ): Promise<string>;
  semanticSearch?(
    expectedWorkspacePath: string,
    projectId: string,
    query: string,
    limit: number,
    sceneScope?: string | null,
    descriptionMode?: boolean | null,
  ): Promise<string>;
  /**
   * `nir1-publication` / Scope entries take the Main-issued JSON identity as
   * an optional trailing argument (K3/2). A restricted profile's Native
   * admits only the exact registered caller; an unrestricted one ignores it.
   * Never taken from the renderer (Main attaches it as a non-enumerable
   * sidecar of the typed command).
   */
  relatedScenesBegin?(
    request: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  relatedScenesContinue?(
    ownerKey: string,
    operationTicket: string,
    callerIdentity?: string,
  ): Promise<string>;
  /**
   * chat IR S1-A (DR-CHATIR-S1-27). The approved Chronicle IR of the Scenes
   * before `currentSceneId` for a query the chat agent wrote, one-shot. Closed:
   * Main refuses it before this is called, and Native's gate refuses it before
   * the payload is read. Answers the five keys `{ status, success, items, eventIds,
   * excludedEventIds }` (S1-A2).
   */
  chatAgentIrSelect?(request: unknown): Promise<string>;
  /**
   * One command for both the wait for the Graph and the renderer's settle
   * declaration (CP-3a D5): `{ operationTicket, rawSceneIds }` or
   * `{ operationTicket, settle }`, mutually exclusive.  `nir1-publication`.
   */
  relatedScenesGraphContinue?(
    ownerKey: string,
    request: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  relatedScenesRelease?(
    ownerKey: string,
    operationTicket: string,
  ): Promise<string>;
  nir1EvidenceQualify?(
    ownerKey: string,
    navigationIdentity: string,
    callerIdentity?: string,
  ): Promise<string>;
  /** Native-only NIR-1 graph scaffold; deliberately absent from renderer IPC. */
  nir1GraphQuery?(payload: unknown): Promise<string>;
  /** Native-only atomic Raw/IR/Graph context packing. */
  nir1PackContext?(payload: unknown): Promise<string>;
  /** Native-bound typed Entity/Relation Revision proposal writer. */
  nir1EntityRelationRevisionCreate?(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  /** Native-owned live source resolver plus typed draft writer. */
  nir1EntityRelationRevisionPrepare?(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  nir1EntityRelationBulkReviewList?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /** Cold reader for an explicitly human-approved typed Revision. */
  nir1EntityRelationRevisionRead?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /** Bounded Codex-ID reader for current, human-approved typed Revisions. */
  nir1EntityRelationApprovedCodexFilter?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /** Read-only typed change review; unavailable results retain their reason. */
  nir1ChangeReviewRead?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /** Dedicated typed current-by-review-Run reader for cold reopen. */
  nir1EntityRelationRevisionReadCurrent?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /** Dedicated Native target-aware typed review restore reader. */
  nir1EntityRelationRevisionRestore?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  chronicleTemporalInputsRead?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  narrativeSceneScopeRead?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  narrativeSceneScopeUpdate?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  narrativeSceneScopeRegistryUpdate?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /** Project Scene Scope default reader (SDEF/1 MD5, DR-SDEF-25). */
  narrativeScopeProjectDefaultRead?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /** Project Scene Scope default writer (SDEF/1 MD4/MD5, DR-SDEF-25). */
  narrativeScopeProjectDefaultUpdate?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /**
   * Scene body declaration (CB-2). A typed entry apart from the A1 save. It
   * needs the one-time grant Main attaches as the trailing sidecar and stays
   * closed by Native's pre-publication gate until PUB-G.
   */
  narrativeSceneBodyDeclarationDeclare?(
    payload: unknown,
    callerIdentity?: string,
    grant?: string,
  ): Promise<string>;
  /** Revoke a body declaration. Needs no grant (K2-3). */
  narrativeSceneBodyDeclarationRevoke?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /**
   * The state of the Scene's body declaration for the author's screen (CB-3).
   * Read-only, no grant, closed by the same gate as the declaration.
   */
  narrativeSceneBodyDeclarationState?(
    payload: unknown,
    callerIdentity?: string,
  ): Promise<string>;
  /**
   * Main-only grant calls (MG-1). Deliberately absent from the renderer
   * command map: only `electron/main/mainGrant.ts` calls them.
   */
  mainGrantPreview?(
    kind: string,
    requestJson: string,
    senderId: number,
    windowId: number,
    callerIdentity?: string,
  ): Promise<string>;
  mainGrantIssue?(
    previewId: string,
    senderId: number,
    windowId: number,
  ): Promise<string>;
  mainGrantRevoke?(id: string): void;
  mainGrantRevokeSender?(senderId: number): void;
  /**
   * Main-only: opens one pre-publication entry for this process. Called once
   * at startup, and only when the evaluation CI seam is active.
   */
  mainOpenPrePublicationGate?(kind: string): void;
  /**
   * NIR-1 local generation (DD-1a's six `#[napi]` commands; K5/3 "IPC の
   * command"). Each answers a JSON string with a `status`; refusals are
   * `{status, reason}` with a closed reason. Behind Native's gate
   * (`nir1-local-generation`) and Main's gate (DR-DD1B-3).
   */
  nir1LocalGenerationStart?(
    intent: unknown,
    mainVerdict: unknown,
    callerIdentity: string,
  ): Promise<string>;
  nir1LocalGenerationContinue?(
    request: unknown,
    callerIdentity: string,
  ): Promise<string>;
  nir1LocalGenerationCancel?(
    request: unknown,
    callerIdentity: string,
  ): Promise<string>;
  nir1LocalConversationCreate?(
    request: unknown,
    callerIdentity: string,
  ): Promise<string>;
  nir1LocalConversationList?(callerIdentity: string): Promise<string>;
  nir1LocalConversationRead?(
    request: unknown,
    callerIdentity: string,
  ): Promise<string>;
  /**
   * Main-only (DR-DD1B-6): stop every local generation the sender started
   * (not a withdrawal; captures stay). Deliberately absent from the renderer
   * command map; only `electron/main/nir1LocalGeneration.ts` calls it.
   */
  mainNir1LocalGenerationCancelSender?(senderId: number): number;
  /**
   * Main-only profile activation (DA-2, DR-DA2-3). Deliberately absent from
   * the renderer command map: only `electron/main/profileActivation.ts` and
   * `profileEgress.ts` reference them. The preview answers
   * `{ previewId, display, disclosureVersion, expiresInMs }`, the issue
   * `{ grantId }`; the consume (stage 1) is synchronous; the commit runs
   * stages 4 and 5 and answers the restricted status JSON. Cancellation uses
   * `mainGrantRevoke` / `mainGrantRevokeSender` (the slot is shared).
   */
  profileActivationPreview?(
    senderId: number,
    windowId: number,
  ): Promise<string>;
  profileActivationIssue?(
    previewId: string,
    senderId: number,
    windowId: number,
    displayDigest: string,
  ): Promise<string>;
  profileActivationConsume?(
    grantId: string,
    senderId: number,
    windowId: number,
  ): void;
  profileActivationCommit?(): Promise<string>;
  /**
   * Main-only (DR-DA2-24). Synchronous and never throws: while an activation
   * reservation exists, asks chat, inline, post-effect and the non-stream
   * legacy AI requests to stop and answers `true`; without one it does
   * nothing and answers `false`. It does not wait, persist, clear the stop,
   * or change admissions, the state file or unavailable. Only
   * `profileEgress.ts` calls it, after a stage 2 or 3 failure.
   */
  profileActivationAbortInFlight?(): boolean;
  /** Main lifecycle only; deliberately absent from the renderer command map. */
  relatedScenesReleaseOwner?(ownerKey: string): Promise<string>;
  /** Main observer only; never a renderer command. `periodic`: timer-driven
   * round that must not wait for a busy connection (DR-MPS-15); omitted = false. */
  relatedScenesReconcile?(periodic?: boolean): Promise<string>;
  semanticRerankerShadowScore?(request: unknown): Promise<string>;
  codexIndexEntry?(
    expectedWorkspacePath: string,
    projectId: string,
    entryId: string,
  ): Promise<string>;
  codexSemanticSearch?(
    expectedWorkspacePath: string,
    projectId: string,
    query: string,
    limit: number,
  ): Promise<string>;
  codexIndexStatus?(projectId: string): Promise<string>;
  codexReindexAll?(
    expectedWorkspacePath: string,
    projectId: string,
  ): Promise<string>;
  eventsIndexEntry?(
    expectedWorkspacePath: string,
    projectId: string,
    eventId: string,
  ): Promise<string>;
  eventsSemanticSearch?(
    expectedWorkspacePath: string,
    projectId: string,
    query: string,
    limit: number,
  ): Promise<string>;
  eventsIndexStatus?(projectId: string): Promise<string>;
  eventsReindexAll?(
    expectedWorkspacePath: string,
    projectId: string,
  ): Promise<string>;
  chatIndexMessage?(
    expectedWorkspacePath: string,
    projectId: string,
    messageId: string,
  ): Promise<string>;
  chatMessageSearch?(
    expectedWorkspacePath: string,
    projectId: string,
    query: string,
    limit: number,
  ): Promise<string>;
  chatIndexStatus?(projectId: string): Promise<string>;
  chatReindexAll?(
    expectedWorkspacePath: string,
    projectId: string,
  ): Promise<string>;
  semanticVerifyRecall?(
    expectedWorkspacePath: string,
    projectId: string,
    keys: unknown,
  ): Promise<string>;
  semanticIndexStatus?(projectId: string, onOpen?: boolean): Promise<string>;
  semanticReindexAll?(
    expectedWorkspacePath: string,
    projectId: string,
    runId?: string | null,
    onOpen?: boolean,
  ): Promise<string>;
  semanticChunkContext?(
    sceneId: string,
    charStart: number,
    charEnd: number,
    padding: number,
  ): Promise<string>;
  semanticDebugDump?(
    projectId: string,
    sceneId?: string | null,
    limit?: number | null,
  ): Promise<string>;
  plotThreadCreate(payload: unknown): Promise<string>;
  plotThreadUpdate(id: string, patch: unknown): Promise<string>;
  plotThreadDelete(payload: unknown): Promise<string>;
  plotThreadList(projectId: string): Promise<string>;
  plotThreadPlanList?(projectId: string): Promise<string>;
  plotThreadPlanCreate?(payload: unknown): Promise<string>;
  plotThreadPlanUpdate?(payload: unknown): Promise<string>;
  plotThreadPlanDelete?(payload: unknown): Promise<string>;
  plotThreadPlanAttach?(payload: unknown): Promise<string>;
  plotThreadPlanDetach?(payload: unknown): Promise<string>;
  plotThreadPlanDeleteSnapshot?(payload: unknown): Promise<string>;
  plotThreadPlanRestoreSnapshot?(payload: unknown): Promise<string>;
  plotThreadLinkCreate(payload: unknown): Promise<string>;
  plotThreadBranchCreate?(payload: unknown): Promise<string>;
  plotThreadBranchUpdate?(id: string, patch: unknown): Promise<string>;
  plotThreadBranchDelete?(payload: unknown): Promise<string>;
  plotThreadMoveMarkerBundle?(payload: unknown): Promise<string>;
  plotThreadRestoreSnapshot?(payload: unknown): Promise<string>;
  plotThreadDeleteSnapshot?(payload: unknown): Promise<string>;
  plotThreadLinkUpdate(id: string, patch: unknown): Promise<string>;
  plotThreadLinkDelete(payload: unknown): Promise<string>;
  plotThreadListLinks(projectId: string): Promise<string>;
  foreshadowCreate(payload: unknown): Promise<string>;
  foreshadowUpdate(id: string, patch: unknown): Promise<string>;
  foreshadowDelete(payload: unknown): Promise<string>;
  identityCorrectionRuleCreate?(payload: unknown): Promise<string>;
  identityCorrectionRuleSupersede?(
    previousRevisionId: string,
    payload: unknown,
  ): Promise<string>;
  identityCorrectionRuleRetire?(payload: unknown): Promise<string>;
  identityCorrectionRulesList?(projectId: string): Promise<string>;
  identityCorrectionResolveSurfaces?(
    projectId: string,
    inputs: readonly IdentityCorrectionSurfaceInput[],
  ): Promise<string>;
  identityCorrectionExtractionApply?(
    payload: IdentityCorrectionExtractionApplyRequest,
  ): Promise<string>;
  identityCorrectionRuleReapply?(
    payload: IdentityCorrectionRuleReapplyPayload,
  ): Promise<string>;
  foreshadowListWithLabels(projectId: string): Promise<string>;
  foreshadowListOpenForContext(projectId: string): Promise<string>;
  foreshadowGetSceneInfo(sceneId: string): Promise<string>;
  foreshadowGetSceneContext(sceneId: string): Promise<string>;
  foreshadowListByCodexEntry(codexEntryId: string): Promise<string>;
  foreshadowGetChapterStats(chapterId: string): Promise<string>;
  foreshadowGetSetup(setupId: string): Promise<string>;
  foreshadowUpdateSetup(id: string, patch: unknown): Promise<string>;
  foreshadowGet(id: string): Promise<string>;
  foreshadowLinkCodex(payload: unknown): Promise<string>;
  foreshadowUnlinkCodex(payload: unknown): Promise<string>;
  foreshadowListLinkedCodex(foreshadowId: string): Promise<string>;
  foreshadowSetSetupStrength(payload: unknown): Promise<string>;
  foreshadowSetupCreateAi(input: unknown): Promise<string>;
  foreshadowResolveOrphan(payload: unknown): Promise<string>;
  foreshadowSaveAnchorsForScene(payload: unknown): Promise<string>;
  foreshadowLoadAnchorsForScene(sceneId: string): Promise<string>;
  // agent_writes commands（すべて単一 payload → tracked write result）
  agentCodexCreate(payload: unknown): Promise<string>;
  agentCodexUpdate(payload: unknown): Promise<string>;
  agentCodexDelete(payload: unknown): Promise<string>;
  // Human/import/history renderer Codex writers. Optional は旧 .node との
  // version skew を requireNapiMethod で明示エラー化するため。
  codexCreate?(payload: unknown): Promise<string>;
  codexUpdate?(payload: unknown): Promise<string>;
  codexDelete?(payload: unknown): Promise<string>;
  codexMutate?(payload: unknown): Promise<string>;
  agentCodexMutate(payload: unknown): Promise<string>;
  agentWriteBundle(payload: unknown): Promise<string>;
  agentSnippetCreate(payload: unknown): Promise<string>;
  snippetCreate(payload: unknown): Promise<string>;
  snippetUpdate(payload: unknown): Promise<string>;
  snippetDelete(payload: unknown): Promise<string>;
  agentProposeSceneBody(payload: unknown): Promise<string>;
  agentAcceptProseStage(payload: unknown): Promise<string>;
  agentDiscardProseStage(payload: unknown): Promise<string>;
  agentApplyUndoJournal(payload: unknown): Promise<string>;
  agentForeshadowCreate(payload: unknown): Promise<string>;
  agentForeshadowUpdate(payload: unknown): Promise<string>;
  agentEventCreate(payload: unknown): Promise<string>;
  agentEventUpdate(payload: unknown): Promise<string>;
  agentEventCreatePreview?(payload: unknown): Promise<string>;
  agentEventUpdatePreview?(payload: unknown): Promise<string>;
  agentEventParticipantsPreview?(payload: unknown): Promise<string>;
  agentEventDelete(payload: unknown): Promise<string>;
  agentChronicleBulkMutate?(payload: unknown): Promise<string>;
  agentEventSetParticipants(payload: unknown): Promise<string>;
  agentSceneEventLink(payload: unknown): Promise<string>;
  agentSceneEventLinkBatch?(payload: unknown): Promise<string>;
  agentSceneEventUnlink(payload: unknown): Promise<string>;
  agentSceneEventSetKind?(payload: unknown): Promise<string>;
  agentEventRelationAdd(payload: unknown): Promise<string>;
  agentEventRelationRemove(payload: unknown): Promise<string>;
  eventCreate?(payload: unknown): Promise<string>;
  eventUpdate?(payload: unknown): Promise<string>;
  eventDelete?(payload: unknown): Promise<string>;
  chronicleBulkMutate?(payload: unknown): Promise<string>;
  eventParticipantsSet?(payload: unknown): Promise<string>;
  sceneEventLink?(payload: unknown): Promise<string>;
  sceneEventLinkBatch?(payload: unknown): Promise<string>;
  sceneEventUnlink?(payload: unknown): Promise<string>;
  eventRelationAdd?(payload: unknown): Promise<string>;
  eventRelationRemove?(payload: unknown): Promise<string>;
  treeNodeCreate(payload: unknown): Promise<string>;
  treeNodeDelete(payload: unknown): Promise<string>;
  treeNodePatch(payload: unknown): Promise<string>;
  temporalScenePatch(payload: unknown): Promise<string>;
  narrativeExtractionCaptureWorkspaceBinding?(
    expectedWorkspacePath: string,
  ): Promise<string>;
  narrativeExtractionCreateRun(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionGetRun(payload: unknown): Promise<string>;
  narrativeExtractionResolveCodexCatalogRevision?(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionCodexCarryoverSource?(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionListResumableRuns(payload: unknown): Promise<string>;
  narrativeExtractionIsRunResumableForReview?(
    payload: unknown,
  ): Promise<string>;
  narrativeExtractionListChronicleTaskResumeCandidates?(
    payload: unknown,
  ): Promise<string>;
  narrativeExtractionListSceneProposals?(payload: unknown): Promise<string>;
  narrativeExtractionListRedecidableProposals?(
    payload: unknown,
  ): Promise<string>;
  narrativeExtractionCancelRun(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionClaimTask(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionFinishTask(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionFailTask(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionSaveProposalSet(
    payload: unknown,
    workspaceBinding: unknown,
  ): Promise<string>;
  narrativeExtractionCreateHumanDerivedRevision(
    payload: unknown,
  ): Promise<string>;
  narrativeExtractionGetRunReviewBundle(payload: unknown): Promise<string>;
  narrativeExtractionAppendRevision(payload: unknown): Promise<string>;
  narrativeExtractionDiscardUnreadableD4Proposal?(
    payload: unknown,
  ): Promise<string>;
  narrativeExtractionAppendDecision(payload: unknown): Promise<string>;
  narrativeExtractionAppendHumanDecision(payload: unknown): Promise<string>;
  narrativeExtractionChronicleBulkApprove(payload: unknown): Promise<string>;
  narrativeExtractionReapproveAppliedProposals(
    payload: unknown,
  ): Promise<string>;
  narrativeExtractionReviseAndDecide(payload: unknown): Promise<string>;
  narrativeExtractionReviseAndDecideAsHuman(payload: unknown): Promise<string>;
  narrativeExtractionSetHumanFieldLock(payload: unknown): Promise<string>;
  narrativeExtractionPrepareCommit(payload: unknown): Promise<string>;
  narrativeExtractionApplyCommit(payload: unknown): Promise<string>;
  narrativeExtractionGetCommitStatus(payload: unknown): Promise<string>;
  narrativeExtractionUndoCommit(payload: unknown): Promise<string>;
  narrativeExtractionRedoCommit(payload: unknown): Promise<string>;
  narrativeAuthorOrderCreate?(payload: unknown): Promise<string>;
  narrativeAuthorOrderList?(
    projectId: string,
    skipBrokenRows?: boolean,
  ): Promise<string>;
  narrativeAuthorOrderCancel?(payload: unknown): Promise<string>;
  // Structure health: author decision
  narrativeStructureHealthDecide?(payload: unknown): Promise<string>;
  // Structure health: author reads
  narrativeStructureHealthList?(payload: unknown): Promise<string>;
  narrativeStructureHealthDetail?(payload: unknown): Promise<string>;
  // Gate C2-T1: Attention typed writer / Maintenance Inbox read model
  narrativeMaintenanceAttentionSet?(payload: unknown): Promise<string>;
  narrativeMaintenanceAttentionClear?(payload: unknown): Promise<string>;
  narrativeMaintenanceInboxList?(payload: unknown): Promise<string>;
  narrativeMaintenanceHealthSummary?(payload: unknown): Promise<string>;
  narrativeMaintenanceStaleProposalCount?(payload: unknown): Promise<string>;
  narrativeMaintenanceStaleProposalScenes?(payload: unknown): Promise<string>;
  // Gate C2 Run Kind Policy: the five named operations replacing the old
  // two-value rebuildNarrativeDependencyIndex(mode: verify|repair)
  verifyNarrativeDependencyGraph?(payload: unknown): Promise<string>;
  rebuildNarrativeDerivedState?(payload: unknown): Promise<string>;
  getNarrativeBackfillStatus?(payload: unknown): Promise<string>;
  retryNarrativeLegacyBackfill?(payload: unknown): Promise<string>;
  repairNarrativeDependencyDeclarations?(payload: unknown): Promise<string>;
  // post_effect pure-db 7 コマンド
  listPostEffectRuns(
    projectId: string,
    effectType?: string | null,
    limit?: number | null,
    offset?: number | null,
  ): Promise<string>;
  listSceneLensForProject(projectId: string): Promise<string>;
  listAnnotationsForScene(
    projectId: string,
    sceneId: string,
    status?: string | null,
  ): Promise<string>;
  listAnnotationsForProject(
    projectId: string,
    status?: string | null,
  ): Promise<string>;
  updateAnnotationStatus(
    annotationId: string,
    status: string,
    projectId: string,
  ): Promise<string>;
  replyToAnnotation(args: unknown): Promise<string>;
  savePostEffectAnnotations(
    projectId: string,
    sceneId: string,
    annotations: unknown,
  ): Promise<void>;
  // license（Phase 3e）。optional は旧 .node とのversion skewを明示エラーに
  // するため。runLicenseValidateCycleはrenderer commandではなくmain scheduler専用。
  getLicenseState?(): Promise<string>;
  activateLicense?(key: string): Promise<string>;
  revalidateLicense?(): Promise<string>;
  deactivateLicense?(): Promise<string>;
  runLicenseValidateCycle?(): Promise<string | null>;
  // renderer command ではなく、Change Feed を駆動する Electron main
  // scheduler 専用。1回につきNative側の有界batchを最大1件処理する。
  runNarrativeFreshnessCycle?(): Promise<string | null>;
  // main-only enqueue snapshot for the serialized system-work seam. This is
  // synchronous so a request can be bound before it enters the pending queue.
  getNarrativeMaintenanceWorkspaceBinding?(): string | null;
  // renderer/preload には公開しない serialized system-work seam。入力は
  // Electron main scheduler が coalesce 済みの project-scoped work DTO。
  beginNarrativeMaintenanceAttempt?(
    attemptId: string,
    workspaceBinding: unknown,
  ): Promise<string>;
  cancelNarrativeMaintenanceAttempt?(
    attemptId: string,
    reason: string,
  ): Promise<string>;
  runNarrativeMaintenanceCycle?(payload: unknown): Promise<string>;
  ackNarrativeMaintenanceDelivery?(sequence: number): Promise<string>;
  resolveNarrativeMaintenanceDelivery?(sequence: number): Promise<string>;
  // post_effect run 系（Phase 3d）。settings は dispatch が1回だけ読んだ
  // AiSettings snapshot。API key は未登録時 null、safeStorage lookup 自体が
  // 失敗した場合は apiKeyError に生メッセージを載せる。native は cache hit なら
  // secret snapshot を使わず返せるため、lookup失敗をここでinvoke rejectにしない。
  // optional は旧 .node とのversion skewをrequireNapiMethodで明示エラー化するため。
  startPostEffectRun?(
    args: unknown,
    settings: unknown,
    apiKey: string | null,
    apiKeyError: string | null,
  ): Promise<string>;
  startPostEffectRunMulti?(
    args: unknown,
    settings: unknown,
    apiKey: string | null,
    apiKeyError: string | null,
  ): Promise<string>;
  abortPostEffectRun?(runId: string, projectId: string): Promise<void>;
  // AI チャット（Phase 3 バッチ3a）。args は FE の camelCase 引数一式、settings は
  // dispatchInvoke が getAiSettings で1回だけ読んだ AiSettings スナップショット
  // （キー解決と送信を同一スナップショットで行い Tauri の原子的単一読込に揃える）、
  // apiKey は main の safeStorage で解決した平文（napi は keyring を触らない）。
  getAiSettings(): Promise<string>;
  sendChatMessage(
    args: CommandArgs & { disableRetry429?: boolean },
    settings: unknown,
    apiKey: string,
  ): Promise<string>;
  sendChatMessageStream(
    args: unknown,
    settings: unknown,
    apiKey: string,
  ): Promise<void>;
  abortChatStream(streamId: string): Promise<boolean>;
  // AI Phase 3b（settings snapshot + safeStorage key注入は3a chatと同じ）。
  // optional は旧 .node とのバージョンスキューを型境界で表すため。コマンド実行時は
  // requireNapiMethod が必ず存在確認し、欠落を明示エラーにする。
  saveAiSettings?(settings: unknown): Promise<void>;
  setAsideBrokenAiSettings?(): boolean; // main が足す。Native には無い。
  sendInlineAiStream?(
    args: unknown,
    settings: unknown,
    apiKey: string,
  ): Promise<void>;
  abortInlineAiStream?(streamId: string): Promise<boolean>;
  sendAgentMessage?(
    args: unknown,
    settings: unknown,
    apiKey: string,
  ): Promise<string>;
  listAiModels?(
    args: unknown,
    settings: unknown,
    apiKey: string,
  ): Promise<string>;
  testAiConnection?(
    args: unknown,
    settings: unknown,
    apiKey: string,
  ): Promise<string>;
  onEvent(callback: (...args: unknown[]) => unknown): void;
}

/**
 * API キー解決の窓口（実体は electron/main/keyStore.ts の SecretsBridge）。
 * napi のチャットコマンドは平文キーを引数注入で受けるため、dispatchInvoke が
 * 送信直前に safeStorage 経由でキーを解決する。renderer には平文を出さない
 * （解決は main プロセス内で完結）。keyStore の SecretsBridge が構造的に満たす。
 */
export interface SecretsResolver {
  /** 設定 + FE 引数(provider/endpoint override) から実効 API キーを解決。空文字許容。 */
  resolveApiKeyForRequest(
    settings: unknown,
    argProvider: unknown,
    argEndpointId: unknown,
  ): string;
  /** list_ai_models用。未登録はnull、ストア/復号エラーはthrow。 */
  getApiKeyForRequest?(
    settings: unknown,
    argProvider: unknown,
    argEndpointId: unknown,
  ): string | null;
  /**
   * Whether a key exists for (provider, endpoint): the endpoint's own account,
   * and for the OpenAI-compatible `default` endpoint also the legacy account
   * (`keyringUserCandidates`). Store or decryption errors throw. Only the
   * presence leaves; the plaintext never does (DR-DD1B-5).
   */
  hasApiKey?(provider: string, endpointId: string | null): boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// コマンド表 + 引数アダプタ
// ─────────────────────────────────────────────────────────────────────────────

export type CommandArgs = Record<string, unknown>;

/**
 * Tauri の「invalid args」系エラーの近似（誰も文字列一致していないが、
 * デバッグ時に Tauri 側と同じ語彙で読めるようにする）。
 */
function requireString(args: CommandArgs, key: string, cmd: string): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a string`,
    );
  }
  return value;
}

export class ExternalMountWriteConflict extends Error {
  readonly kind = "conflict";
}

export function requireExternalMountWriteArgs(args: CommandArgs): {
  rootId: string;
  relPath: string;
  content: string;
  expectedContent?: string;
} {
  const cmd = "external_mount_write_file";
  return {
    rootId: requireString(args, "rootId", cmd),
    relPath: requireString(args, "relPath", cmd),
    content: requireString(args, "content", cmd),
    ...(args.expectedContent !== undefined && {
      expectedContent: requireString(args, "expectedContent", cmd),
    }),
  };
}

function requireD4DiscardProposalArgs(args: CommandArgs): CommandArgs {
  const command = "narrative_extraction_discard_unreadable_d4_proposal";
  const keys = Object.keys(args).sort();
  if (keys.join(",") !== "projectId,proposalId") {
    throw new Error(`invalid args for command \`${command}\``);
  }
  for (const key of keys) {
    const value = requireString(args, key, command);
    if (value.trim().length === 0 || value.length > 512) {
      throw new Error(`invalid args \`${key}\` for command \`${command}\``);
    }
  }
  return { projectId: args.projectId, proposalId: args.proposalId };
}

function requireCanonicalPositiveDecimalString(
  args: CommandArgs,
  key: string,
  cmd: string,
): string {
  const value = requireNonEmptyString(args, key, cmd);
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a canonical positive decimal integer`,
    );
  }
  return value;
}

/** restore_backup は renderer 入力をそのままfilesystem pathへ渡さない。 */
function requireBackupFileName(args: CommandArgs): string {
  const command = "restore_backup";
  const key = "fileName";
  const value = requireString(args, key, command);
  const supportedSuffix = value.endsWith(".db.gz")
    ? ".db.gz"
    : value.endsWith(".db")
      ? ".db"
      : null;
  const stemLength = supportedSuffix
    ? value.length - "grimodex-".length - supportedSuffix.length
    : 0;
  if (
    !value.startsWith("grimodex-") ||
    stemLength < 1 ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..")
  ) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a safe grimodex-*.db or grimodex-*.db.gz basename`,
    );
  }
  return value;
}

function requireRecoveryCandidateId(
  args: CommandArgs,
  command: string,
): string {
  const key = "candidateId";
  const value = requireString(args, key, command);
  if (!/^rc_[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected an opaque rc_ recovery candidate id`,
    );
  }
  return value;
}

function requirePresent(args: CommandArgs, key: string, cmd: string): unknown {
  if (!Object.hasOwn(args, key) || args[key] === undefined) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: missing required key ${key}`,
    );
  }
  return args[key];
}

/** Tauri の nested struct 引数の近似（null / 配列 / primitive は拒否）。 */
function requireRecord(
  args: CommandArgs,
  key: string,
  cmd: string,
): CommandArgs {
  const value = requirePresent(args, key, cmd);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected an object`,
    );
  }
  return value as CommandArgs;
}

function requireRecallKeys(args: CommandArgs) {
  const cmd = "semantic_search";
  requireExactKeys(args, ["expectedWorkspacePath", "projectId", "verify"], cmd);
  const keys = requireRecord(args, "verify", cmd);
  requireExactKeys(keys, ["scenes", "messages"], cmd);
  const scenes = requireArray(keys, "scenes", cmd);
  const messages = requireArray(keys, "messages", cmd);
  if (scenes.length + messages.length > 16)
    throw new Error("Too many recall candidates");
  for (const items of [scenes, messages]) {
    for (const item of items) {
      const key = requireRecord({ item }, "item", cmd);
      const fields =
        items === scenes
          ? ["sceneId", "modelId", "chunkerVersion", "contentHash"]
          : ["messageId", "sessionId", "contentHash"];
      requireExactKeys(
        key,
        items === scenes ? [...fields, "embeddingDim"] : fields,
        cmd,
      );
      for (const field of fields) requireNonEmptyString(key, field, cmd);
      if (!/^[0-9a-f]{64}$/.test(String(key.contentHash)))
        throw new Error("Invalid recall hash");
      if (items === scenes) requireUnsignedInteger(key, "embeddingDim", cmd);
    }
  }
  return keys;
}

function requireChronicleTaskResumeCandidatesPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_extraction_list_chronicle_task_resume_candidates";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "limit"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const projectId = requireNonEmptyString(payload, "projectId", command);
  if (projectId.trim().length === 0 || projectId.trim() !== projectId) {
    throw new Error(
      `invalid args \`projectId\` for command \`${command}\`: expected a non-empty exact string`,
    );
  }
  if (!Object.hasOwn(payload, "limit") || payload.limit === undefined) {
    return { projectId };
  }
  const limit = requireSafeInteger(payload, "limit", command);
  if (limit < 1 || limit > 100) {
    throw new Error(
      `invalid args \`limit\` for command \`${command}\`: expected an integer from 1 through 100`,
    );
  }
  return { projectId, limit };
}

/**
 * The page size cap lives in Native (SCENE_PROPOSALS_PAGE_MAX) and cuts a larger
 * request down to it; Main only keeps the value a Rust `u32` can hold.
 */
const SCENE_PROPOSALS_LIMIT_WIRE_MAX = 0xffff_ffff;
/**
 * An identity or cursor longer than this cannot be one of ours. Native counts
 * UTF-8 bytes (`IDENTITY_MAX_BYTES`) and is the final authority; Main counts the
 * same unit so a multi-byte id is refused here with the same limit.
 */
const SCENE_PROPOSALS_ID_MAX_BYTES = 256;

function requireProposalPagePayload(
  args: CommandArgs,
  command:
    | "narrative_extraction_list_scene_proposals"
    | "narrative_extraction_list_redecidable_proposals",
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "cursor", "limit"]);
  const sceneScoped = command === "narrative_extraction_list_scene_proposals";
  if (sceneScoped) allowedKeys.add("sceneId");
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const exactString = (key: "projectId" | "sceneId" | "cursor") => {
    const value = requireNonEmptyString(payload, key, command);
    if (
      value.trim().length === 0 ||
      value.trim() !== value ||
      new TextEncoder().encode(value).length > SCENE_PROPOSALS_ID_MAX_BYTES
    ) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a non-empty exact string of at most ${SCENE_PROPOSALS_ID_MAX_BYTES} bytes`,
      );
    }
    return value;
  };
  const validated: CommandArgs = {
    projectId: exactString("projectId"),
  };
  if (sceneScoped) validated.sceneId = exactString("sceneId");
  if (Object.hasOwn(payload, "cursor") && payload.cursor !== undefined) {
    validated.cursor = exactString("cursor");
  }
  if (Object.hasOwn(payload, "limit") && payload.limit !== undefined) {
    const limit = requireSafeInteger(payload, "limit", command);
    if (limit < 1 || limit > SCENE_PROPOSALS_LIMIT_WIRE_MAX) {
      throw new Error(
        `invalid args \`limit\` for command \`${command}\`: expected a positive integer`,
      );
    }
    validated.limit = limit;
  }
  return validated;
}

function requireReapproveAppliedProposalsPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_extraction_reapprove_applied_proposals";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "targets"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const exactString = (
    record: CommandArgs,
    key: string,
    path: string,
  ): string => {
    const value = requireNonEmptyString(record, key, command);
    if (value.trim() !== value) {
      throw new Error(
        `invalid args \`${path}\` for command \`${command}\`: expected a non-empty exact string`,
      );
    }
    return value;
  };
  const projectId = exactString(payload, "projectId", "projectId");
  const rawTargets = requireArray(payload, "targets", command);
  if (rawTargets.length < 1 || rawTargets.length > 200) {
    throw new Error(
      `invalid args \`targets\` for command \`${command}\`: expected 1..200 items`,
    );
  }
  const seenProposalIds = new Set<string>();
  const targets = rawTargets.map((value, index) => {
    const path = `targets[${index}]`;
    const target = requireRecord({ value }, "value", command);
    if (
      Object.keys(target).length !== 2 ||
      !Object.hasOwn(target, "proposalId") ||
      !Object.hasOwn(target, "revisionId")
    ) {
      throw new Error(
        `invalid args \`${path}\` for command \`${command}\`: expected exactly proposalId and revisionId`,
      );
    }
    const proposalId = exactString(target, "proposalId", `${path}.proposalId`);
    if (seenProposalIds.has(proposalId)) {
      throw new Error(
        `invalid args \`${path}.proposalId\` for command \`${command}\`: duplicate proposalId`,
      );
    }
    seenProposalIds.add(proposalId);
    return {
      proposalId,
      revisionId: exactString(target, "revisionId", `${path}.revisionId`),
    };
  });
  return { projectId, targets };
}

function requireReviewResumabilityPayload(args: CommandArgs): CommandArgs {
  const command = "narrative_extraction_is_run_resumable_for_review";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["runId", "projectId", "surfacePathId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const exactString = (key: "runId" | "projectId" | "surfacePathId") => {
    const value = requireNonEmptyString(payload, key, command);
    if (value.trim().length === 0 || value.trim() !== value) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a non-empty exact string`,
      );
    }
    return value;
  };
  return {
    runId: exactString("runId"),
    projectId: exactString("projectId"),
    surfacePathId: exactString("surfacePathId"),
  };
}

function requireNarrativeExtractionWorkspaceBinding(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const binding = requireRecord(args, "workspaceBinding", command);
  const keys = Object.keys(binding);
  if (
    keys.length !== 3 ||
    !Object.hasOwn(binding, "authorityId") ||
    !Object.hasOwn(binding, "generation") ||
    !Object.hasOwn(binding, "authorityInstanceId")
  ) {
    throw new Error(
      `invalid args \`workspaceBinding\` for command \`${command}\`: expected exact authorityId/generation/authorityInstanceId binding`,
    );
  }
  const authorityId = requireNonEmptyString(binding, "authorityId", command);
  if (authorityId.trim() !== authorityId) {
    throw new Error(
      `invalid args \`authorityId\` for command \`${command}\`: expected a non-empty exact string`,
    );
  }
  const generation = requireSafeInteger(binding, "generation", command);
  if (generation < 1) {
    throw new Error(
      `invalid args \`generation\` for command \`${command}\`: expected a positive safe integer`,
    );
  }
  const authorityInstanceId = requireNonEmptyString(
    binding,
    "authorityInstanceId",
    command,
  );
  if (!/^[1-9][0-9]*$/u.test(authorityInstanceId)) {
    throw new Error(
      `invalid args \`authorityInstanceId\` for command \`${command}\`: expected a canonical positive decimal integer`,
    );
  }
  return { authorityId, generation, authorityInstanceId };
}

function requireNarrativeExtractionBoundMutation(
  args: CommandArgs,
  command: string,
): readonly [unknown, CommandArgs] {
  if (
    Object.keys(args).some(
      (key) => key !== "payload" && key !== "workspaceBinding",
    )
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: unknown top-level field`,
    );
  }
  return [
    requirePresent(args, "payload", command),
    requireNarrativeExtractionWorkspaceBinding(args, command),
  ];
}

/**
 * `narrative_extraction_resolve_codex_catalog_revision` (DR-CSX-1): read-only.
 * The payload names only the Project; Native derives the Source key and the
 * token itself, so the renderer cannot ask for any other Source.
 */
function requireResolveCodexCatalogRevisionArgs(
  args: CommandArgs,
): readonly [CommandArgs, CommandArgs] {
  const command = "narrative_extraction_resolve_codex_catalog_revision";
  const [, workspaceBinding] = requireNarrativeExtractionBoundMutation(
    args,
    command,
  );
  const payload = requireRecord(args, "payload", command);
  for (const key of Object.keys(payload)) {
    if (key !== "projectId") {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const projectId = requireNonEmptyString(payload, "projectId", command);
  if (projectId.trim() !== projectId) {
    throw new Error(
      `invalid args \`projectId\` for command \`${command}\`: expected a non-empty exact string`,
    );
  }
  return [{ projectId }, workspaceBinding];
}

/**
 * `narrative_extraction_codex_carryover_source`: read-only. The payload names
 * the Project and the Codex folder; Native chooses the earlier structure
 * extraction Runs itself, so the renderer cannot ask for any other record.
 * confirmedRef=nir1-d2a-codex-carryover-read-proposal/1#caller-profile-egress
 */
function requireCodexCarryoverSourceArgs(
  args: CommandArgs,
): readonly [CommandArgs, CommandArgs] {
  const command = "narrative_extraction_codex_carryover_source";
  const [, workspaceBinding] = requireNarrativeExtractionBoundMutation(
    args,
    command,
  );
  const payload = requireRecord(args, "payload", command);
  for (const key of Object.keys(payload)) {
    if (key !== "projectId" && key !== "folderId") {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const exact = (key: "projectId" | "folderId"): string => {
    const value = requireNonEmptyString(payload, key, command);
    if (value.trim() !== value) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a non-empty exact string`,
      );
    }
    return value;
  };
  return [
    { projectId: exact("projectId"), folderId: exact("folderId") },
    workspaceBinding,
  ];
}

function requireNarrativeExtractionCaptureWorkspacePath(
  args: CommandArgs,
): string {
  const command = "narrative_extraction_capture_workspace_binding";
  if (
    Object.keys(args).length !== 1 ||
    !Object.hasOwn(args, "expectedWorkspacePath")
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: expected only expectedWorkspacePath`,
    );
  }
  const path = requireNonEmptyString(args, "expectedWorkspacePath", command);
  if (path.trim() !== path) {
    throw new Error(
      `invalid args \`expectedWorkspacePath\` for command \`${command}\`: expected a non-empty exact string`,
    );
  }
  return path;
}

function requireTrashBinRestorePayload(args: CommandArgs): CommandArgs {
  const command = "trash_bin_restore";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set([
    "requestId",
    "sessionId",
    "projectId",
    "itemId",
    "boardIdOverride",
    "dropX",
    "dropY",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of ["requestId", "sessionId", "projectId", "itemId"]) {
    requireNonEmptyString(payload, key, command);
  }
  optionalString(payload, "boardIdOverride", command);
  optionalNumber(payload, "dropX", command);
  optionalNumber(payload, "dropY", command);
  return payload;
}

const NARRATIVE_RUNTIME_MODES = new Set([
  "disabled",
  "review-only",
  "manual-apply",
  "automatic",
]);

function requireNarrativeRuntimePolicySetPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_runtime_policy_set";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set([
    "expectedVersion",
    "runtimeMode",
    "maintenanceEnabled",
    "genericImportEnabled",
    "backgroundAiEnabled",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of allowedKeys) {
    if (!Object.hasOwn(payload, key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: missing required key ${key}`,
      );
    }
  }
  const expectedVersion = requireSafeInteger(
    payload,
    "expectedVersion",
    command,
  );
  if (expectedVersion < 0) {
    throw new Error(
      `invalid args \`expectedVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  const runtimeMode = requireString(payload, "runtimeMode", command);
  if (!NARRATIVE_RUNTIME_MODES.has(runtimeMode)) {
    throw new Error(
      `invalid args \`runtimeMode\` for command \`${command}\`: expected disabled|review-only|manual-apply|automatic`,
    );
  }
  requireBoolean(payload, "maintenanceEnabled", command);
  requireBoolean(payload, "genericImportEnabled", command);
  requireBoolean(payload, "backgroundAiEnabled", command);
  return {
    expectedVersion,
    runtimeMode,
    maintenanceEnabled: payload.maintenanceEnabled,
    genericImportEnabled: payload.genericImportEnabled,
    backgroundAiEnabled: payload.backgroundAiEnabled,
  };
}

const NARRATIVE_MAINTENANCE_ATTENTION_DISPOSITIONS = new Set([
  "snoozed",
  "dismissed",
  "flagged",
]);

// 判断の口（narrative_structure_health_decide）。人の操作の経路（Main が origin "human" から
// authorityRoute "human-direct" を結ぶ）だけを通す。Main が結ぶ権限の項目は許し、判断の 6 項目
// 以外の項目は拒む。Native へ渡すのは 6 項目だけ（Rust の DTO は未知の項目を拒む）。
const STRUCTURE_HEALTH_DECIDE_MAIN_BOUND_KEYS = [
  "origin",
  "authorityRoute",
  "authoritySessionId",
  "caller",
  "controls",
  "eventUid",
  "originalTransactionId",
  "provenance",
  "undoJournalId",
  "writesAuthorityProtectedField",
] as const;
const STRUCTURE_HEALTH_DECIDE_DECISIONS: ReadonlySet<string> = new Set([
  "snooze",
  "confirm",
  "dismiss",
  "reopen",
]);
const STRUCTURE_HEALTH_DECIDE_IDENTIFIER_MAX_BYTES = 256;

export function requireAuthorOrderListArgs(
  args: CommandArgs,
): [projectId: string, skipBrokenRows?: boolean] {
  const command = "narrative_author_order_list";
  requireExactKeys(args, ["projectId", "skipBrokenRows"], command);
  const projectId = requireNonEmptyString(args, "projectId", command);
  return Object.hasOwn(args, "skipBrokenRows")
    ? [projectId, requireBoolean(args, "skipBrokenRows", command)]
    : [projectId];
}

function requireAuthorOrderWrite(
  args: CommandArgs,
  command: "narrative_author_order_create" | "narrative_author_order_cancel",
): CommandArgs {
  requireExactKeys(args, ["payload"], command);
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
  ]);
  const cancel = command === "narrative_author_order_cancel";
  requireExactKeys(
    payload,
    [
      "projectId",
      "seen",
      ...HUMAN_DIRECT_WRITE_CONTEXT_KEYS,
      ...(cancel ? ["orderId", "rowVersion"] : ["before", "after"]),
    ],
    command,
  );
  if (cancel) {
    requireNonEmptyString(payload, "orderId", command);
    requireNonNegativeSafeInteger(payload, "rowVersion", command);
  }
  const seen = requireRecord(payload, "seen", command);
  requireExactKeys(seen, ["before", "after"], command);
  for (const key of ["before", "after"]) {
    if (cancel && seen[key] === null) continue;
    const scene = typeof seen[key] !== "number";
    if (scene) {
      if (!chronicleChecks.sceneSeen(seen[key]))
        throw new Error(`invalid scene seen for command \`${command}\``);
      requireNonNegativeSafeInteger(
        requireRecord(seen, key, command),
        "version",
        command,
      );
    } else {
      requireNonNegativeSafeInteger(seen, key, command);
    }
    if (!cancel) {
      const end = requireRecord(payload, key, command);
      if (end.kind !== (scene ? "scene" : "event")) {
        throw new Error(
          `invalid args \`${key}.kind\` for command \`${command}\``,
        );
      }
      const id = end.kind === "scene" ? "sceneId" : "eventId";
      requireExactKeys(end, ["kind", id], command);
      requireNonEmptyString(end, id, command);
    }
  }
  return payload;
}

function requireStructureHealthDecidePayload(args: CommandArgs): CommandArgs {
  const command = "narrative_structure_health_decide";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set<string>([
    "projectId",
    "findingId",
    "expectedVersion",
    "expectedLineage",
    "decision",
    "untilMs",
    ...STRUCTURE_HEALTH_DECIDE_MAIN_BOUND_KEYS,
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  if (payload.origin !== "human" || payload.authorityRoute !== "human-direct") {
    throw new Error(
      `invalid authority route for command \`${command}\`: only human-direct writes are allowed`,
    );
  }
  const projectId = requireNonEmptyString(payload, "projectId", command);
  const findingId = requireString(payload, "findingId", command);
  if (!/^[0-9a-f]{64}$/.test(findingId)) {
    throw new Error(
      `invalid args \`findingId\` for command \`${command}\`: expected 64 lowercase hex digits`,
    );
  }
  const expectedVersion = requireNonNegativeSafeInteger(
    payload,
    "expectedVersion",
    command,
  );
  const expectedLineage = requireNonEmptyString(
    payload,
    "expectedLineage",
    command,
  );
  const decision = requireString(payload, "decision", command);
  if (!STRUCTURE_HEALTH_DECIDE_DECISIONS.has(decision)) {
    throw new Error(
      `invalid args \`decision\` for command \`${command}\`: expected snooze|confirm|dismiss|reopen`,
    );
  }
  const encoder = new TextEncoder();
  for (const [key, value] of [
    ["projectId", projectId],
    ["expectedLineage", expectedLineage],
  ] as const) {
    if (
      encoder.encode(value).length >
      STRUCTURE_HEALTH_DECIDE_IDENTIFIER_MAX_BYTES
    ) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: too long`,
      );
    }
  }
  const result: CommandArgs = {
    projectId,
    findingId,
    expectedVersion,
    expectedLineage,
    decision,
  };
  if (decision === "snooze") {
    const untilMs = requireSafeInteger(payload, "untilMs", command);
    if (untilMs <= 0) {
      throw new Error(
        `invalid args \`untilMs\` for command \`${command}\`: expected a positive safe integer`,
      );
    }
    result.untilMs = untilMs;
  } else if (payload.untilMs !== undefined && payload.untilMs !== null) {
    throw new Error(
      `invalid args \`untilMs\` for command \`${command}\`: only snooze takes a deadline`,
    );
  }
  return result;
}

function requireStructureHealthListPayload(args: CommandArgs): CommandArgs {
  const command = "narrative_structure_health_list";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "limit", "after"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const projectId = requireNonEmptyString(payload, "projectId", command);
  const limit = requireSafeInteger(payload, "limit", command);
  if (limit < 1 || limit > 200) {
    throw new Error(
      `invalid args \`limit\` for command \`${command}\`: expected an integer from 1 to 200`,
    );
  }
  const result: CommandArgs = { projectId, limit };
  if (payload.after !== undefined && payload.after !== null) {
    const after = requireString(payload, "after", command);
    if (!/^[0-9a-f]{64}$/.test(after)) {
      throw new Error(
        `invalid args \`after\` for command \`${command}\`: expected 64 lowercase hex digits`,
      );
    }
    result.after = after;
  } else if (payload.after === null) {
    result.after = null;
  }
  return result;
}

function requireStructureHealthDetailPayload(args: CommandArgs): CommandArgs {
  const command = "narrative_structure_health_detail";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "findingId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const projectId = requireNonEmptyString(payload, "projectId", command);
  const findingId = requireString(payload, "findingId", command);
  if (!/^[0-9a-f]{64}$/.test(findingId)) {
    throw new Error(
      `invalid args \`findingId\` for command \`${command}\`: expected 64 lowercase hex digits`,
    );
  }
  return { projectId, findingId };
}

function requireNarrativeMaintenanceAttentionSetPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_maintenance_attention_set";
  const payload = requireRecord(args, "payload", command);
  // setBy は actorId + requestId + expectedVersion（OCC）へ置換済み。
  // 旧 wire を送ってきた renderer は unknown field で明示的に落とす。
  const allowedKeys = new Set([
    "projectId",
    "findingKey",
    "disposition",
    "materialBasisDigest",
    "snoozedUntil",
    "actorId",
    "requestId",
    "reason",
    "expectedVersion",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "findingKey", command);
  const disposition = requireString(payload, "disposition", command);
  if (!NARRATIVE_MAINTENANCE_ATTENTION_DISPOSITIONS.has(disposition)) {
    throw new Error(
      `invalid args \`disposition\` for command \`${command}\`: expected snoozed|dismissed|flagged`,
    );
  }
  requireNonEmptyString(payload, "materialBasisDigest", command);
  optionalString(payload, "snoozedUntil", command);
  requireNonEmptyString(payload, "actorId", command);
  requireNonEmptyString(payload, "requestId", command);
  optionalString(payload, "reason", command);
  // OCC トークン: 0 = 行が未作成であることを期待、N = version N の行を期待。
  requireNonNegativeSafeInteger(payload, "expectedVersion", command);
  return payload;
}

function requireNarrativeMaintenanceAttentionClearPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_maintenance_attention_clear";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set([
    "projectId",
    "findingKey",
    "actorId",
    "requestId",
    "expectedVersion",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "findingKey", command);
  requireNonEmptyString(payload, "actorId", command);
  requireNonEmptyString(payload, "requestId", command);
  requireNonNegativeSafeInteger(payload, "expectedVersion", command);
  return payload;
}

function requireNarrativeMaintenanceInboxListPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_maintenance_inbox_list";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  return payload;
}

function requireNarrativeMaintenanceHealthSummaryPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_maintenance_health_summary";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  return payload;
}

function requireNarrativeMaintenanceStaleProposalCountPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_maintenance_stale_proposal_count";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  return payload;
}

function requireNarrativeMaintenanceStaleProposalScenesPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_maintenance_stale_proposal_scenes";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "cursor", "limit"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const validated: CommandArgs = {
    projectId: requireNonEmptyString(payload, "projectId", command),
  };
  if (payload.cursor !== undefined) {
    const cursor = requireNonEmptyString(payload, "cursor", command);
    if (
      cursor.trim().length === 0 ||
      cursor.trim() !== cursor ||
      new TextEncoder().encode(cursor).byteLength > SCENE_PROPOSALS_ID_MAX_BYTES
    ) {
      throw new Error(
        `invalid args \`cursor\` for command \`${command}\`: expected a non-empty exact string of at most ${SCENE_PROPOSALS_ID_MAX_BYTES} bytes`,
      );
    }
    validated.cursor = cursor;
  }
  if (payload.limit !== undefined) {
    const limit = requireSafeInteger(payload, "limit", command);
    if (limit < 1) {
      throw new Error(
        `invalid args \`limit\` for command \`${command}\`: expected a positive integer`,
      );
    }
    validated.limit = limit;
  }
  return validated;
}

// Gate C2 Run Kind Policy: the five named operations replacing the old
// two-value rebuildNarrativeDependencyIndex(mode: verify|repair).

function requireVerifyNarrativeDependencyGraphPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "verify_narrative_dependency_graph";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "attemptId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  if (payload.attemptId !== undefined) {
    requireNonEmptyString(payload, "attemptId", command);
  }
  return payload;
}

function requireRebuildNarrativeDerivedStatePayload(
  args: CommandArgs,
): CommandArgs {
  const command = "rebuild_narrative_derived_state";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId", "attemptId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  if (payload.attemptId !== undefined) {
    requireNonEmptyString(payload, "attemptId", command);
  }
  return payload;
}

function requireGetNarrativeBackfillStatusPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "get_narrative_backfill_status";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  return payload;
}

function requireRetryNarrativeLegacyBackfillPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "retry_narrative_legacy_backfill";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set(["projectId"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  return payload;
}

/**
 * `apply: false`（省略時デフォルト）は sealed repair plan のプレビューのみ。
 * `apply: true` で実行する場合は `planDigest`（直前の preview 呼び出しが
 * 返した digest と一致必須 — Durable Graph が変化していれば native 側で
 * NEX_REPAIR_PLAN_DIGEST_MISMATCH として拒否される）と `leaseOwner`
 * （排他 Repair lease の claim 者識別子）が必須になる。native 側の
 * 前提条件チェック（NEX_REPAIR_*）と重複するが、明らかに欠けている必須
 * フィールドはここで早期に拒否する。
 *
 * `requestId` / `actorId` は preview・apply どちらでも必須。
 * run kind policy（policies/narrative/narrative-run-kind-policy.json の
 * dependency-repair）が `requiredPreconditions: stable-request-id` と
 * `sameRequestIdReuse: idempotent-replay` を宣言しているため、
 * 同じ `requestId` + 同じ plan digest の再送は新規 Repair ではなく
 * idempotent replay として扱われる（stable な値を renderer が採番する）。
 * `actorId` はこの破壊的操作を誰が承認したかの記録で、省略を許すと
 * explicit-confirmation の監査証跡が欠落する。
 */
function requireRepairNarrativeDependencyDeclarationsPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "repair_narrative_dependency_declarations";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set([
    "projectId",
    "verifyRunId",
    "requestId",
    "actorId",
    "apply",
    "planDigest",
    "leaseOwner",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "verifyRunId", command);
  requireNonEmptyString(payload, "requestId", command);
  requireNonEmptyString(payload, "actorId", command);
  const apply = optionalBoolean(payload, "apply", command) ?? false;
  optionalString(payload, "planDigest", command);
  optionalString(payload, "leaseOwner", command);
  if (apply) {
    requireNonEmptyString(payload, "planDigest", command);
    requireNonEmptyString(payload, "leaseOwner", command);
  }
  return payload;
}

function requirePlanFields(
  plan: CommandArgs,
  command: string,
  history = false,
): void {
  rejectUnknownKeys(
    plan,
    [
      "id",
      "threadId",
      "note",
      "phaseType",
      "sortOrder",
      "afterNodeId",
      ...(history ? ["version", "createdAt", "updatedAt"] : []),
    ],
    "plan.",
    command,
  );
  for (const key of ["id", "threadId", "sortOrder"])
    requireNonEmptyString(plan, key, command);
  requireString(plan, "note", command);
  if (
    plan.phaseType != null &&
    !["introduce", "develop", "turn", "climax", "resolve"].includes(
      requireString(plan, "phaseType", command),
    )
  ) {
    throw new Error(`invalid plot phase for ${command}`);
  }
  if (history) {
    requireNonNegativeSafeInteger(plan, "version", command);
    requireNonEmptyString(plan, "createdAt", command);
    requireNonEmptyString(plan, "updatedAt", command);
    nullableString(plan, "afterNodeId", command);
  } else if (plan.afterNodeId != null) {
    requireNonEmptyString(plan, "afterNodeId", command);
  }
}

function requirePlanPayload(
  args: CommandArgs,
  op:
    | "create"
    | "update"
    | "delete"
    | "attach"
    | "detach"
    | "delete_snapshot"
    | "restore_snapshot",
): CommandArgs {
  const command = `plot_thread_plan_${op}`;
  const payload = requireRecord(args, "payload", command);
  requireCanonicalAuthorityContext(payload, command);
  if (payload.authorityRoute !== "human-direct")
    throw new Error(`only human-direct writes are allowed for ${command}`);
  requirePlotMutationIdentity(payload, command);
  if (op === "delete_snapshot" || op === "restore_snapshot") {
    const deletion = requirePlotThreadDeleteSnapshotPayload({
      payload: payload.deletion,
    });
    const thread = requireRecord(deletion, "thread", command);
    if (
      deletion.projectId !== payload.projectId ||
      (deletion.origin !== "human" && deletion.origin !== "redo")
    ) {
      throw new Error(`invalid thread deletion for ${command}`);
    }
    const plans = requireArray(payload, "plans", command);
    if (!plans.length) throw new Error(`missing plans for ${command}`);
    for (const value of plans) {
      const plan = requirePlotSnapshotRecord(value, "plan", command);
      requirePlanFields(plan, command, true);
      if (plan.threadId !== thread.id)
        throw new Error(`invalid plan thread for ${command}`);
    }
  } else {
    if (op !== "create")
      requireNonNegativeSafeInteger(payload, "baseVersion", command);
    if (op === "delete") requireNonEmptyString(payload, "id", command);
    else requirePlanFields(requireRecord(payload, "plan", command), command);
    if (op === "attach" || op === "detach")
      requireNonEmptyString(payload, "nodeId", command);
    if (op === "detach")
      requireNonEmptyString(payload, "attachRequestId", command);
  }
  return payload;
}

function requirePlotThreadBranchCreatePayload(args: CommandArgs): CommandArgs {
  const command = "plot_thread_branch_create";
  const payload = requireRecord(args, "payload", command);
  requirePlotMutationIdentity(payload, command);
  const requiredStringKeys = [
    "projectId",
    "fromThreadId",
    "toThreadId",
    "atNodeId",
  ] as const;
  for (const key of requiredStringKeys) {
    if (requireString(payload, key, command).length === 0) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  }
  if (Object.hasOwn(payload, "id")) {
    if (requireString(payload, "id", command).length === 0) {
      throw new Error(
        `invalid args \`id\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  }
  const kind = requireString(payload, "kind", command);
  if (kind !== "branch" && kind !== "merge") {
    throw new Error(
      `invalid args \`kind\` for command \`${command}\`: expected branch or merge`,
    );
  }
  return payload;
}

const PLOT_MUTATION_ORIGINS = new Set([
  "human",
  "ai-apply",
  "import",
  "undo",
  "redo",
  "restore",
]);

function requirePlotMutationIdentity(
  payload: CommandArgs,
  command: string,
): void {
  for (const key of [
    "projectId",
    "requestId",
    "sessionId",
    "eventUid",
  ] as const) {
    requireNonEmptyString(payload, key, command);
  }
  const origin = requireString(payload, "origin", command);
  if (!PLOT_MUTATION_ORIGINS.has(origin)) {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: expected a supported Change Feed origin`,
    );
  }
  const originalTransactionId = optionalString(
    payload,
    "originalTransactionId",
    command,
  );
  const undoJournalId = optionalString(payload, "undoJournalId", command);
  if ((origin === "undo" || origin === "redo") && !originalTransactionId) {
    throw new Error(
      `invalid args \`originalTransactionId\` for command \`${command}\`: undo/redo requires lineage`,
    );
  }
  if ((origin === "undo" || origin === "redo") && !undoJournalId) {
    throw new Error(
      `invalid args \`undoJournalId\` for command \`${command}\`: undo/redo requires journal lineage`,
    );
  }
  if (origin !== "undo" && origin !== "redo" && originalTransactionId) {
    throw new Error(
      `invalid args \`originalTransactionId\` for command \`${command}\`: forward mutation cannot name lineage`,
    );
  }
  if (origin !== "undo" && origin !== "redo" && undoJournalId) {
    throw new Error(
      `invalid args \`undoJournalId\` for command \`${command}\`: forward mutation cannot name lineage`,
    );
  }
}

function requirePlotCreatePayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  requirePlotMutationIdentity(payload, command);
  return payload;
}

function requirePlotVersionedPatch(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const patch = requireRecord(args, "patch", command);
  requirePlotMutationIdentity(patch, command);
  const baseVersion = requireSafeInteger(patch, "baseVersion", command);
  if (baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  return patch;
}

function requirePlotDeletePayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  requirePlotMutationIdentity(payload, command);
  requireNonEmptyString(payload, "id", command);
  const baseVersion = requireSafeInteger(payload, "baseVersion", command);
  if (baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  return payload;
}

function requireForeshadowVersionedPatch(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const patch = requireRecord(args, "patch", command);
  requireForeshadowMutationIdentity(patch, command);
  if (
    command === "foreshadow_update" ||
    command === "foreshadow_update_setup"
  ) {
    requireForeshadowRendererAuthority(patch, command, [
      "human-direct",
      "history-replay",
      "restore-or-migration",
    ]);
  }
  const baseVersion = requireSafeInteger(patch, "baseVersion", command);
  if (baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  return patch;
}

const HUMAN_DIRECT_WRITE_CONTEXT_KEYS = [
  "requestId",
  "sessionId",
  "writerSessionId",
  // Main binds this to every renderer write with an authority route.
  "authoritySessionId",
  "eventUid",
  "origin",
  "authorityRoute",
  "caller",
  "controls",
  "provenance",
  "writesAuthorityProtectedField",
  "originalTransactionId",
  "undoJournalId",
] as const;

const IDENTITY_CORRECTION_RULE_FIELDS_KEYS = [
  "kind",
  "scopeKind",
  "scopeSceneId",
  "surfaceText",
  "entryId",
  "otherEntryId",
  "canonicalName",
  "keepPreviousAsAlias",
  "reason",
] as const;

function requireIdentityCorrectionWritePayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  requireExactKeys(
    args,
    command === "identity_correction_rule_supersede"
      ? ["previousRevisionId", "payload"]
      : ["payload"],
    command,
  );
  const payload = requireRecord(args, "payload", command);
  const isRetire = command === "identity_correction_rule_retire";
  requireExactKeys(
    payload,
    [
      ...(isRetire
        ? ["projectId", "previousRevisionId", "context"]
        : ["projectId", "fields", "context"]),
      ...HUMAN_DIRECT_WRITE_CONTEXT_KEYS,
    ],
    command,
  );
  requireNonEmptyString(payload, "projectId", command);
  if (isRetire) {
    requireNonEmptyString(payload, "previousRevisionId", command);
  } else {
    const fields = requireRecord(payload, "fields", command);
    requireExactKeys(fields, IDENTITY_CORRECTION_RULE_FIELDS_KEYS, command);
    requireNonEmptyString(fields, "kind", command);
    requireNonEmptyString(fields, "scopeKind", command);
    for (const key of [
      "scopeSceneId",
      "surfaceText",
      "entryId",
      "otherEntryId",
      "canonicalName",
      "reason",
    ]) {
      if (
        Object.hasOwn(fields, key) &&
        fields[key] !== null &&
        typeof fields[key] !== "string"
      ) {
        throw new Error(
          `invalid args \`${key}\` for command \`${command}\`: expected a string or null`,
        );
      }
    }
    if (
      Object.hasOwn(fields, "keepPreviousAsAlias") &&
      fields.keepPreviousAsAlias !== null &&
      typeof fields.keepPreviousAsAlias !== "boolean"
    ) {
      throw new Error(
        `invalid args \`keepPreviousAsAlias\` for command \`${command}\`: expected a boolean or null`,
      );
    }
  }
  const context = requireRecord(payload, "context", command);
  requireExactKeys(context, ["sessionId"], command);
  requireNonEmptyString(context, "sessionId", command);
  if (
    Object.hasOwn(payload, "sessionId") &&
    payload.sessionId !== context.sessionId
  ) {
    throw new Error(
      `invalid args \`context.sessionId\` for command \`${command}\`: expected to match \`sessionId\``,
    );
  }
  if (
    requireString(payload, "origin", command) !== "human" ||
    requireString(payload, "authorityRoute", command) !== "human-direct"
  ) {
    throw new Error(
      `invalid authority route for command \`${command}\`: only human-direct writes are allowed`,
    );
  }
  if (
    payload.provenance !== null ||
    payload.originalTransactionId !== null ||
    payload.undoJournalId !== null
  ) {
    throw new Error(
      `invalid authority context for command \`${command}\`: revision writes are forward human mutations`,
    );
  }
  requireCanonicalAuthorityContext(payload, command);
  if (command === "identity_correction_rule_supersede") {
    requireNonEmptyString(args, "previousRevisionId", command);
  }
  return payload;
}

function requireIdentityCorrectionSurfaceInputs(
  args: CommandArgs,
): IdentityCorrectionSurfaceInput[] {
  const command = "identity_correction_resolve_surfaces";
  requireExactKeys(args, ["projectId", "inputs"], command);
  requireNonEmptyString(args, "projectId", command);
  const inputs = requireArray(args, "inputs", command);
  if (inputs.length > 2_000) {
    throw new Error(
      `invalid args \`inputs\` for command \`${command}\`: maximum length is 2000`,
    );
  }
  return inputs.map((value, index) => {
    const key = `inputs[${index}]`;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an object`,
      );
    }
    const input = value as CommandArgs;
    requireExactKeys(input, ["surface", "sceneIds"], command);
    const surface = requireNonEmptyString(input, "surface", command);
    if (surface.length > 512) {
      throw new Error(
        `invalid args \`${key}.surface\` for command \`${command}\`: maximum length is 512`,
      );
    }
    const sceneIds = requireArray(input, "sceneIds", command);
    if (sceneIds.length > 2_000) {
      throw new Error(
        `invalid args \`${key}.sceneIds\` for command \`${command}\`: maximum length is 2000`,
      );
    }
    return {
      surface,
      sceneIds: sceneIds.map((sceneId, sceneIndex) => {
        if (typeof sceneId !== "string") {
          throw new Error(
            `invalid args \`${key}.sceneIds[${sceneIndex}]\` for command \`${command}\`: expected a string`,
          );
        }
        return sceneId;
      }),
    };
  });
}

function requireIdentityCorrectionExtractionApply(
  args: CommandArgs,
): IdentityCorrectionExtractionApplyRequest {
  const command = "identity_correction_extraction_apply";
  requireExactKeys(args, ["projectId", "runId", "items"], command);
  const projectId = requireNonEmptyString(args, "projectId", command);
  const runId = requireNonEmptyString(args, "runId", command);
  const items = requireArray(args, "items", command);
  if (items.length > 2_000) {
    throw new Error(
      `invalid args \`items\` for command \`${command}\`: maximum length is 2000`,
    );
  }

  const seenProposalIds = new Set<string>();
  const normalizedItems = items.map((value, index) => {
    const key = `items[${index}]`;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an object`,
      );
    }
    const item = value as CommandArgs;
    requireExactKeys(
      item,
      [
        "proposalId",
        "expectedRevisionId",
        "surface",
        "sceneIds",
        "ruleRevisionIds",
        "excludedRuleRevisionIds",
        "outcome",
        "reasonCode",
        "payloadJson",
        "inheritReconciliationEnvelope",
      ],
      command,
    );
    const proposalId = requireNonEmptyString(item, "proposalId", command);
    if (seenProposalIds.has(proposalId)) {
      throw new Error(
        `invalid args \`${key}.proposalId\` for command \`${command}\`: duplicate proposalId`,
      );
    }
    seenProposalIds.add(proposalId);
    const expectedRevisionId = requireNonEmptyString(
      item,
      "expectedRevisionId",
      command,
    );
    const surface = requireNonEmptyString(item, "surface", command);
    if (surface.length > 512) {
      throw new Error(
        `invalid args \`${key}.surface\` for command \`${command}\`: maximum length is 512`,
      );
    }
    const sceneIds = requireArray(item, "sceneIds", command);
    if (
      sceneIds.length > 2_000 ||
      !sceneIds.every(
        (sceneId): sceneId is string =>
          typeof sceneId === "string" && sceneId.length > 0,
      )
    ) {
      throw new Error(
        `invalid args \`${key}.sceneIds\` for command \`${command}\`: expected up to 2000 non-empty strings`,
      );
    }
    const ruleRevisionIds = requireArray(item, "ruleRevisionIds", command);
    const excludedRuleRevisionIds = Object.hasOwn(
      item,
      "excludedRuleRevisionIds",
    )
      ? requireArray(item, "excludedRuleRevisionIds", command)
      : undefined;
    if (
      ruleRevisionIds.length < 1 ||
      ruleRevisionIds.length + (excludedRuleRevisionIds?.length ?? 0) > 16
    ) {
      throw new Error(
        `invalid args \`${key}.ruleRevisionIds\` for command \`${command}\`: expected 1 to 16 ids`,
      );
    }
    const seenRuleRevisionIds = new Set<string>();
    const normalizeRuleRevisionIds = (ids: readonly unknown[], field: string) =>
      ids.map((ruleRevisionId, ruleIndex) => {
        if (typeof ruleRevisionId !== "string" || ruleRevisionId.length === 0) {
          throw new Error(
            `invalid args \`${key}.${field}[${ruleIndex}]\` for command \`${command}\`: expected a non-empty string`,
          );
        }
        if (seenRuleRevisionIds.has(ruleRevisionId)) {
          throw new Error(
            `invalid args \`${key}.${field}\` for command \`${command}\`: duplicate rule revision ID`,
          );
        }
        seenRuleRevisionIds.add(ruleRevisionId);
        return ruleRevisionId;
      });
    const normalizedRuleRevisionIds = normalizeRuleRevisionIds(
      ruleRevisionIds,
      "ruleRevisionIds",
    );
    const normalizedExclusions = excludedRuleRevisionIds && {
      excludedRuleRevisionIds: normalizeRuleRevisionIds(
        excludedRuleRevisionIds,
        "excludedRuleRevisionIds",
      ),
    };

    const outcome = requireString(item, "outcome", command);
    const reasonCode = requireString(item, "reasonCode", command);
    let expectedReasonCode: IdentityCorrectionExtractionApplyItemInput["reasonCode"];
    switch (outcome) {
      case "applied":
        expectedReasonCode = "rule-bound";
        break;
      case "unchanged":
        expectedReasonCode =
          reasonCode === "surface-entry-excluded"
            ? "surface-entry-excluded"
            : "already-bound";
        break;
      case "conflict":
        expectedReasonCode = "rule-conflict";
        break;
      case "scene-split":
        expectedReasonCode = "scene-split";
        break;
      case "stale":
        throw new Error(
          `invalid args \`${key}.outcome\` for command \`${command}\`: stale is Native-owned`,
        );
      default:
        throw new Error(
          `invalid args \`${key}.outcome\` for command \`${command}\`: unsupported outcome`,
        );
    }
    if (expectedReasonCode !== reasonCode) {
      throw new Error(
        `invalid args \`${key}.reasonCode\` for command \`${command}\`: does not match outcome`,
      );
    }
    if (reasonCode === "surface-entry-excluded" && normalizedExclusions) {
      throw new Error(
        `invalid args \`${key}.excludedRuleRevisionIds\` for command \`${command}\`: use ruleRevisionIds for surface-entry-excluded`,
      );
    }

    const hasPayloadJson = Object.hasOwn(item, "payloadJson");
    const hasInheritance = Object.hasOwn(item, "inheritReconciliationEnvelope");
    if (outcome === "applied") {
      if (!hasPayloadJson || !hasInheritance) {
        throw new Error(
          `invalid args \`${key}\` for command \`${command}\`: applied items require payloadJson and inheritReconciliationEnvelope`,
        );
      }
      const payloadJson = requireRecord(item, "payloadJson", command);
      let payloadBytes: number;
      try {
        const encoded = JSON.stringify(payloadJson);
        if (encoded === undefined) throw new Error("not JSON");
        payloadBytes = new TextEncoder().encode(encoded).byteLength;
      } catch {
        throw new Error(
          `invalid args \`${key}.payloadJson\` for command \`${command}\`: expected a JSON object`,
        );
      }
      if (payloadBytes > 256 * 1024) {
        throw new Error(
          `invalid args \`${key}.payloadJson\` for command \`${command}\`: maximum encoded size is 256 KiB`,
        );
      }
      const inheritance = requireRecord(
        item,
        "inheritReconciliationEnvelope",
        command,
      );
      requireExactKeys(
        inheritance,
        ["parentRevisionId", "expectedEnvelopeDigest"],
        command,
      );
      const parentRevisionId = requireNonEmptyString(
        inheritance,
        "parentRevisionId",
        command,
      );
      if (parentRevisionId !== expectedRevisionId) {
        throw new Error(
          `invalid args \`${key}.inheritReconciliationEnvelope.parentRevisionId\` for command \`${command}\`: must match expectedRevisionId`,
        );
      }
      const expectedEnvelopeDigest = requireNonEmptyString(
        inheritance,
        "expectedEnvelopeDigest",
        command,
      );
      return {
        proposalId,
        expectedRevisionId,
        surface,
        sceneIds,
        ruleRevisionIds: normalizedRuleRevisionIds,
        ...normalizedExclusions,
        outcome,
        reasonCode: expectedReasonCode,
        payloadJson,
        inheritReconciliationEnvelope: {
          parentRevisionId,
          expectedEnvelopeDigest,
        },
      };
    }
    if (hasPayloadJson || hasInheritance) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: only applied items may carry payloadJson or inheritReconciliationEnvelope`,
      );
    }
    return {
      proposalId,
      expectedRevisionId,
      surface,
      sceneIds,
      ruleRevisionIds: normalizedRuleRevisionIds,
      ...normalizedExclusions,
      outcome,
      reasonCode: expectedReasonCode,
    };
  });

  return { projectId, runId, items: normalizedItems };
}

function requireIdentityCorrectionRuleReapply(
  args: CommandArgs,
): IdentityCorrectionRuleReapplyPayload {
  const command = "identity_correction_rule_reapply";
  requireExactKeys(args, ["projectId", "ruleRevisionId"], command);
  return {
    projectId: requireNonEmptyString(args, "projectId", command),
    ruleRevisionId: requireNonEmptyString(args, "ruleRevisionId", command),
  };
}

function requireForeshadowMutationIdentity(
  payload: CommandArgs,
  command: string,
): void {
  for (const key of [
    "projectId",
    "requestId",
    "sessionId",
    "eventUid",
  ] as const) {
    requireNonEmptyString(payload, key, command);
  }
  const origin = requireString(payload, "origin", command);
  if (!PLOT_MUTATION_ORIGINS.has(origin)) {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: expected a supported Change Feed origin`,
    );
  }
  const originalTransactionId = optionalString(
    payload,
    "originalTransactionId",
    command,
  );
  if ((origin === "undo" || origin === "redo") && !originalTransactionId) {
    throw new Error(
      `invalid args \`originalTransactionId\` for command \`${command}\`: undo/redo requires lineage`,
    );
  }
  if (origin !== "undo" && origin !== "redo" && originalTransactionId) {
    throw new Error(
      `invalid args \`originalTransactionId\` for command \`${command}\`: forward mutation cannot name lineage`,
    );
  }
  if (Object.hasOwn(payload, "authorityRoute")) {
    requireCanonicalAuthorityContext(payload, command);
  }
}

function requireForeshadowRendererAuthority(
  payload: CommandArgs,
  command: string,
  allowedRoutes: readonly string[],
): void {
  if (!Object.hasOwn(payload, "authorityRoute")) {
    throw new Error(
      `invalid authority route for command \`${command}\`: every Foreshadow mutation requires canonical authority context`,
    );
  }
  requireCanonicalAuthorityContext(payload, command);
  if (!allowedRoutes.includes(String(payload.authorityRoute))) {
    throw new Error(
      `invalid authority route for command \`${command}\`: ${String(payload.authorityRoute)} is not allowed`,
    );
  }
}

function requireForeshadowPayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  requireForeshadowMutationIdentity(payload, command);
  if (
    command === "foreshadow_create" ||
    command === "foreshadow_save_anchors_for_scene" ||
    command === "foreshadow_link_codex" ||
    command === "foreshadow_unlink_codex" ||
    command === "foreshadow_set_setup_strength"
  ) {
    requireForeshadowRendererAuthority(
      payload,
      command,
      command === "foreshadow_create"
        ? ["human-direct", "history-replay", "restore-or-migration"]
        : ["human-direct"],
    );
  }
  return payload;
}

function requireForeshadowDeletePayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireForeshadowPayload(args, command);
  if (command === "foreshadow_delete") {
    requireForeshadowRendererAuthority(payload, command, [
      "human-direct",
      "history-replay",
      "restore-or-migration",
    ]);
  }
  requireNonEmptyString(payload, "id", command);
  requireForeshadowBaseVersion(payload, command);
  return payload;
}

function requireForeshadowAssociationPayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireForeshadowPayload(args, command);
  requireForeshadowRendererAuthority(payload, command, ["human-direct"]);
  requireNonEmptyString(payload, "foreshadowId", command);
  requireNonEmptyString(payload, "codexId", command);
  requireForeshadowBaseVersion(payload, command);
  return payload;
}

function requireForeshadowSetupStrengthPayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireForeshadowPayload(args, command);
  requireForeshadowRendererAuthority(payload, command, ["human-direct"]);
  requireNonEmptyString(payload, "setupId", command);
  requirePresent(payload, "strength", command);
  if (payload.strength !== null && typeof payload.strength !== "string") {
    throw new Error(
      `invalid args \`strength\` for command \`${command}\`: expected a string or null`,
    );
  }
  requireForeshadowBaseVersion(payload, command);
  return payload;
}

function requireForeshadowBaseVersion(
  args: CommandArgs,
  command: string,
): number {
  const baseVersion = requireSafeInteger(args, "baseVersion", command);
  if (baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  return baseVersion;
}

function requireAgentForeshadowUpdatePayload(args: CommandArgs): CommandArgs {
  const command = "agent_foreshadow_update";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "interactive-agent-command",
  ]);
  requireNonEmptyString(payload, "requestId", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "sessionId", command);
  requireNonEmptyString(payload, "foreshadowId", command);
  requireForeshadowBaseVersion(payload, command);
  return payload;
}

function requireAgentForeshadowCreatePayload(args: CommandArgs): CommandArgs {
  const command = "agent_foreshadow_create";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "interactive-agent-command",
  ]);
  requireNonEmptyString(payload, "foreshadowId", command);
  requireNonEmptyString(payload, "title", command);
  return payload;
}

function requireCanonicalAgentCreatePayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireCanonicalWriterIdentity(args, command, [
    "interactive-agent-command",
  ]);
  for (const key of ["projectId", "requestId", "sessionId"]) {
    requireNonEmptyString(payload, key, command);
  }
  return payload;
}

function requireForeshadowAnchorPayloads(
  args: CommandArgs,
  command: string,
): { setups: unknown[]; payoffs: unknown[]; baseVersions: CommandArgs } {
  const setups = requireArray(args, "setups", command);
  const payoffs = requireArray(args, "payoffs", command);
  const baseVersions = requireRecord(args, "baseVersions", command);
  for (const [foreshadowId, value] of Object.entries(baseVersions)) {
    if (
      foreshadowId.length === 0 ||
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw new Error(
        `invalid args \`baseVersions.${foreshadowId}\` for command \`${command}\``,
      );
    }
  }
  setups.forEach((item, index) => {
    const prefix = `setups[${index}]`;
    const setup = requireSceneBundleRecord(item, prefix, command);
    requireNonEmptyString(setup, "foreshadowId", command);
    const baseVersion = requireSafeInteger(setup, "baseVersion", command);
    if (baseVersion < 0) {
      throw new Error(
        `invalid args \`${prefix}.baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
  });
  payoffs.forEach((item, index) => {
    const prefix = `payoffs[${index}]`;
    const payoff = requireSceneBundleRecord(item, prefix, command);
    requireNonEmptyString(payoff, "foreshadowId", command);
    const baseVersion = requireSafeInteger(payoff, "baseVersion", command);
    if (baseVersion < 0) {
      throw new Error(
        `invalid args \`${prefix}.baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
  });
  return { setups, payoffs, baseVersions };
}

function requireNonEmptyString(
  args: CommandArgs,
  key: string,
  command: string,
): string {
  const value = requireString(args, key, command);
  if (value.length === 0) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a non-empty string`,
    );
  }
  return value;
}

function requireSafeInteger(
  args: CommandArgs,
  key: string,
  command: string,
): number {
  const value = requireNumber(args, key, command);
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a safe integer`,
    );
  }
  return value;
}

/**
 * 契約の空白の符号位置（src/features/narrative-semantic-core/contracts/
 * contractString.ts と grimodex-core の contract_string と同じ 26 個）。
 * electron/shared は src を実行時に import しないので写しを置き、試験で突き合わせる。
 */
const CONTRACT_WHITESPACE_CODE_POINTS: ReadonlySet<number> = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008,
  0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
]);

/**
 * 履歴の id の規則（grimodex-core の `valid_state_id` と同じ）。空でなく、両端に
 * 契約の空白が無く、UTF-8 で 256 バイト以下で、Cc の制御文字と lone surrogate
 * （Rust の文字列にできない）を含まない。
 */
function isValidStateId(value: string): boolean {
  const characters = Array.from(value);
  const isWhitespace = (character: string) =>
    CONTRACT_WHITESPACE_CODE_POINTS.has(character.codePointAt(0) ?? -1);
  return (
    characters.some((character) => !isWhitespace(character)) &&
    !isWhitespace(characters[0]) &&
    !isWhitespace(characters[characters.length - 1]) &&
    new TextEncoder().encode(value).length <= 256 &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}

function requireStateId(args: CommandArgs, key: string, cmd: string): string {
  const value = requireString(args, key, cmd);
  if (!isValidStateId(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a valid state id`,
    );
  }
  return value;
}

/** 範囲内の安全な整数だけを受け、丸めない（0・範囲外・小数・文字列は拒否）。 */
function requireIntegerInRange(
  args: CommandArgs,
  key: string,
  min: number,
  max: number,
  cmd: string,
): number {
  const value = args[key];
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected an integer from ${min} to ${max}`,
    );
  }
  return value;
}

/** null、または UTF-8 で maxBytes 以下の文字列。キーの欠落は拒否する。 */
function requireNullableUtf8String(
  args: CommandArgs,
  key: string,
  maxBytes: number,
  cmd: string,
): string | null {
  const value = requirePresent(args, key, cmd);
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    new TextEncoder().encode(value).length > maxBytes
  ) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected null or a string of at most ${maxBytes} UTF-8 bytes`,
    );
  }
  return value;
}

function requireTimelapseGenesisBaselinesAppendArgs(args: CommandArgs): {
  expectedWorkspacePath: string;
  projectId: string;
  kind: "scene" | "codex" | "snippet";
  entityIds: string[];
  anchorTimestamp: number;
} {
  const command = "timelapse_genesis_baselines_append";
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "kind",
    "entityIds",
    "anchorTimestamp",
  ]);
  if (
    Object.keys(args).length !== allowedKeys.size ||
    Object.keys(args).some((key) => !allowedKeys.has(key))
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: expected exactly expectedWorkspacePath, projectId, kind, entityIds, anchorTimestamp`,
    );
  }

  const exactBoundedString = (key: string, maxLength: number): string => {
    const value = requireNonEmptyString(args, key, command);
    if (value !== value.trim() || value.length > maxLength) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact non-empty string of at most ${maxLength} characters`,
      );
    }
    return value;
  };
  const expectedWorkspacePath = exactBoundedString(
    "expectedWorkspacePath",
    16_384,
  );
  const projectId = exactBoundedString("projectId", 512);
  const kindValue = requireString(args, "kind", command);
  if (
    kindValue !== "scene" &&
    kindValue !== "codex" &&
    kindValue !== "snippet"
  ) {
    throw new Error(
      `invalid args \`kind\` for command \`${command}\`: expected scene, codex, or snippet`,
    );
  }
  const rawEntityIds = requireArray(args, "entityIds", command);
  if (rawEntityIds.length < 1 || rawEntityIds.length > 64) {
    throw new Error(
      `invalid args \`entityIds\` for command \`${command}\`: expected 1..64 items`,
    );
  }
  const entityIds = rawEntityIds.map((value, index) => {
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      value !== value.trim() ||
      value.length > 512
    ) {
      throw new Error(
        `invalid args \`entityIds[${index}]\` for command \`${command}\`: expected an exact non-empty string of at most 512 characters`,
      );
    }
    return value;
  });
  if (new Set(entityIds).size !== entityIds.length) {
    throw new Error(
      `invalid args \`entityIds\` for command \`${command}\`: duplicate ids are not allowed`,
    );
  }
  const anchorTimestamp = requireSafeInteger(args, "anchorTimestamp", command);
  if (anchorTimestamp < 0) {
    throw new Error(
      `invalid args \`anchorTimestamp\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  return {
    expectedWorkspacePath,
    projectId,
    kind: kindValue,
    entityIds,
    anchorTimestamp,
  };
}

function requireTimelapseBodyBaselinesAppendArgs(args: CommandArgs): {
  expectedWorkspacePath: string;
  projectId: string;
  targets: Array<{ kind: "scene" | "codex" | "snippet"; id: string }>;
  expectedAnchorSequence: number | null;
} {
  const command = "timelapse_body_baselines_append";
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "targets",
    "expectedAnchorSequence",
  ]);
  if (
    Object.keys(args).length !== allowedKeys.size ||
    Object.keys(args).some((key) => !allowedKeys.has(key))
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: expected exactly expectedWorkspacePath, projectId, targets, expectedAnchorSequence`,
    );
  }
  const exactBoundedString = (key: string, maxLength: number): string => {
    const value = requireNonEmptyString(args, key, command);
    if (value !== value.trim() || value.length > maxLength) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact non-empty string of at most ${maxLength} characters`,
      );
    }
    return value;
  };
  const expectedWorkspacePath = exactBoundedString(
    "expectedWorkspacePath",
    16_384,
  );
  const projectId = exactBoundedString("projectId", 512);
  const rawTargets = requireArray(args, "targets", command);
  if (rawTargets.length < 1 || rawTargets.length > 64) {
    throw new Error(
      `invalid args \`targets\` for command \`${command}\`: expected 1..64 items`,
    );
  }
  const seen = new Set<string>();
  const targets = rawTargets.map((value, index) => {
    const key = `targets[${index}]`;
    const target = requireRecord({ value }, "value", command);
    const targetKeys = Object.keys(target);
    if (
      targetKeys.length !== 2 ||
      !Object.hasOwn(target, "kind") ||
      !Object.hasOwn(target, "id")
    ) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected exactly kind and id`,
      );
    }
    const kind = requireString(target, "kind", command);
    if (kind !== "scene" && kind !== "codex" && kind !== "snippet") {
      throw new Error(
        `invalid args \`${key}.kind\` for command \`${command}\`: expected scene, codex, or snippet`,
      );
    }
    const id = requireNonEmptyString(target, "id", command);
    if (id !== id.trim() || id.length > 512) {
      throw new Error(
        `invalid args \`${key}.id\` for command \`${command}\`: expected an exact non-empty string of at most 512 characters`,
      );
    }
    const identity = `${kind}\u0000${id}`;
    if (seen.has(identity)) {
      throw new Error(
        `invalid args \`targets\` for command \`${command}\`: duplicate identities are not allowed`,
      );
    }
    seen.add(identity);
    return {
      kind: kind as "scene" | "codex" | "snippet",
      id,
    };
  });
  const rawAnchor = requirePresent(args, "expectedAnchorSequence", command);
  if (
    rawAnchor !== null &&
    (typeof rawAnchor !== "number" ||
      !Number.isSafeInteger(rawAnchor) ||
      rawAnchor < 0)
  ) {
    throw new Error(
      `invalid args \`expectedAnchorSequence\` for command \`${command}\`: expected a non-negative safe integer or null`,
    );
  }
  return {
    expectedWorkspacePath,
    projectId,
    targets,
    expectedAnchorSequence: rawAnchor as number | null,
  };
}

function requireTimelapseHistoryPurgeArgs(args: CommandArgs): {
  expectedWorkspacePath: string;
  projectId: string;
} {
  const command = "timelapse_history_purge";
  const allowedKeys = new Set(["expectedWorkspacePath", "projectId"]);
  if (
    Object.keys(args).length !== allowedKeys.size ||
    Object.keys(args).some((key) => !allowedKeys.has(key))
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: expected exactly expectedWorkspacePath, projectId`,
    );
  }
  const expectedWorkspacePath = requireNonEmptyString(
    args,
    "expectedWorkspacePath",
    command,
  );
  const projectId = requireNonEmptyString(args, "projectId", command);
  if (
    expectedWorkspacePath.trim() !== expectedWorkspacePath ||
    expectedWorkspacePath.length > 16_384 ||
    projectId.trim() !== projectId ||
    projectId.length > 512
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: workspacePath and projectId must be exact bounded strings`,
    );
  }
  return { expectedWorkspacePath, projectId };
}

function authorMemoryScope(
  args: CommandArgs,
  command: string,
  extra?: string,
): [string, string] {
  const keys = extra
    ? ["expectedWorkspacePath", "projectId", extra]
    : ["expectedWorkspacePath", "projectId"];
  if (
    Object.keys(args).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(args, key))
  ) {
    throw new Error(`invalid args for command \`${command}\``);
  }
  return [
    requireNonEmptyString(args, "expectedWorkspacePath", command),
    requireNonEmptyString(args, "projectId", command),
  ];
}

function requireTimelapseEnabledSetArgs(args: CommandArgs): {
  expectedWorkspacePath: string;
  projectId: string;
  enabled: boolean;
} {
  const command = "timelapse_enabled_set";
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "enabled",
  ]);
  if (
    Object.keys(args).length !== allowedKeys.size ||
    Object.keys(args).some((key) => !allowedKeys.has(key))
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: expected exactly expectedWorkspacePath, projectId, enabled`,
    );
  }
  const expectedWorkspacePath = requireNonEmptyString(
    args,
    "expectedWorkspacePath",
    command,
  );
  const projectId = requireNonEmptyString(args, "projectId", command);
  if (
    expectedWorkspacePath.trim() !== expectedWorkspacePath ||
    expectedWorkspacePath.length > 16_384 ||
    projectId.trim() !== projectId ||
    projectId.length > 512
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: workspacePath and projectId must be exact bounded strings`,
    );
  }
  return {
    expectedWorkspacePath,
    projectId,
    enabled: requireBoolean(args, "enabled", command),
  };
}

function requireTimelapseLayoutSnapshotRecordArgs(args: CommandArgs): {
  expectedWorkspacePath: string;
  projectId: string;
  payload: CommandArgs;
  expectedAnchorSequence: number | null;
} {
  const command = "timelapse_layout_snapshot_record";
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "payload",
    "expectedAnchorSequence",
  ]);
  if (
    Object.keys(args).length !== allowedKeys.size ||
    Object.keys(args).some((key) => !allowedKeys.has(key))
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: expected exactly expectedWorkspacePath, projectId, payload, expectedAnchorSequence`,
    );
  }
  const expectedWorkspacePath = requireNonEmptyString(
    args,
    "expectedWorkspacePath",
    command,
  );
  const projectId = requireNonEmptyString(args, "projectId", command);
  if (
    expectedWorkspacePath.trim() !== expectedWorkspacePath ||
    expectedWorkspacePath.length > 16_384 ||
    projectId.trim() !== projectId ||
    projectId.length > 512
  ) {
    throw new Error(
      `invalid args for command \`${command}\`: workspacePath and projectId must be exact bounded strings`,
    );
  }
  const payload = requireRecord(args, "payload", command);
  const payloadKeys = new Set([
    "layout",
    "activePresetId",
    "hiddenStripePanels",
  ]);
  if (
    !Object.hasOwn(payload, "layout") ||
    Object.keys(payload).some((key) => !payloadKeys.has(key))
  ) {
    throw new Error(
      `invalid args \`payload\` for command \`${command}\`: expected layout plus optional activePresetId/hiddenStripePanels`,
    );
  }
  requireRecord(payload, "layout", command);
  if (Object.hasOwn(payload, "activePresetId")) {
    nullableString(payload, "activePresetId", command);
  }
  if (Object.hasOwn(payload, "hiddenStripePanels")) {
    const panels = requireArray(payload, "hiddenStripePanels", command);
    if (
      panels.length > 128 ||
      panels.some((panel) => typeof panel !== "string")
    ) {
      throw new Error(
        `invalid args \`payload.hiddenStripePanels\` for command \`${command}\`: expected at most 128 strings`,
      );
    }
  }
  const rawAnchor = requirePresent(args, "expectedAnchorSequence", command);
  if (
    rawAnchor !== null &&
    (typeof rawAnchor !== "number" ||
      !Number.isSafeInteger(rawAnchor) ||
      rawAnchor < 0)
  ) {
    throw new Error(
      `invalid args \`expectedAnchorSequence\` for command \`${command}\`: expected a non-negative safe integer or null`,
    );
  }
  return {
    expectedWorkspacePath,
    projectId,
    payload,
    expectedAnchorSequence: rawAnchor as number | null,
  };
}

/** OCC トークンや件数など「0 以上の整数」必須フィールド用。 */
function requireNonNegativeSafeInteger(
  args: CommandArgs,
  key: string,
  command: string,
): number {
  const value = requireNumber(args, key, command);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  return value;
}

export const AI_AUDIT_EVENT_TYPES = [
  "execution.started",
  "request.prepared",
  "request.dispatched",
  "request.input.injected",
  "transport.attempt.started",
  "transport.attempt.finished",
  "response.partial",
  "response.completed",
  "execution.succeeded",
  "execution.failed",
  "execution.cancelled",
  "execution.skipped",
  "execution.cache_hit",
  "execution.retrying",
  "execution.fallback",
] as const;

const AI_AUDIT_EVENT_TYPE_SET = new Set<string>(AI_AUDIT_EVENT_TYPES);
const AI_AUDIT_CAPTURE_STATES = new Set([
  "complete",
  "partial",
  "redacted",
  "truncated",
  "legacy_missing",
  "unobservable_provider",
]);

function normalizedAuditPayloadKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

function segmentedAuditPayloadKey(key: string): string {
  return key
    .trim()
    .replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replace(/[^A-Za-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .toLowerCase();
}

const AI_AUDIT_STRONG_CREDENTIAL_KEY_MARKERS = [
  "authorization",
  "authentication",
  "headers",
  "cookie",
  "environment",
  "apikey",
  "accesstoken",
  "bearer",
  "accesskeyid",
  "secretaccesskey",
  "privatekey",
  "password",
  "passwd",
] as const;

function hasAuditCredentialMarkerAtKeyBoundary(
  normalized: string,
  marker: string,
): boolean {
  return (
    normalized === marker ||
    normalized.startsWith(marker) ||
    normalized.endsWith(marker)
  );
}

function isForbiddenAuditPayloadKey(key: string): boolean {
  const normalized = normalizedAuditPayloadKey(key);
  const segmented = segmentedAuditPayloadKey(key);
  const segments = segmented ? segmented.split("_") : [];
  if (
    normalized === "auth" ||
    normalized.endsWith("auth") ||
    segments.includes("auth")
  ) {
    return true;
  }
  if (
    AI_AUDIT_STRONG_CREDENTIAL_KEY_MARKERS.some((marker) =>
      hasAuditCredentialMarkerAtKeyBoundary(normalized, marker),
    )
  ) {
    return true;
  }
  if (
    normalized === "env" ||
    normalized.startsWith("environment") ||
    normalized.startsWith("processenv") ||
    normalized.endsWith("env")
  ) {
    return true;
  }
  if (
    normalized === "secret" ||
    normalized.startsWith("secret") ||
    normalized.endsWith("secret")
  ) {
    return true;
  }
  return (
    normalized === "token" ||
    normalized.endsWith("token") ||
    (normalized.startsWith("token") &&
      !/^(?:tokens|(?:token|tokens)(?:usage|count|counts|budget|limit|limits|estimate|estimated|total|totals|used|remaining|input|output|cached|reasoning|billable))$/u.test(
        normalized,
      ))
  );
}

type AiAuditJsonPathSegment = string | number;

function isAiVisibleAuditPath(
  eventType: string,
  path: readonly AiAuditJsonPathSegment[],
): boolean {
  if (
    eventType === "request.prepared" &&
    path.length === 1 &&
    path[0] === "input"
  ) {
    return true;
  }
  if (eventType === "request.prepared" && path[0] === "request") {
    if (
      path.length === 2 &&
      ["body", "input", "tools", "modelVisibleContext"].includes(
        String(path[1]),
      )
    ) {
      return true;
    }
    return (
      path.length === 3 && path[1] === "messages" && typeof path[2] === "number"
    );
  }
  return (
    path.length === 1 &&
    path[0] === "response" &&
    (eventType === "response.partial" ||
      eventType === "response.completed" ||
      eventType === "execution.cache_hit")
  );
}

function isAiAuditVisibilityResetPath(
  eventType: string,
  path: readonly AiAuditJsonPathSegment[],
): boolean {
  return (
    eventType === "response.partial" &&
    path.length === 2 &&
    path[0] === "response" &&
    path[1] === "runtimeDiagnostic"
  );
}

function validateAuditJsonValue(
  value: unknown,
  command: string,
  path: string,
  eventType: string,
  jsonPath: readonly AiAuditJsonPathSegment[] = [],
  seen = new WeakSet<object>(),
  aiVisibleContent = false,
): void {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) return;
    throw new Error(
      `invalid args \`${path}\` for command \`${command}\`: expected finite JSON number`,
    );
  }
  if (typeof value !== "object") {
    throw new Error(
      `invalid args \`${path}\` for command \`${command}\`: expected JSON-compatible value`,
    );
  }
  if (seen.has(value)) {
    throw new Error(
      `invalid args \`${path}\` for command \`${command}\`: cyclic JSON value`,
    );
  }
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const childPath = [...jsonPath, index];
      validateAuditJsonValue(
        item,
        command,
        `${path}[${index}]`,
        eventType,
        childPath,
        seen,
        aiVisibleContent || isAiVisibleAuditPath(eventType, childPath),
      );
    });
  } else {
    for (const [key, item] of Object.entries(value)) {
      if (!aiVisibleContent && isForbiddenAuditPayloadKey(key)) {
        throw new Error(
          `invalid args \`${path}.${key}\` for command \`${command}\`: credential and transport-header keys are excluded from AI audit payloads`,
        );
      }
      const childPath = [...jsonPath, key];
      const childAiVisible = isAiAuditVisibilityResetPath(eventType, childPath)
        ? false
        : aiVisibleContent || isAiVisibleAuditPath(eventType, childPath);
      validateAuditJsonValue(
        item,
        command,
        `${path}.${key}`,
        eventType,
        childPath,
        seen,
        childAiVisible,
      );
    }
  }
  seen.delete(value);
}

function optionalNonNegativeSafeInteger(
  args: CommandArgs,
  key: string,
  command: string,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a non-negative safe integer or null`,
    );
  }
  return value as number;
}

function requireAiAuditProjectId(
  args: CommandArgs,
  command: string,
): string | null {
  const projectId = requirePresent(args, "projectId", command);
  if (projectId === null) return null;
  if (typeof projectId !== "string" || projectId.trim().length === 0) {
    throw new Error(
      `invalid args \`projectId\` for command \`${command}\`: expected a non-empty string or null`,
    );
  }
  if (projectId !== projectId.trim()) {
    throw new Error(
      `invalid args \`projectId\` for command \`${command}\`: surrounding whitespace is not allowed`,
    );
  }
  return projectId;
}

function optionalAiAuditPageLimit(
  args: CommandArgs,
  command: string,
): number | undefined {
  const limit = optionalNonNegativeSafeInteger(args, "limit", command);
  if (limit !== undefined && (limit < 1 || limit > 1_000)) {
    throw new Error(
      `invalid args \`limit\` for command \`${command}\`: expected 1..1000`,
    );
  }
  return limit;
}

function validateAiAuditRedactions(
  payload: CommandArgs,
  command: string,
  eventIndex: number,
): void {
  if (payload.redactions === undefined) return;
  if (!Array.isArray(payload.redactions)) {
    throw new Error(
      `invalid args \`events[${eventIndex}].payload.redactions\` for command \`${command}\`: expected an array`,
    );
  }
  const allowedKeys = new Set([
    "path",
    "category",
    "ruleId",
    "originalSha256",
    "originalByteLength",
    "placeholder",
    "reversible",
  ]);
  payload.redactions.forEach((candidate, redactionIndex) => {
    const path = `events[${eventIndex}].payload.redactions[${redactionIndex}]`;
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error(
        `invalid args \`${path}\` for command \`${command}\`: expected an object`,
      );
    }
    const record = candidate as CommandArgs;
    if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
      throw new Error(
        `invalid args \`${path}\` for command \`${command}\`: unexpected redaction key`,
      );
    }
    const redactionPath = requireNonEmptyString(record, "path", command);
    const ruleId = requireNonEmptyString(record, "ruleId", command);
    const sha256 = requireNonEmptyString(record, "originalSha256", command);
    const originalByteLength = requireSafeInteger(
      record,
      "originalByteLength",
      command,
    );
    if (
      redactionPath.length === 0 ||
      ruleId.length === 0 ||
      !/^[0-9a-f]{64}$/u.test(sha256) ||
      originalByteLength < 0 ||
      record.category !== "credential" ||
      record.placeholder !== "[REDACTED:credential]" ||
      record.reversible !== false
    ) {
      throw new Error(
        `invalid args \`${path}\` for command \`${command}\`: invalid irreversible credential redaction record`,
      );
    }
  });
}

/**
 * `ai_audit_append_batch` of the NAPI table, as a function: the checks of the
 * arguments (the workspace path, the project, 1..256 events of the exact keys,
 * the NIR-1 local namespace reservation) and the call into Native.
 *
 * Electron main's agent audit sink (MP-3b, DR-MP3-23) appends through this too,
 * so a batch Main writes passes the same checks as one the renderer sends and
 * the two cannot drift. It adds no command: the sink calls it with the backend
 * Main holds, and no renderer reaches it except through the NAPI entry above.
 */
export async function runAiAuditAppendBatch(
  backend: Pick<NapiBackendLike, "aiAuditAppendBatch">,
  args: CommandArgs,
): Promise<unknown> {
  return parseWire(
    await backend.aiAuditAppendBatch(
      requireNonEmptyString(
        args,
        "expectedWorkspacePath",
        "ai_audit_append_batch",
      ),
      requireAiAuditProjectId(args, "ai_audit_append_batch"),
      requireAiAuditEvents(args),
    ),
  );
}

function requireAiAuditEvents(args: CommandArgs): CommandArgs[] {
  const command = "ai_audit_append_batch";
  const value = requirePresent(args, "events", command);
  if (!Array.isArray(value) || value.length === 0 || value.length > 256) {
    throw new Error(
      `invalid args \`events\` for command \`${command}\`: expected 1..256 events`,
    );
  }
  const allowedKeys = new Set([
    "eventId",
    "executionId",
    "operationId",
    "parentExecutionId",
    "pathId",
    "eventType",
    "timestamp",
    "payload",
  ]);
  return value.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw new Error(
        `invalid args \`events[${index}]\` for command \`${command}\`: expected an object`,
      );
    }
    const event = candidate as CommandArgs;
    if (Object.keys(event).some((key) => !allowedKeys.has(key))) {
      throw new Error(
        `invalid args \`events[${index}]\` for command \`${command}\`: unexpected key`,
      );
    }
    for (const key of [
      "eventId",
      "executionId",
      "operationId",
      "pathId",
      "eventType",
    ]) {
      requireNonEmptyString(event, key, command);
    }
    const parentExecutionId = event.parentExecutionId;
    if (
      parentExecutionId !== undefined &&
      parentExecutionId !== null &&
      (typeof parentExecutionId !== "string" || parentExecutionId.length === 0)
    ) {
      throw new Error(
        `invalid args \`parentExecutionId\` for command \`${command}\`: expected a non-empty string or null`,
      );
    }
    // S17: the NIR-1 local generation namespace is written only by the Native
    // audit owner. One reserved event rejects the whole batch (db rejects too).
    const reservedField = nir1LocalAuditReservedField(event);
    if (reservedField !== null) {
      throw new Error(
        `invalid args \`events[${index}].${reservedField}\` for command \`${command}\`: reserved for the NIR-1 local generation audit owner`,
      );
    }
    const eventType = event.eventType as string;
    if (!AI_AUDIT_EVENT_TYPE_SET.has(eventType)) {
      throw new Error(
        `invalid args \`eventType\` for command \`${command}\`: unsupported AI audit event type`,
      );
    }
    const timestamp = requireSafeInteger(event, "timestamp", command);
    if (timestamp < 0) {
      throw new Error(
        `invalid args \`timestamp\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
    const payload = requireRecord(event, "payload", command);
    const captureState = requireNonEmptyString(
      payload,
      "captureState",
      command,
    );
    if (!AI_AUDIT_CAPTURE_STATES.has(captureState)) {
      throw new Error(
        `invalid args \`captureState\` for command \`${command}\`: unsupported capture state`,
      );
    }
    if (
      eventType === "request.prepared" &&
      payload.credentialsExcluded !== true
    ) {
      throw new Error(
        `invalid args \`credentialsExcluded\` for command \`${command}\`: request.prepared requires true`,
      );
    }
    if (eventType === "request.input.injected") {
      validateAiAuditInjectedInput(payload);
    }
    validateAiAuditRedactions(payload, command, index);
    validateAuditJsonValue(
      payload,
      command,
      `events[${index}].payload`,
      eventType,
    );
    return event;
  });
}

function requireLintIgnoreCreatePayload(args: CommandArgs): CommandArgs {
  const command = "lint_ignore_create";
  const payload = requireRecord(args, "payload", command);
  for (const key of ["id", "projectId", "sceneId", "ruleId"]) {
    requireNonEmptyString(payload, key, command);
  }
  for (const key of ["textSnippet", "contextBefore", "contextAfter"]) {
    requireString(payload, key, command);
  }
  const note = requirePresent(payload, "note", command);
  if (note !== null && typeof note !== "string") {
    throw new Error(
      `invalid args \`note\` for command \`${command}\`: expected a string or null`,
    );
  }
  const createdAt = requireNumber(payload, "createdAt", command);
  if (!Number.isSafeInteger(createdAt)) {
    throw new Error(
      `invalid args \`createdAt\` for command \`${command}\`: expected a safe integer`,
    );
  }
  return payload;
}

function requireEditorStickyCreatePayload(args: CommandArgs): CommandArgs {
  const command = "editor_sticky_create";
  const payload = requireRecord(args, "payload", command);
  if (Object.hasOwn(payload, "id")) {
    requireNonEmptyString(payload, "id", command);
  }
  if (Object.hasOwn(payload, "previousVersion")) {
    requireIntegerInRange(
      payload,
      "previousVersion",
      0,
      Number.MAX_SAFE_INTEGER - 1,
      command,
    );
  }
  for (const key of ["projectId", "documentKey", "body", "paletteId"]) {
    requireNonEmptyString(payload, key, command);
  }
  for (const key of ["inlineOffset", "blockOffset"]) {
    requireNumber(payload, key, command);
  }
  for (const key of ["colorSlot", "zIndex"]) {
    requireSafeInteger(payload, key, command);
  }
  return payload;
}

function requireEditorStickyUpdatePayload(args: CommandArgs): CommandArgs {
  const command = "editor_sticky_update";
  const payload = requireRecord(args, "payload", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "stickyId", command);
  requireSafeInteger(payload, "baseVersion", command);
  const patch = requireRecord(payload, "patch", command);
  if (Object.hasOwn(patch, "body")) {
    requireNonEmptyString(patch, "body", command);
  }
  if (Object.hasOwn(patch, "paletteId")) {
    requireNonEmptyString(patch, "paletteId", command);
  }
  for (const key of ["inlineOffset", "blockOffset"]) {
    if (Object.hasOwn(patch, key)) requireNumber(patch, key, command);
  }
  for (const key of ["colorSlot", "zIndex"]) {
    if (Object.hasOwn(patch, key)) requireSafeInteger(patch, key, command);
  }
  return payload;
}

function requireEditorStickyDeletePayload(args: CommandArgs): CommandArgs {
  const command = "editor_sticky_delete";
  const payload = requireRecord(args, "payload", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "stickyId", command);
  requireSafeInteger(payload, "baseVersion", command);
  return payload;
}

function requireLintIgnoreCopyPayload(args: CommandArgs): CommandArgs {
  const command = "lint_ignore_copy";
  const payload = requireRecord(args, "payload", command);
  for (const key of ["projectId", "fromSceneId", "toSceneId"]) {
    requireNonEmptyString(payload, key, command);
  }
  return payload;
}

function requireLintIgnoreMovePayload(args: CommandArgs): CommandArgs {
  const command = "lint_ignore_move";
  const payload = requireRecord(args, "payload", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "toSceneId", command);
  const fromSceneIds = requireArray(payload, "fromSceneIds", command);
  fromSceneIds.forEach((value, index) => {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(
        `invalid args \`fromSceneIds[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  return payload;
}

function requireLintTermDictionaryPayload(
  args: CommandArgs,
  command: "lint_term_dictionary_insert" | "lint_term_dictionary_update",
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  for (const key of ["id", "projectId", "preferred"]) {
    requireNonEmptyString(payload, key, command);
  }
  const variants = requireArray(payload, "variants", command);
  if (variants.length === 0) {
    throw new Error(
      `invalid args \`variants\` for command \`${command}\`: expected at least one string`,
    );
  }
  variants.forEach((value, index) => {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(
        `invalid args \`variants[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  const severity = requireString(payload, "severity", command);
  if (severity !== "warning" && severity !== "info") {
    throw new Error(
      `invalid args \`severity\` for command \`${command}\`: expected warning or info`,
    );
  }
  const note = requirePresent(payload, "note", command);
  if (note !== null && typeof note !== "string") {
    throw new Error(
      `invalid args \`note\` for command \`${command}\`: expected a string or null`,
    );
  }
  requireBoolean(payload, "enabled", command);
  const integerKeys =
    command === "lint_term_dictionary_insert"
      ? (["sortOrder", "createdAt", "updatedAt"] as const)
      : (["updatedAt"] as const);
  for (const key of integerKeys) {
    requireSafeInteger(payload, key, command);
  }
  return payload;
}

function requireEventSetParticipantsPayload(args: CommandArgs): CommandArgs {
  const command = "event_set_participants";
  const payload = requireRecord(args, "payload", command);
  for (const key of ["requestId", "sessionId", "eventUid"] as const) {
    requireNonEmptyString(payload, key, command);
  }
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "eventId", command);
  requireNonEmptyString(payload, "updatedAt", command);
  const baseVersion = requireSafeInteger(payload, "baseVersion", command);
  if (baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  requireArray(payload, "codexEntryIds", command).forEach((value, index) => {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(
        `invalid args \`codexEntryIds[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  return payload;
}

function requireProjectCalendarUpsertPayload(args: CommandArgs): CommandArgs {
  const command = "project_calendar_upsert";
  const payload = requireRecord(args, "payload", command);
  for (const key of ["requestId", "sessionId", "eventUid"] as const) {
    requireNonEmptyString(payload, key, command);
  }
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "updatedAt", command);
  for (const key of [
    "seasonBoundaries",
    "months",
    "weekdayNames",
    "leapRule",
    "ageReckoning",
    "eras",
    "reform",
    "timezone",
  ] as const) {
    requireString(payload, key, command);
  }
  for (const key of [
    "daysPerYear",
    "startYear",
    "weekdayStartIndex",
    "lunarTzMinutes",
  ] as const) {
    requireSafeInteger(payload, key, command);
  }
  if (payload.baseVersion !== undefined && payload.baseVersion !== null) {
    const baseVersion = requireSafeInteger(payload, "baseVersion", command);
    if (baseVersion < 0) {
      throw new Error(
        `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer when present`,
      );
    }
  } else if (payload.baseVersion === undefined) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: missing required key baseVersion`,
    );
  }
  return payload;
}

function requireNullableStringField(
  args: CommandArgs,
  key: string,
  command: string,
): string | null {
  const value = requirePresent(args, key, command);
  if (value !== null && typeof value !== "string") {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a string or null`,
    );
  }
  return value;
}

/** A scan import's write into its own unpublished project; Native verifies it. */
function requireScanStagingFlag(
  payload: CommandArgs,
  command: string,
): CommandArgs {
  if (
    Object.hasOwn(payload, "requireScanStaging") &&
    typeof payload.requireScanStaging !== "boolean"
  ) {
    throw new Error(
      `invalid args \`requireScanStaging\` for command \`${command}\`: expected a boolean`,
    );
  }
  return payload;
}

function requireCodexEntryWrite(
  args: CommandArgs,
  command: "codex_create" | "codex_update",
): CommandArgs {
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
    "import-apply",
    "history-replay",
    "restore-or-migration",
  ]);
  return requireCodexEntryFlags(payload, command);
}

function requireCodexEntryFlags(
  payload: CommandArgs,
  command: string,
): CommandArgs {
  if (
    Object.hasOwn(payload, "summaryForm") &&
    (payload.summaryForm !== "stored" ||
      typeof payload.summary !== "string" ||
      payload.authorityRoute === "history-replay")
  ) {
    throw new Error(
      `invalid args \`summaryForm\` for command \`${command}\`: expected stored with a string summary outside history replay`,
    );
  }
  return requireScanStagingFlag(payload, command);
}

/** Agent commands take no renderer-only flags, at any depth. */
function refuseRendererCodexFlags(
  payload: CommandArgs,
  command: string,
): CommandArgs {
  function check(value: unknown): void {
    if (typeof value !== "object" || value === null) return;
    for (const [key, item] of Object.entries(value)) {
      if (key === "requireScanStaging" || key === "summaryForm") {
        throw new Error(
          `invalid args \`${key}\` for command \`${command}\`: not accepted`,
        );
      }
      check(item);
    }
  }
  check(payload);
  return payload;
}

function requireCanonicalWriterIdentity(
  args: CommandArgs,
  command: string,
  allowedRoutes?: readonly string[],
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  for (const key of ["projectId", "requestId", "sessionId", "eventUid"]) {
    requireNonEmptyString(payload, key, command);
  }
  const origin = requireString(payload, "origin", command);
  if (
    ![
      "human",
      "ai-apply",
      "import",
      "undo",
      "redo",
      "restore",
      "migration",
    ].includes(origin)
  ) {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: expected a supported Change Feed origin`,
    );
  }
  const originalTransactionId = requireNullableStringField(
    payload,
    "originalTransactionId",
    command,
  );
  const undoJournalId = requireNullableStringField(
    payload,
    "undoJournalId",
    command,
  );
  const replay = origin === "undo" || origin === "redo";
  if (
    replay !==
      (Boolean(originalTransactionId?.length) &&
        Boolean(undoJournalId?.length)) ||
    (!replay && (originalTransactionId !== null || undoJournalId !== null))
  ) {
    throw new Error(
      `invalid canonical lineage for command \`${command}\`: undo/redo requires originalTransactionId and undoJournalId`,
    );
  }
  requireCanonicalAuthorityContext(payload, command);
  if (
    allowedRoutes &&
    !allowedRoutes.includes(String(payload.authorityRoute))
  ) {
    throw new Error(
      `invalid authority route for command \`${command}\`: ${String(payload.authorityRoute)} is not allowed`,
    );
  }
  return checkedLinkRequest(payload, command);
}

function checkedLinkRequest(
  payload: CommandArgs,
  command: string,
): CommandArgs {
  if (!("collectLinks" in payload || "linkReceiptId" in payload))
    return payload;
  const { collectLinks, linkReceiptId, ...checked } = payload;
  const replay = payload.authorityRoute === "history-replay";
  const journal = command === "agent_apply_undo_journal";
  if (
    typeof collectLinks === "boolean" &&
    (journal ||
      ["snippet_delete", "codex_delete", "tree_node_delete"].includes(
        command,
      )) &&
    (payload.authorityRoute === "human-direct" ||
      (replay && payload.origin === "redo"))
  )
    checked.collectLinks = collectLinks;
  if (
    typeof linkReceiptId === "string" &&
    linkReceiptId.trim() &&
    (command === "trash_bin_create" ||
      (replay &&
        payload.origin === "undo" &&
        (journal ||
          command === "codex_create" ||
          command === "tree_node_create")))
  )
    checked.linkReceiptId = linkReceiptId;
  return checked;
}

const CANONICAL_AUTHORITY_POLICIES = {
  "human-direct": {
    allowedOrigins: ["human"],
    allowedCallers: ["human-ui", "manual-wrapper", "typed-domain-api"],
    requiredControls: [
      "runtime-policy",
      "actor-context",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
  },
  "interactive-agent-command": {
    allowedOrigins: ["ai-apply"],
    allowedCallers: [
      "chat-tool-executor",
      "manual-wrapper",
      "registered-agent-surface",
    ],
    requiredControls: [
      "knowledge-write-policy",
      "stable-request-id",
      "agent-provenance",
      "field-authority",
      "typed-writer",
      "occ",
      "undo-journal",
      "change-event",
      "change-feed",
    ],
  },
  "interpreter-projection": {
    allowedOrigins: ["ai-apply"],
    allowedCallers: [
      "interpreter",
      "reconciler",
      "proposal-review",
      "prepared-commit-runner",
    ],
    requiredControls: [
      "proposal-revision",
      "decision",
      "prepared-commit",
      "application-id",
      "source-basis-occ",
      "field-authority",
      "typed-writer",
    ],
  },
  "import-apply": {
    allowedOrigins: ["import"],
    allowedCallers: ["import-session", "import-review"],
    requiredControls: [
      "import-policy",
      "source-package-evidence",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
  },
  "history-replay": {
    allowedOrigins: ["undo", "redo"],
    allowedCallers: ["history-controller", "undo-redo-command"],
    requiredControls: [
      "original-transaction",
      "journal-lineage",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
  },
  "restore-or-migration": {
    allowedOrigins: ["restore", "migration"],
    allowedCallers: [
      "restore-controller",
      "migration-runner",
      "integrity-repair",
    ],
    requiredControls: [
      "exclusive-system-operation",
      "semantic-epoch-event",
      "full-rebuild-marker",
    ],
  },
} as const;

export type CanonicalAuthorityRoute = keyof typeof CANONICAL_AUTHORITY_POLICIES;

const KNOWN_CANONICAL_AUTHORITY_CONTROLS = new Set([
  "runtime-policy",
  "actor-context",
  "knowledge-write-policy",
  "stable-request-id",
  "agent-provenance",
  "typed-writer",
  "occ",
  "source-basis-occ",
  "field-authority",
  "proposal-revision",
  "decision",
  "prepared-commit",
  "application-id",
  "undo-journal",
  "journal-lineage",
  "original-transaction",
  "change-event",
  "change-feed",
  "import-policy",
  "source-package-evidence",
  "exclusive-system-operation",
  "semantic-epoch-event",
  "full-rebuild-marker",
]);

function requireCanonicalAuthorityContext(
  payload: CommandArgs,
  command: string,
): void {
  const route = requireNonEmptyString(payload, "authorityRoute", command);
  const policy =
    CANONICAL_AUTHORITY_POLICIES[
      route as keyof typeof CANONICAL_AUTHORITY_POLICIES
    ];
  if (!policy) {
    throw new Error(
      `invalid args \`authorityRoute\` for command \`${command}\`: unknown mutation authority route`,
    );
  }
  const origin = requireString(payload, "origin", command);
  if (!policy.allowedOrigins.includes(origin as never)) {
    throw new Error(
      `invalid authority origin for command \`${command}\`: ${origin} is not valid for ${route}`,
    );
  }
  const caller = requireNonEmptyString(payload, "caller", command);
  if (!policy.allowedCallers.includes(caller as never)) {
    throw new Error(
      `invalid authority caller for command \`${command}\`: ${caller} is not allowed for ${route}`,
    );
  }
  const controls = requireArray(payload, "controls", command);
  controls.forEach((control, index) => {
    if (typeof control !== "string" || control.length === 0) {
      throw new Error(
        `invalid args \`controls[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
    if (!KNOWN_CANONICAL_AUTHORITY_CONTROLS.has(control)) {
      throw new Error(
        `invalid authority control for command \`${command}\`: unknown control ${control}`,
      );
    }
  });
  for (const control of policy.requiredControls) {
    if (!controls.includes(control)) {
      throw new Error(
        `invalid authority controls for command \`${command}\`: missing ${control}`,
      );
    }
  }
  if (Object.hasOwn(payload, "writesAuthorityProtectedField")) {
    const protectedField = requireBoolean(
      payload,
      "writesAuthorityProtectedField",
      command,
    );
    if (protectedField && !controls.includes("field-authority")) {
      throw new Error(
        `invalid authority controls for command \`${command}\`: protected-field writes require field-authority`,
      );
    }
  }
  if (route === "interactive-agent-command") {
    const provenance = requireRecord(payload, "provenance", command);
    requireNonEmptyString(provenance, "requestId", command);
    requireNonEmptyString(provenance, "traceId", command);
    if (Object.hasOwn(provenance, "executionId")) {
      requireNonEmptyString(provenance, "executionId", command);
    }
    if (Object.hasOwn(provenance, "mainOwnedProvenanceId")) {
      requireNonEmptyString(provenance, "mainOwnedProvenanceId", command);
      if (!Object.hasOwn(provenance, "executionId")) {
        throw new Error(
          `invalid authority provenance for command \`${command}\`: mainOwnedProvenanceId requires executionId`,
        );
      }
    }
    if (provenance.requestId !== payload.requestId) {
      throw new Error(
        `invalid authority provenance for command \`${command}\`: requestId must match canonical requestId`,
      );
    }
  }
}

/**
 * Bind the authority fields at the Electron main boundary. Renderer payloads
 * may carry request/session/event identity, but route, caller, controls, and
 * agent provenance are selected by the main-owned command policy rather than
 * copied from renderer metadata.
 */
export function bindCanonicalAuthorityContext(
  payload: CommandArgs,
  route: CanonicalAuthorityRoute,
): CommandArgs {
  const policy = CANONICAL_AUTHORITY_POLICIES[route];
  const requestedOrigin = payload.origin;
  const origin = policy.allowedOrigins.includes(requestedOrigin as never)
    ? requestedOrigin
    : policy.allowedOrigins[0];
  const requestId =
    typeof payload.requestId === "string" ? payload.requestId : "";
  const eventUid =
    typeof payload.eventUid === "string" && payload.eventUid.trim().length > 0
      ? payload.eventUid
      : requestId;
  const originalTransactionId =
    typeof payload.originalTransactionId === "string" &&
    payload.originalTransactionId.trim().length > 0
      ? payload.originalTransactionId
      : null;
  const undoJournalId =
    typeof payload.undoJournalId === "string" &&
    payload.undoJournalId.trim().length > 0
      ? payload.undoJournalId
      : null;
  const caller =
    route === "restore-or-migration" && origin === "migration"
      ? "migration-runner"
      : policy.allowedCallers[0];
  const traceId =
    typeof payload.traceId === "string" && payload.traceId.trim().length > 0
      ? payload.traceId
      : requestId;
  const chatMessageId =
    typeof payload.chatMessageId === "string" &&
    payload.chatMessageId.trim().length > 0
      ? payload.chatMessageId
      : undefined;
  const toolCallId =
    typeof payload.toolCallId === "string" &&
    payload.toolCallId.trim().length > 0
      ? payload.toolCallId
      : undefined;
  const executionId =
    typeof payload.executionId === "string" &&
    payload.executionId.trim().length > 0
      ? payload.executionId
      : undefined;
  const mainOwnedProvenanceId =
    typeof payload.mainOwnedProvenanceId === "string" &&
    payload.mainOwnedProvenanceId.trim().length > 0
      ? payload.mainOwnedProvenanceId
      : undefined;
  return {
    ...payload,
    eventUid,
    originalTransactionId,
    undoJournalId,
    origin,
    authorityRoute: route,
    caller,
    controls: [...policy.requiredControls],
    provenance:
      route === "interactive-agent-command"
        ? {
            requestId,
            traceId,
            ...(chatMessageId ? { chatMessageId } : {}),
            ...(toolCallId ? { toolCallId } : {}),
            ...(executionId ? { executionId } : {}),
            ...(mainOwnedProvenanceId ? { mainOwnedProvenanceId } : {}),
          }
        : null,
    writesAuthorityProtectedField: false,
  };
}

function requireSnippetWriterPayload(
  args: CommandArgs,
  command: "snippet_create" | "snippet_update" | "snippet_delete",
): CommandArgs {
  const rawPayload = requireRecord(args, "payload", command);
  if (rawPayload.origin === "undo" || rawPayload.origin === "redo") {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: Snippet history must replay its Native Undo Journal`,
    );
  }

  const payload = requireCanonicalWriterIdentity(
    args,
    command,
    command === "snippet_create"
      ? ["human-direct", "import-apply", "restore-or-migration"]
      : ["human-direct"],
  );
  requireNonEmptyString(payload, "snippetId", command);

  if (command === "snippet_create") {
    requireString(payload, "title", command);
    requireString(payload, "content", command);
    for (const key of [
      "tagsCache",
      "contentSource",
      "sceneId",
      "sourceChatMessageId",
    ] as const) {
      if (Object.hasOwn(payload, key)) {
        requireNullableStringField(payload, key, command);
      }
    }
    if (
      payload.contentSource !== undefined &&
      payload.contentSource !== null &&
      payload.contentSource !== "human" &&
      payload.contentSource !== "ai"
    ) {
      throw new Error(
        `invalid args \`contentSource\` for command \`${command}\`: expected human, ai, or null`,
      );
    }
    return requireScanStagingFlag(payload, command);
  }

  const baseVersion = requireSafeInteger(payload, "baseVersion", command);
  if (baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  if (command === "snippet_update") {
    const fields = ["title", "content", "tagsCache", "sceneId"] as const;
    if (!fields.some((key) => Object.hasOwn(payload, key))) {
      throw new Error(
        `invalid args for command \`${command}\`: expected at least one changed field`,
      );
    }
    for (const key of fields) {
      if (Object.hasOwn(payload, key)) requireString(payload, key, command);
    }
    requireTimelapseDocStepCoverage(payload, command);
  }
  return payload;
}

function requireTimelapseDocStepCoverage(
  payload: CommandArgs,
  command:
    | "codex_update"
    | "snippet_update"
    | "save_scene_body_bundle"
    | "agent_apply_prose_stage"
    | "agent_revert_prose_stage"
    | "tree_node_patch",
): void {
  if (!Object.hasOwn(payload, "timelapseDocStepCoverage")) return;
  const isSceneBodyBundle =
    command === "save_scene_body_bundle" ||
    command === "agent_apply_prose_stage" ||
    command === "agent_revert_prose_stage";
  const contentPayload =
    command === "tree_node_patch"
      ? requireRecord(payload, "patch", command)
      : payload;
  const contentKey = isSceneBodyBundle ? "contentJson" : "content";
  if (!Object.hasOwn(contentPayload, contentKey)) {
    throw new Error(
      `invalid args \`timelapseDocStepCoverage\` for command \`${command}\`: coverage requires content`,
    );
  }
  requireString(contentPayload, contentKey, command);
  if (isSceneBodyBundle && Object.hasOwn(payload, "timelapseSteps")) {
    throw new Error(
      `invalid args \`timelapseDocStepCoverage\` for command \`${command}\`: coverage cannot be combined with timelapseSteps`,
    );
  }
  const proof = requireRecord(payload, "timelapseDocStepCoverage", command);
  const expectedKeys = new Set(["eventUid", "sessionId", "contentDigest"]);
  const proofKeys = Object.keys(proof);
  if (
    proofKeys.length !== expectedKeys.size ||
    proofKeys.some((key) => !expectedKeys.has(key))
  ) {
    throw new Error(
      `invalid args \`timelapseDocStepCoverage\` for command \`${command}\`: expected exactly eventUid, sessionId, and contentDigest`,
    );
  }
  for (const key of ["eventUid", "sessionId"] as const) {
    if (requireNonEmptyString(proof, key, command).trim().length === 0) {
      throw new Error(
        `invalid args \`timelapseDocStepCoverage.${key}\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  }
  const contentDigest = requireString(proof, "contentDigest", command);
  if (!/^sha256:[0-9a-f]{64}$/.test(contentDigest)) {
    throw new Error(
      `invalid args \`timelapseDocStepCoverage.contentDigest\` for command \`${command}\`: expected a lowercase sha256 digest`,
    );
  }
}

function requireAuthorshipReplaceLanePayload(args: CommandArgs): CommandArgs {
  const command = "authorship_replace_lane";
  const payload = requireRecord(args, "payload", command);
  const lane = requireRecord(payload, "lane", command);
  const kind = requireString(lane, "kind", command);
  switch (kind) {
    case "node":
      requireNonEmptyString(lane, "nodeId", command);
      break;
    case "codex":
      requireNonEmptyString(lane, "codexEntryId", command);
      break;
    case "snippet":
      requireNonEmptyString(lane, "snippetId", command);
      break;
    case "detail":
      requireNonEmptyString(lane, "detailValueId", command);
      requireNonEmptyString(lane, "codexEntryId", command);
      break;
    case "phase":
      requireNonEmptyString(lane, "phaseId", command);
      requireNonEmptyString(lane, "codexEntryId", command);
      break;
    default:
      throw new Error(
        `invalid args \`lane.kind\` for command \`${command}\`: expected a supported authorship owner lane`,
      );
  }
  requireArray(payload, "spans", command).forEach((value, index) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(
        `invalid args \`spans[${index}]\` for command \`${command}\`: expected an object`,
      );
    }
    const span = value as CommandArgs;
    requireNonEmptyString(span, "id", command);
    const fromPos = requireSafeInteger(span, "fromPos", command);
    const toPos = requireSafeInteger(span, "toPos", command);
    if (fromPos < 0 || toPos < fromPos) {
      throw new Error(
        `invalid args \`spans[${index}]\` for command \`${command}\`: invalid position range`,
      );
    }
    const source = requireString(span, "source", command);
    if (source !== "human" && source !== "ai" && source !== "unknown") {
      throw new Error(
        `invalid args \`spans[${index}].source\` for command \`${command}\`: expected human, ai, or unknown`,
      );
    }
    for (const key of ["model", "timestamp", "chatMsgId", "traceId"]) {
      requireNullableStringField(span, key, command);
    }
  });
  return payload;
}

function requireEntityTagsSetPayload(args: CommandArgs): CommandArgs {
  const command = "entity_tags_set";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
    "import-apply",
  ]);
  const kind = requireString(payload, "entityKind", command);
  if (kind !== "codex" && kind !== "snippet") {
    throw new Error(
      `invalid args \`entityKind\` for command \`${command}\`: expected codex or snippet`,
    );
  }
  requireNonEmptyString(payload, "entityId", command);
  requireArray(payload, "tagIds", command).forEach((value, index) => {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(
        `invalid args \`tagIds[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  const updatedAt = requireNullableStringField(payload, "updatedAt", command);
  if (kind === "codex" && !updatedAt) {
    throw new Error(
      `invalid args \`updatedAt\` for command \`${command}\`: expected a non-empty string for codex`,
    );
  }
  return payload;
}

const CODEX_RENAME_UNDO_KINDS = new Set([
  "scene-body",
  "node-title",
  "node-synopsis",
  "codex-summary",
  "codex-content",
  "codex-notes",
  "codex-detail",
  "codex-relation-label",
]);

function requireCodexRenameUpdatesPayload(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "updatedAt", command);
  requireArray(payload, "updates", command).forEach((value, index) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(
        `invalid args \`updates[${index}]\` for command \`${command}\`: expected an object`,
      );
    }
    const update = value as CommandArgs;
    const kind = requireString(update, "kind", command);
    if (!CODEX_RENAME_UNDO_KINDS.has(kind)) {
      throw new Error(
        `invalid args \`updates[${index}].kind\` for command \`${command}\`: expected a supported rename source`,
      );
    }
    requireNonEmptyString(update, "refId", command);
    requireString(update, "value", command);
    const detailDefinitionId = requireNullableStringField(
      update,
      "detailDefinitionId",
      command,
    );
    if (kind === "codex-detail" && !detailDefinitionId) {
      throw new Error(
        `invalid args \`updates[${index}].detailDefinitionId\` for command \`${command}\`: expected a non-empty string`,
      );
    }
    const baseVersion = requirePresent(update, "baseVersion", command);
    if (
      typeof baseVersion !== "number" ||
      !Number.isSafeInteger(baseVersion) ||
      baseVersion < 0
    ) {
      throw new Error(
        `invalid args \`updates[${index}].baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
    const charCount = requirePresent(update, "charCount", command);
    if (
      charCount !== null &&
      (typeof charCount !== "number" ||
        !Number.isSafeInteger(charCount) ||
        charCount < 0)
    ) {
      throw new Error(
        `invalid args \`updates[${index}].charCount\` for command \`${command}\`: expected a non-negative safe integer or null`,
      );
    }
    if (kind === "scene-body" && charCount === null) {
      throw new Error(
        `invalid args \`updates[${index}].charCount\` for command \`${command}\`: scene body requires a count`,
      );
    }
    requireNullableStringField(update, "placedBeatPreview", command);
  });
  return payload;
}

function requireCodexRenameUndoPayload(args: CommandArgs): CommandArgs {
  const command = "codex_rename_undo";
  const payload = requireCodexRenameUpdatesPayload(args, command);
  for (const key of [
    "requestId",
    "eventUid",
    "sessionId",
    "originalTransactionId",
    "undoJournalId",
  ]) {
    requireNonEmptyString(payload, key, command);
  }
  return payload;
}

function requireCodexRenameApplyPayload(args: CommandArgs): CommandArgs {
  const command = "codex_rename_apply";
  const payload = requireCodexRenameUpdatesPayload(args, command);
  requireNonEmptyString(payload, "requestId", command);
  requireNonEmptyString(payload, "sessionId", command);
  requireNonEmptyString(payload, "entryId", command);
  requireNonEmptyString(payload, "eventSummary", command);
  requireNonEmptyString(payload, "eventUid", command);
  const timestamp = requirePresent(payload, "timestamp", command);
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp)) {
    throw new Error(
      `invalid args \`timestamp\` for command \`${command}\`: expected a safe integer`,
    );
  }
  const redo = requirePresent(payload, "redo", command);
  if (typeof redo !== "boolean") {
    throw new Error(
      `invalid args \`redo\` for command \`${command}\`: expected a boolean`,
    );
  }
  const originalTransactionId = requireNullableStringField(
    payload,
    "originalTransactionId",
    command,
  );
  const undoJournalId = requireNullableStringField(
    payload,
    "undoJournalId",
    command,
  );
  if (
    (redo && (!originalTransactionId || !undoJournalId)) ||
    (!redo && (originalTransactionId || undoJournalId))
  ) {
    throw new Error(
      `invalid redo lineage for command \`${command}\`: expected originalTransactionId and undoJournalId only for redo`,
    );
  }
  return payload;
}

function requireScanStagingProjectCreatePayload(
  args: CommandArgs,
): CommandArgs {
  const command = "scan_staging_project_create";
  const payload = requireRecord(args, "payload", command);
  for (const key of ["id", "title", "createdAt"]) {
    requireNonEmptyString(payload, key, command);
  }
  const language = requireString(payload, "language", command);
  if (language !== "ja" && language !== "en") {
    throw new Error(
      `invalid args \`language\` for command \`${command}\`: expected ja or en`,
    );
  }
  return payload;
}

function requireScanStagingProjectPublishPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "scan_staging_project_publish";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "import-apply",
  ]);
  if (payload.origin !== "import") {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: Scan publication is import-only`,
    );
  }
  return payload;
}

function requireProjectCreatePayload(args: CommandArgs): CommandArgs {
  const command = "project_create";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
  ]);
  if (payload.origin === "undo" || payload.origin === "redo") {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: project creation is forward-only`,
    );
  }
  for (const key of ["title", "createdAt", "updatedAt"]) {
    requireNonEmptyString(payload, key, command);
  }
  for (const key of [
    "genre",
    "pov",
    "tense",
    "language",
    "styleGuide",
    "aiInstructions",
    "outline",
    "targetReaders",
  ]) {
    requireNullableStringField(payload, key, command);
  }
  // SDEF/1 R12 (DR-SDEF-28): absent, or exactly the closed value "main-line".
  if (
    Object.hasOwn(payload, "sceneScopeDefault") &&
    payload.sceneScopeDefault !== "main-line"
  ) {
    throw new Error(
      `invalid args \`sceneScopeDefault\` for command \`${command}\`: expected "main-line" or no field`,
    );
  }
  return payload;
}

function requireProjectPatchPayload(args: CommandArgs): CommandArgs {
  const command = "project_patch";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
  ]);
  requireNonEmptyString(payload, "baseUpdatedAt", command);
  requireNonEmptyString(payload, "updatedAt", command);
  const patch = requireRecord(payload, "patch", command);
  const allowed = new Set([
    "title",
    "genre",
    "pov",
    "tense",
    "language",
    "styleGuide",
    "aiInstructions",
    "outline",
    "targetReaders",
    "aiPolicy",
    "phaseResolutionMode",
  ]);
  const keys = Object.keys(patch);
  if (keys.length === 0 || keys.some((key) => !allowed.has(key))) {
    throw new Error(
      `invalid args \`patch\` for command \`${command}\`: expected non-empty Project metadata fields`,
    );
  }
  for (const key of keys) {
    requireNullableStringField(patch, key, command);
  }
  if (Object.hasOwn(patch, "title") && patch.title === null) {
    throw new Error(
      `invalid args \`patch.title\` for command \`${command}\`: title cannot be null`,
    );
  }
  return payload;
}

function requireProjectDeletePayload(args: CommandArgs): CommandArgs {
  const command = "project_delete";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
  ]);
  requireNonEmptyString(payload, "projectId", command);
  return payload;
}

function requireAiTreePlanApplyPayload(
  args: CommandArgs,
  command: "ai_tree_plan_apply" | "ai_tree_dialog_apply",
): CommandArgs {
  const rawPayload = requireRecord(args, "payload", command);
  const redo = requireBoolean(rawPayload, "redo", command);
  const dialog = command === "ai_tree_dialog_apply";
  if (dialog && redo) {
    throw new Error(
      `invalid args \`redo\` for command \`${command}\`: expected false`,
    );
  }
  const payload =
    dialog || Object.hasOwn(rawPayload, "authorityRoute")
      ? requireCanonicalWriterIdentity(args, command, [
          redo ? "history-replay" : "interactive-agent-command",
        ])
      : rawPayload;
  const interactiveAgentTreePlan =
    !redo && payload.authorityRoute === "interactive-agent-command";
  for (const key of [
    "requestId",
    "projectId",
    "sessionId",
    "surface",
    "updatedAt",
  ]) {
    requireNonEmptyString(payload, key, command);
  }
  const kind = requireString(payload, "kind", command);
  if (kind !== "scaffold" && kind !== "reorganize") {
    throw new Error(
      `invalid args \`kind\` for command \`${command}\`: expected scaffold or reorganize`,
    );
  }
  requireNullableStringField(payload, "model", command);
  requireNullableStringField(payload, "traceId", command);
  const creates = requireArray(payload, "creates", command);
  creates.forEach((value, index) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(
        `invalid args \`creates[${index}]\` for command \`${command}\`: expected an object`,
      );
    }
    const create = value as CommandArgs;
    if (interactiveAgentTreePlan) {
      const tempId = requireNonEmptyString(create, "tempId", command);
      if (!tempId.startsWith("tmp:")) {
        throw new Error(
          `invalid args \`creates[${index}].tempId\` for command \`${command}\``,
        );
      }
    }
    for (const key of ["id", "nodeType", "title", "sortOrder"]) {
      requireNonEmptyString(create, key, command);
    }
    if (!["folder", "scene", "note"].includes(String(create.nodeType))) {
      throw new Error(
        `invalid args \`creates[${index}].nodeType\` for command \`${command}\``,
      );
    }
    requireNullableStringField(create, "parentId", command);
    requireNullableStringField(create, "synopsis", command);
  });
  const updates = requireArray(payload, "updates", command);
  updates.forEach((value, index) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(
        `invalid args \`updates[${index}]\` for command \`${command}\`: expected an object`,
      );
    }
    const update = value as CommandArgs;
    requireNonEmptyString(update, "id", command);
    const baseVersion = requirePresent(update, "baseVersion", command);
    if (
      typeof baseVersion !== "number" ||
      !Number.isSafeInteger(baseVersion) ||
      baseVersion < 0
    ) {
      throw new Error(
        `invalid args \`updates[${index}].baseVersion\` for command \`${command}\``,
      );
    }
    const placement = requirePresent(update, "placement", command);
    if (placement !== null) {
      if (typeof placement !== "object" || Array.isArray(placement)) {
        throw new Error(
          `invalid args \`updates[${index}].placement\` for command \`${command}\``,
        );
      }
      const placementRecord = placement as CommandArgs;
      requireNullableStringField(placementRecord, "parentId", command);
      requireNonEmptyString(placementRecord, "sortOrder", command);
    }
    const title = requirePresent(update, "title", command);
    if (title !== null && (typeof title !== "string" || title.length === 0)) {
      throw new Error(
        `invalid args \`updates[${index}].title\` for command \`${command}\``,
      );
    }
    if (placement === null && title === null) {
      throw new Error(
        `invalid args \`updates[${index}]\` for command \`${command}\`: empty update`,
      );
    }
  });
  if (creates.length === 0 && updates.length === 0) {
    throw new Error(`invalid args for command \`${command}\`: empty plan`);
  }
  if (interactiveAgentTreePlan) {
    const ops = requireArray(payload, "ops", command);
    if (ops.length === 0) {
      throw new Error(
        `invalid args \`ops\` for command \`${command}\`: empty plan`,
      );
    }
  }
  const originalTransactionId = requireNullableStringField(
    payload,
    "originalTransactionId",
    command,
  );
  const undoJournalId = requireNullableStringField(
    payload,
    "undoJournalId",
    command,
  );
  if (
    (redo && (!originalTransactionId || !undoJournalId)) ||
    (!redo && (originalTransactionId || undoJournalId))
  ) {
    throw new Error(`invalid redo lineage for command \`${command}\``);
  }
  return payload;
}

function requireAiTreePlanUndoPayload(args: CommandArgs): CommandArgs {
  const command = "ai_tree_plan_undo";
  const rawPayload = requireRecord(args, "payload", command);
  const payload = Object.hasOwn(rawPayload, "authorityRoute")
    ? requireCanonicalWriterIdentity(args, command, ["history-replay"])
    : rawPayload;
  for (const key of [
    "requestId",
    "projectId",
    "sessionId",
    "updatedAt",
    "originalTransactionId",
    "undoJournalId",
  ]) {
    requireNonEmptyString(payload, key, command);
  }
  requireArray(payload, "expectedVersions", command).forEach((value, index) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(
        `invalid args \`expectedVersions[${index}]\` for command \`${command}\``,
      );
    }
    const expected = value as CommandArgs;
    requireNonEmptyString(expected, "id", command);
    const version = requirePresent(expected, "version", command);
    if (
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 0
    ) {
      throw new Error(
        `invalid args \`expectedVersions[${index}].version\` for command \`${command}\``,
      );
    }
  });
  return payload;
}

/**
 * DR-UND-1: the columns a delete's Undo writes after the INSERT. Same keys as
 * Rust `TreeNodeRestoreState`. The seven `chronicle*` keys are one group (the
 * Scene's date range): none of them, or all three NOT NULL ones (the two
 * granularities and the precision).
 */
export const TREE_NODE_RESTORE_STATE_KEYS = [
  "intent",
  "storyTimeOrder",
  "storyTimeLabel",
  "povCharacterId",
  "locationId",
  "contextMode",
  "aliases",
  "excludedAliases",
  "unplacedBeatsDoc",
  "unplacedBeatPreview",
  "placedBeatPreview",
  "createdAt",
  "chronicleStartTime",
  "chronicleStartMinute",
  "chronicleStartGranularity",
  "chronicleEndTime",
  "chronicleEndMinute",
  "chronicleEndGranularity",
  "chroniclePrecision",
] as const;

export const TREE_NODE_RESTORE_STATE_INTEGER_KEYS: readonly string[] = [
  "chronicleStartTime",
  "chronicleStartMinute",
  "chronicleEndTime",
  "chronicleEndMinute",
];
const TREE_NODE_RESTORE_STATE_CHRONICLE_REQUIRED_KEYS = [
  "chronicleStartGranularity",
  "chronicleEndGranularity",
  "chroniclePrecision",
] as const;

function requireTreeNodeRestoreState(
  payload: CommandArgs,
  command: string,
): void {
  if (payload.origin !== "undo") {
    throw new Error(
      `invalid args \`restoreState\` for command \`${command}\`: only accepted for undo`,
    );
  }
  const restoreState = requireRecord(payload, "restoreState", command);
  for (const key of Object.keys(restoreState)) {
    if (!(TREE_NODE_RESTORE_STATE_KEYS as readonly string[]).includes(key)) {
      throw new Error(
        `invalid args \`restoreState.${key}\` for command \`${command}\`: unknown key`,
      );
    }
  }
  for (const key of TREE_NODE_RESTORE_STATE_KEYS) {
    if (!Object.hasOwn(restoreState, key)) continue;
    if (TREE_NODE_RESTORE_STATE_INTEGER_KEYS.includes(key)) {
      const value = requirePresent(restoreState, key, command);
      if (value !== null && !Number.isSafeInteger(value)) {
        throw new Error(
          `invalid args \`restoreState.${key}\` for command \`${command}\`: expected a safe integer or null`,
        );
      }
    } else {
      requireNullableStringField(restoreState, key, command);
    }
  }
  // The date range is one group: a range with only some of its parts present
  // would restore an inconsistent date.
  const chronicleKeys = TREE_NODE_RESTORE_STATE_KEYS.filter(
    (key) =>
      key.startsWith("chronicle") &&
      restoreState[key] !== undefined &&
      restoreState[key] !== null,
  );
  if (
    chronicleKeys.length > 0 &&
    !TREE_NODE_RESTORE_STATE_CHRONICLE_REQUIRED_KEYS.every(
      (key) => typeof restoreState[key] === "string",
    )
  ) {
    throw new Error(
      `invalid args \`restoreState\` for command \`${command}\`: the chronicle keys are one group (chronicleStartGranularity, chronicleEndGranularity and chroniclePrecision are required with any of them)`,
    );
  }
  if (chronicleKeys.length > 0) {
    requireTreeNodeRestoreChronicleWords(restoreState, command);
  }
}

/**
 * The shape of the date range's words (Rust `validate_chronicle_group`): the
 * known granularities and precision. The range's *consistency* (an end before
 * the start, a `time` without a day or a minute) is not checked: an Undo puts
 * back a row that existed, and `tree_node_patch` writes those columns with no
 * check, so a legacy row can hold such a range and its Undo must not stop.
 */
function requireTreeNodeRestoreChronicleWords(
  restoreState: CommandArgs,
  command: string,
): void {
  const invalid = (message: string): never => {
    throw new Error(
      `invalid args \`restoreState\` for command \`${command}\`: chronicle ${message}`,
    );
  };
  const granularities = ["none", "season", "year", "month", "day", "time"];
  for (const key of [
    "chronicleStartGranularity",
    "chronicleEndGranularity",
  ] as const) {
    if (!granularities.includes(restoreState[key] as string)) {
      invalid(`${key} is not a supported granularity`);
    }
  }
  if (
    !["exact", "approx", "unknown"].includes(
      restoreState.chroniclePrecision as string,
    )
  ) {
    invalid("chroniclePrecision must be exact, approx, or unknown");
  }
}

function requireTreeNodeCreatePayload(args: CommandArgs): CommandArgs {
  const command = "tree_node_create";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
    "import-apply",
    "history-replay",
    "restore-or-migration",
  ]);
  for (const key of ["id", "projectId", "nodeType", "title", "sortOrder"]) {
    requireNonEmptyString(payload, key, command);
  }
  const nodeType = payload.nodeType;
  if (nodeType !== "folder" && nodeType !== "scene" && nodeType !== "note") {
    throw new Error(
      `invalid args \`nodeType\` for command \`${command}\`: expected folder, scene, or note`,
    );
  }
  for (const key of [
    "parentId",
    "synopsis",
    "status",
    "sourceUri",
    "sourceMtime",
    "content",
  ]) {
    if (Object.hasOwn(payload, key))
      requireNullableStringField(payload, key, command);
  }
  if (Object.hasOwn(payload, "contextMode")) {
    const mode = requireString(payload, "contextMode", command);
    if (
      nodeType !== "note" ||
      Object.hasOwn(payload, "restoreState") ||
      !["hidden", "suppress", "mentioned", "always"].includes(mode)
    ) {
      throw new Error(
        `invalid args \`contextMode\` for command \`${command}\`: expected hidden, suppress, mentioned, or always for a new note`,
      );
    }
  }
  if (Object.hasOwn(payload, "restoreState")) {
    requireTreeNodeRestoreState(payload, command);
  }
  return requireScanStagingFlag(payload, command);
}

function requireTreeNodeDeletePayload(args: CommandArgs): CommandArgs {
  const command = "tree_node_delete";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
    "history-replay",
    "restore-or-migration",
  ]);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "nodeId", command);
  return payload;
}

function requireTreeNodePatchPayload(args: CommandArgs): CommandArgs {
  const command = "tree_node_patch";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
    "import-apply",
    "history-replay",
    "restore-or-migration",
  ]);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "nodeId", command);
  requireNonEmptyString(payload, "updatedAt", command);
  const patch = requireRecord(payload, "patch", command);
  if (Object.hasOwn(payload, "expectedFields")) {
    const fields = requireRecord(payload, "expectedFields", command);
    for (const [field, value] of Object.entries(fields)) {
      if (field === "sceneIncarnationId") {
        requireBoolean(fields, "liveSceneFileBacked", command);
        continue;
      }
      if (field === "liveSceneFileBacked") {
        requireNonEmptyString(fields, "sceneIncarnationId", command);
        if (
          typeof value !== "boolean" ||
          !Object.hasOwn(payload, "baseVersion") ||
          payload.bumpVersion !== true ||
          Object.keys(patch).length !== 2 ||
          !Array.isArray(
            parseWire(requireString(patch, "unplacedBeatsDoc", command)),
          )
        ) {
          throw new Error(
            `invalid args \`expectedFields.${field}\` for command \`${command}\`: expected a boolean on a versioned beats-only patch`,
          );
        }
        requireNullableStringField(patch, "unplacedBeatPreview", command);
        continue;
      }
      if (
        !["title", "synopsis", "intent"].includes(field) ||
        (typeof value !== "string" && value !== null)
      ) {
        throw new Error(
          `invalid args \`expectedFields.${field}\` for command \`${command}\`: expected title, synopsis, or intent with a string or null value`,
        );
      }
    }
  }
  requireTimelapseDocStepCoverage(payload, command);
  requireBoolean(payload, "bumpVersion", command);
  if (Object.hasOwn(payload, "baseVersion")) {
    const baseVersion = requireSafeInteger(payload, "baseVersion", command);
    if (baseVersion < 0) {
      throw new Error(
        `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
  }
  if (Object.hasOwn(payload, "changeEvent")) {
    const event = requireRecord(payload, "changeEvent", command);
    requireNonEmptyString(event, "eventUid", command);
    requireNonEmptyString(event, "sessionId", command);
    if (
      event.eventUid !== payload.eventUid ||
      event.sessionId !== payload.sessionId
    ) {
      throw new Error(
        `invalid args \`changeEvent\` for command \`${command}\`: identity must match writer identity`,
      );
    }
    const timestamp = requireSafeInteger(event, "timestamp", command);
    if (timestamp < 0) {
      throw new Error(
        `invalid args \`changeEvent.timestamp\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
    if (
      !Object.hasOwn(payload, "baseVersion") ||
      payload.bumpVersion !== true
    ) {
      throw new Error(
        `invalid args \`changeEvent\` for command \`${command}\`: expected versioned OCC`,
      );
    }
    if (
      !Object.hasOwn(patch, "content") ||
      Object.keys(patch).some((key) => key !== "content" && key !== "charCount")
    ) {
      throw new Error(
        `invalid args \`changeEvent\` for command \`${command}\`: expected a content-only patch`,
      );
    }
  }
  const hasTrackedOverride = ["sourceDomain", "opType"].some((key) =>
    Object.hasOwn(payload, key),
  );
  if (hasTrackedOverride) {
    requireNonEmptyString(payload, "requestId", command);
    requireNonEmptyString(payload, "sessionId", command);
    if (
      payload.origin !== "restore" ||
      payload.sourceDomain !== "revision" ||
      payload.opType !== "content.restore"
    ) {
      throw new Error(
        `invalid tracked override for command \`${command}\`: expected revision content.restore with restore origin`,
      );
    }
    if (!Object.hasOwn(payload, "changeEvent")) {
      throw new Error(
        `invalid tracked override for command \`${command}\`: expected changeEvent`,
      );
    }
  }
  return payload;
}

function requireTemporalScenePatchPayload(args: CommandArgs): CommandArgs {
  const command = "temporal_scene_patch";
  const payload = requireCanonicalWriterIdentity(args, command, [
    "human-direct",
  ]);
  requireNonEmptyString(payload, "targetId", command);
  const baseVersion = requireSafeInteger(payload, "baseVersion", command);
  if (baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  requirePresent(payload, "storyTimeOrder", command);
  requirePresent(payload, "storyTimeLabel", command);
  requirePresent(payload, "startTime", command);
  requirePresent(payload, "startMinute", command);
  requireString(payload, "startGranularity", command);
  requirePresent(payload, "endTime", command);
  requirePresent(payload, "endMinute", command);
  requireString(payload, "endGranularity", command);
  requireString(payload, "precision", command);
  return payload;
}

function requireMapWriteStringArray(
  payload: CommandArgs,
  key: string,
  command: string,
): unknown[] {
  const values = requireArray(payload, key, command);
  values.forEach((value, index) => {
    if (typeof value !== "string" || value.length === 0) {
      throw new Error(
        `invalid args \`${key}[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  return values;
}

function requireMapWritePayload(args: CommandArgs): CommandArgs {
  const command = "map_write_bundle";
  const payload = requireRecord(args, "payload", command);
  for (const key of ["requestId", "sessionId", "eventUid"]) {
    requireNonEmptyString(payload, key, command);
  }
  const kind = requireString(payload, "kind", command);
  requireNonEmptyString(payload, "projectId", command);
  if (!Object.hasOwn(payload, "origin")) payload.origin = "human";
  if (!Object.hasOwn(payload, "originalTransactionId")) {
    payload.originalTransactionId = null;
  }
  if (!Object.hasOwn(payload, "undoJournalId")) payload.undoJournalId = null;
  const origin = requireString(payload, "origin", command);
  if (origin !== "human" && origin !== "undo" && origin !== "redo") {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: expected human, undo, or redo`,
    );
  }
  const originalTransactionId = requireNullableStringField(
    payload,
    "originalTransactionId",
    command,
  );
  const undoJournalId = requireNullableStringField(
    payload,
    "undoJournalId",
    command,
  );
  const replay = origin === "undo" || origin === "redo";
  if (
    replay !==
      (Boolean(originalTransactionId?.length) &&
        Boolean(undoJournalId?.length)) ||
    (!replay && (originalTransactionId !== null || undoJournalId !== null))
  ) {
    throw new Error(
      `invalid canonical lineage for command \`${command}\`: undo/redo requires originalTransactionId and undoJournalId`,
    );
  }

  switch (kind) {
    case "delete-capture":
    case "restore-capture": {
      const keys = [
        ...HUMAN_DIRECT_WRITE_CONTEXT_KEYS,
        "kind",
        "projectId",
        "boardId",
      ];
      requireNonEmptyString(payload, "boardId", command);
      if (replay) {
        if ((kind === "restore-capture") !== (origin === "undo")) {
          throw new Error("invalid Map capture replay");
        }
        requireNonEmptyString(payload, "captured", command);
        rejectUnknownKeys(payload, [...keys, "captured"], "payload.", command);
      } else {
        const scope = requireString(payload, "targetType", command);
        const stickyIds = requireMapWriteStringArray(
          payload,
          "stickyIds",
          command,
        );
        const positionIds = requireMapWriteStringArray(
          payload,
          "positionIds",
          command,
        );
        if (
          kind !== "delete-capture" ||
          (scope !== "selection" && scope !== "board") ||
          (scope === "board") !== (stickyIds.length + positionIds.length === 0)
        )
          throw new Error("invalid Map deletion scope");
        rejectUnknownKeys(
          payload,
          [...keys, "targetType", "stickyIds", "positionIds"],
          "payload.",
          command,
        );
      }
      break;
    }
    case "create-board":
      requireSnapshotScalarRow(
        requirePresent(payload, "board", command),
        "board",
        command,
      );
      for (const key of ["stickies", "positions", "edges", "frames"]) {
        requireSnapshotRows(payload, key, command);
      }
      break;
    case "create-ai-branch":
    case "restore-ai-branch":
      requireSnapshotScalarRow(
        requirePresent(payload, "branch", command),
        "branch",
        command,
      );
      requireSnapshotScalarRow(
        requirePresent(payload, "branchPosition", command),
        "branchPosition",
        command,
      );
      for (const key of ["stickies", "positions", "edges", "spans"]) {
        requireSnapshotRows(payload, key, command);
      }
      break;
    case "promote-sticky": {
      for (const key of [
        "boardId",
        "targetType",
        "newEntityId",
        "title",
        "body",
        "positionId",
        "stickyId",
        "createdAt",
        "updatedAt",
      ]) {
        requireNonEmptyString(payload, key, command);
      }
      const targetType = requireString(payload, "targetType", command);
      if (
        targetType !== "scene" &&
        targetType !== "note" &&
        targetType !== "snippet" &&
        targetType !== "codex"
      ) {
        throw new Error(
          `invalid args \`targetType\` for command \`${command}\`: expected scene, note, snippet, or codex`,
        );
      }
      requireNullableStringField(payload, "parentId", command);
      const sortOrder = requireNullableStringField(
        payload,
        "sortOrder",
        command,
      );
      const codexType = requireNullableStringField(
        payload,
        "codexType",
        command,
      );
      if ((targetType === "scene" || targetType === "note") && !sortOrder) {
        throw new Error(
          `invalid args \`sortOrder\` for command \`${command}\`: tree target requires a sort order`,
        );
      }
      if (targetType === "codex" && !codexType) {
        throw new Error(
          `invalid args \`codexType\` for command \`${command}\`: codex target requires a type`,
        );
      }
      break;
    }
    case "erase-ai-branch":
      requireNonEmptyString(payload, "branchId", command);
      for (const key of ["spanIds", "stickyPositionIds", "stickyIds"]) {
        requireMapWriteStringArray(payload, key, command);
      }
      if (replay) {
        if (payload.stickies == null || payload.edges == null) {
          throw new Error("version conflict: missing Map erase expectations");
        }
        for (const value of requireSnapshotRows(payload, "stickies", command)) {
          const sticky = value as CommandArgs;
          requireNonEmptyString(sticky, "id", command);
          requireNullableStringField(sticky, "title", command);
          requireString(sticky, "body", command);
        }
        for (const value of requireSnapshotRows(payload, "edges", command)) {
          const edge = value as CommandArgs;
          for (const key of ["id", "fromPositionId", "toPositionId"]) {
            requireNonEmptyString(edge, key, command);
          }
          requireNullableStringField(edge, "forwardLabel", command);
          requireNullableStringField(edge, "backwardLabel", command);
        }
      }
      break;
    case "extract-frame-to-codex":
      for (const key of [
        "boardId",
        "codexId",
        "codexType",
        "title",
        "content",
        "frameId",
        "createdAt",
        "updatedAt",
      ]) {
        requireNonEmptyString(payload, key, command);
      }
      requireMapWriteStringArray(payload, "stickyIds", command);
      requireSnapshotRows(payload, "positions", command);
      if (requireArray(payload, "positions", command).length !== 1) {
        throw new Error(
          `invalid args \`positions\` for command \`${command}\`: expected exactly one Codex position`,
        );
      }
      break;
    case "promote-user-edge-to-codex-relation":
      for (const key of [
        "boardId",
        "edgeId",
        "relationId",
        "fromCodexId",
        "toCodexId",
        "relationType",
        "label",
        "createdAt",
        "updatedAt",
      ]) {
        requireNonEmptyString(payload, key, command);
      }
      if (typeof payload.reuseExistingRelation !== "boolean") {
        throw new Error(
          `invalid args \`reuseExistingRelation\` for command \`${command}\`: expected a boolean`,
        );
      }
      break;
    default:
      throw new Error(
        `invalid args \`kind\` for command \`${command}\`: expected a supported map aggregate write`,
      );
  }
  return payload;
}

const PROJECT_SNAPSHOT_RESTORE_SCOPES = new Set([
  "body",
  "codex",
  "snippet",
  "map",
  "foreshadow",
  "labels",
  "lint",
]);

const PROJECT_SNAPSHOT_RESTORE_TABLES = new Set([
  "codex_types",
  "codex_entries",
  "codex_tags",
  "codex_detail_definitions",
  "codex_detail_semantic_bindings",
  "codex_entry_tags",
  "codex_detail_values",
  "codex_entry_phases",
  "codex_phase_detail_overrides",
  "codex_quick_pins",
  "codex_dismissed_relations",
  "codex_relations",
  "tree_nodes",
  "authorship_spans",
  "generation_logs",
  "post_effect_annotations",
  "post_effect_annotation_relations",
  "scene_codex_pins",
  "scene_codex_mentions",
  "scene_beat_pov_cache",
  "plot_threads",
  "plot_thread_scene_links",
  "plot_thread_branches",
  "events",
  "scene_events",
  "event_participants",
  "event_relations",
  "project_calendar",
  "snippets",
  "snippet_entry_tags",
  "labels",
  "tree_node_labels",
  "foreshadows",
  "foreshadow_setups",
  "foreshadow_payoffs",
  "foreshadow_setup_payoff_links",
  "foreshadow_codex_links",
  "map_boards",
  "map_ai_branches",
  "map_stickies",
  "editor_stickies",
  "map_frames",
  "map_node_positions",
  "map_edges",
  "lint_term_dictionary",
  "lint_ignored_diagnostics",
]);

function requireProjectSnapshotScopes(
  args: CommandArgs,
  key: string,
  command: string,
): unknown[] {
  const scopes = requireArray(args, key, command);
  scopes.forEach((scope, index) => {
    if (
      typeof scope !== "string" ||
      !PROJECT_SNAPSHOT_RESTORE_SCOPES.has(scope)
    ) {
      throw new Error(
        `invalid args \`${key}[${index}]\` for command \`${command}\`: expected a project snapshot restore scope`,
      );
    }
  });
  return scopes;
}

function requireSnapshotScalarRow(
  value: unknown,
  key: string,
  command: string,
): CommandArgs {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected an object`,
    );
  }
  const row = value as CommandArgs;
  if (Object.keys(row).length === 0) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected at least one SQLite scalar field`,
    );
  }
  for (const [column, field] of Object.entries(row)) {
    if (
      field !== null &&
      typeof field !== "string" &&
      (typeof field !== "number" || !Number.isFinite(field))
    ) {
      throw new Error(
        `invalid args \`${key}.${column}\` for command \`${command}\`: expected a SQLite scalar`,
      );
    }
  }
  return row;
}

function requireSnapshotRows(
  payload: CommandArgs,
  key: string,
  command: string,
): unknown[] {
  const rows = requireArray(payload, key, command);
  rows.forEach((row, index) => {
    requireSnapshotScalarRow(row, `${key}[${index}]`, command);
  });
  return rows;
}

function requireProjectSnapshotCreatePayload(args: CommandArgs): CommandArgs {
  const command = "project_snapshot_create";
  const payload = requireRecord(args, "payload", command);
  for (const key of ["projectId", "snapshotId", "name", "createdAt"]) {
    requireNonEmptyString(payload, key, command);
  }
  const description = requirePresent(payload, "description", command);
  if (description !== null && typeof description !== "string") {
    throw new Error(
      `invalid args \`description\` for command \`${command}\`: expected a string or null`,
    );
  }
  for (const key of ["treeRows", "codexRows", "snippetRows"]) {
    requireSnapshotRows(payload, key, command);
  }
  requireArray(payload, "versionIds", command).forEach((versionId, index) => {
    if (typeof versionId !== "string" || versionId.length === 0) {
      throw new Error(
        `invalid args \`versionIds[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  return payload;
}

function requireProjectSnapshotApplyPayload(args: CommandArgs): CommandArgs {
  const command = "project_snapshot_apply_restore";
  const payload = requireRecord(args, "payload", command);
  requireNonEmptyString(payload, "requestId", command);
  requireNonEmptyString(payload, "sessionId", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "snapshotId", command);
  requireProjectSnapshotScopes(payload, "scopes", command);
  const inserts = requireArray(payload, "inserts", command);
  inserts.forEach((value, index) => {
    const insert = requirePlotSnapshotRecord(
      value,
      `inserts[${index}]`,
      command,
    );
    const table = requireString(insert, "table", command);
    if (!PROJECT_SNAPSHOT_RESTORE_TABLES.has(table)) {
      throw new Error(
        `invalid args \`inserts[${index}].table\` for command \`${command}\`: expected an allowlisted snapshot table`,
      );
    }
    const mode = requireString(insert, "mode", command);
    if (
      (mode !== "insert" && mode !== "replace") ||
      (mode === "replace" && table !== "codex_types")
    ) {
      throw new Error(
        `invalid args \`inserts[${index}].mode\` for command \`${command}\`: expected insert, or replace for codex_types`,
      );
    }
    requireSnapshotScalarRow(
      requirePresent(insert, "row", command),
      `inserts[${index}].row`,
      command,
    );
  });
  return payload;
}

function requireRevisionSceneRestorePayload(args: CommandArgs): CommandArgs {
  const command = "revision_scene_restore";
  const payload = requireRecord(args, "payload", command);
  const allowedKeys = new Set([
    "requestId",
    "sessionId",
    "projectId",
    "entityType",
    "entityId",
    "revisionId",
    "content",
    "currentContent",
    "expectedVersion",
    "charCount",
    "placedBeatPreview",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of [
    "requestId",
    "sessionId",
    "projectId",
    "entityId",
    "revisionId",
  ]) {
    requireNonEmptyString(payload, key, command);
  }
  if (requireString(payload, "entityType", command) !== "scene") {
    throw new Error(
      `invalid args \`entityType\` for command \`${command}\`: only scene is supported`,
    );
  }
  requireString(payload, "content", command);
  requireString(payload, "currentContent", command);
  for (const key of ["expectedVersion", "charCount"]) {
    const value = requireSafeInteger(payload, key, command);
    if (value < 0) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
  }
  requireNullableStringField(payload, "placedBeatPreview", command);
  return payload;
}

function requirePlotSnapshotRecord(
  value: unknown,
  key: string,
  command: string,
): CommandArgs {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected an object`,
    );
  }
  return value as CommandArgs;
}

function requirePlotSnapshotVersion(
  row: CommandArgs,
  key: string,
  command: string,
): void {
  const version = requireSafeInteger(row, "version", command);
  if (version < 0) {
    throw new Error(
      `invalid args \`${key}.version\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
}

function validateOptionalPlotSnapshotId(
  row: CommandArgs,
  key: string,
  command: string,
): void {
  const value = nullableString(row, key, command);
  if (value === "") {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a non-empty string or null`,
    );
  }
}

function requirePlotThreadRestoreSnapshotPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "plot_thread_restore_snapshot";
  const payload = requireRecord(args, "payload", command);
  requirePlotMutationIdentity(payload, command);
  const requestId = requireNonEmptyString(payload, "requestId", command);
  const projectId = requireNonEmptyString(payload, "projectId", command);
  void requestId;

  if (!Object.hasOwn(payload, "thread")) {
    throw new Error(
      `invalid args \`thread\` for command \`${command}\`: missing required key thread`,
    );
  }
  const threadValue = payload.thread;
  if (threadValue !== null) {
    const thread = requirePlotSnapshotRecord(threadValue, "thread", command);
    requirePlotSnapshotVersion(thread, "thread", command);
    for (const key of [
      "id",
      "projectId",
      "name",
      "sortOrder",
      "createdAt",
      "updatedAt",
    ] as const) {
      requireNonEmptyString(thread, key, command);
    }
    nullableString(thread, "color", command);
    nullableString(thread, "description", command);
    validateOptionalPlotSnapshotId(thread, "startNodeId", command);
    validateOptionalPlotSnapshotId(thread, "endNodeId", command);
    if (thread.projectId !== projectId) {
      throw new Error(
        `invalid args \`thread.projectId\` for command \`${command}\`: expected snapshot projectId`,
      );
    }
  }

  const links = requireArray(payload, "links", command).map((value, index) => {
    const link = requirePlotSnapshotRecord(value, `links[${index}]`, command);
    requirePlotSnapshotVersion(link, `links[${index}]`, command);
    for (const key of [
      "id",
      "threadId",
      "nodeId",
      "phaseType",
      "createdAt",
      "updatedAt",
    ] as const) {
      requireNonEmptyString(link, key, command);
    }
    nullableString(link, "note", command);
    nullableString(link, "sortOrder", command);
    if (
      !["introduce", "develop", "turn", "climax", "resolve"].includes(
        String(link.phaseType),
      )
    ) {
      throw new Error(
        `invalid args \`phaseType\` for command \`${command}\`: invalid plot phase`,
      );
    }
    return link;
  });
  const branches = requireArray(payload, "branches", command).map(
    (value, index) => {
      const branch = requirePlotSnapshotRecord(
        value,
        `branches[${index}]`,
        command,
      );
      requirePlotSnapshotVersion(branch, `branches[${index}]`, command);
      for (const key of [
        "id",
        "projectId",
        "fromThreadId",
        "toThreadId",
        "atNodeId",
        "kind",
        "createdAt",
        "updatedAt",
      ] as const) {
        requireNonEmptyString(branch, key, command);
      }
      if (branch.projectId !== projectId) {
        throw new Error(
          `invalid args \`branch.projectId\` for command \`${command}\`: expected snapshot projectId`,
        );
      }
      if (branch.fromThreadId === branch.toThreadId) {
        throw new Error(
          `invalid args for command \`${command}\`: branch cannot self-reference`,
        );
      }
      if (branch.kind !== "branch" && branch.kind !== "merge") {
        throw new Error(
          `invalid args \`kind\` for command \`${command}\`: expected branch or merge`,
        );
      }
      return branch;
    },
  );
  if (threadValue === null && links.length === 0 && branches.length === 0) {
    throw new Error(
      `invalid args for command \`${command}\`: snapshot must contain at least one row`,
    );
  }
  if (new Set(links.map((row) => row.id)).size !== links.length) {
    throw new Error(
      `invalid args for command \`${command}\`: duplicate link ids`,
    );
  }
  if (new Set(branches.map((row) => row.id)).size !== branches.length) {
    throw new Error(
      `invalid args for command \`${command}\`: duplicate branch ids`,
    );
  }
  return payload;
}

function requirePlotThreadDeleteSnapshotPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "plot_thread_delete_snapshot";
  const payload = requireRecord(args, "payload", command);
  requirePlotMutationIdentity(payload, command);
  requireNonEmptyString(payload, "requestId", command);
  const projectId = requireNonEmptyString(payload, "projectId", command);
  const hasThread = payload.thread !== undefined && payload.thread !== null;
  const hasLink = payload.link !== undefined && payload.link !== null;
  if (hasThread === hasLink) {
    throw new Error(
      `invalid args for command \`${command}\`: expected exactly one of thread or link`,
    );
  }

  if (hasThread) {
    const thread = requirePlotSnapshotRecord(payload.thread, "thread", command);
    requirePlotSnapshotVersion(thread, "thread", command);
    for (const key of [
      "id",
      "projectId",
      "name",
      "sortOrder",
      "createdAt",
      "updatedAt",
    ] as const) {
      requireNonEmptyString(thread, key, command);
    }
    nullableString(thread, "color", command);
    nullableString(thread, "description", command);
    validateOptionalPlotSnapshotId(thread, "startNodeId", command);
    validateOptionalPlotSnapshotId(thread, "endNodeId", command);
    if (thread.projectId !== projectId) {
      throw new Error(
        `invalid args \`thread.projectId\` for command \`${command}\`: expected snapshot projectId`,
      );
    }
  }

  const validateLink = (value: unknown, key: string): CommandArgs => {
    const link = requirePlotSnapshotRecord(value, key, command);
    requirePlotSnapshotVersion(link, key, command);
    for (const field of [
      "id",
      "threadId",
      "nodeId",
      "phaseType",
      "createdAt",
      "updatedAt",
    ] as const) {
      requireNonEmptyString(link, field, command);
    }
    nullableString(link, "note", command);
    nullableString(link, "sortOrder", command);
    if (
      !["introduce", "develop", "turn", "climax", "resolve"].includes(
        String(link.phaseType),
      )
    ) {
      throw new Error(
        `invalid args \`phaseType\` for command \`${command}\`: invalid plot phase`,
      );
    }
    return link;
  };
  if (hasLink) validateLink(payload.link, "link");
  const links = Object.hasOwn(payload, "links")
    ? requireArray(payload, "links", command).map((value, index) =>
        validateLink(value, `links[${index}]`),
      )
    : [];
  if (hasLink && links.length > 0) {
    throw new Error(
      `invalid args \`links\` for command \`${command}\`: marker snapshot cannot contain aggregate links`,
    );
  }
  const branches = requireArray(payload, "branches", command).map(
    (value, index) => {
      const branch = requirePlotSnapshotRecord(
        value,
        `branches[${index}]`,
        command,
      );
      requirePlotSnapshotVersion(branch, `branches[${index}]`, command);
      for (const key of [
        "id",
        "projectId",
        "fromThreadId",
        "toThreadId",
        "atNodeId",
        "kind",
        "createdAt",
        "updatedAt",
      ] as const) {
        requireNonEmptyString(branch, key, command);
      }
      if (branch.projectId !== projectId) {
        throw new Error(
          `invalid args \`branch.projectId\` for command \`${command}\`: expected snapshot projectId`,
        );
      }
      if (branch.fromThreadId === branch.toThreadId) {
        throw new Error(
          `invalid args for command \`${command}\`: branch cannot self-reference`,
        );
      }
      if (branch.kind !== "branch" && branch.kind !== "merge") {
        throw new Error(
          `invalid args \`kind\` for command \`${command}\`: expected branch or merge`,
        );
      }
      return branch;
    },
  );
  if (new Set(branches.map((branch) => branch.id)).size !== branches.length) {
    throw new Error(
      `invalid args \`branches\` for command \`${command}\`: duplicate ids`,
    );
  }
  if (new Set(links.map((link) => link.id)).size !== links.length) {
    throw new Error(
      `invalid args \`links\` for command \`${command}\`: duplicate ids`,
    );
  }
  return payload;
}

function requirePlotMoveLinkSnapshot(
  value: unknown,
  key: string,
  command: string,
): CommandArgs {
  const link = requirePlotSnapshotRecord(value, key, command);
  requirePlotSnapshotVersion(link, key, command);
  for (const field of [
    "id",
    "threadId",
    "nodeId",
    "phaseType",
    "createdAt",
    "updatedAt",
  ] as const) {
    requireNonEmptyString(link, field, command);
  }
  nullableString(link, "note", command);
  nullableString(link, "sortOrder", command);
  if (
    !["introduce", "develop", "turn", "climax", "resolve"].includes(
      String(link.phaseType),
    )
  ) {
    throw new Error(
      `invalid args \`${key}.phaseType\` for command \`${command}\`: invalid plot phase`,
    );
  }
  return link;
}

function requirePlotMoveBranchSnapshot(
  value: unknown,
  key: string,
  command: string,
  projectId: string,
): CommandArgs {
  const branch = requirePlotSnapshotRecord(value, key, command);
  requirePlotSnapshotVersion(branch, key, command);
  for (const field of [
    "id",
    "projectId",
    "fromThreadId",
    "toThreadId",
    "atNodeId",
    "kind",
    "createdAt",
    "updatedAt",
  ] as const) {
    requireNonEmptyString(branch, field, command);
  }
  if (branch.projectId !== projectId) {
    throw new Error(
      `invalid args \`${key}.projectId\` for command \`${command}\`: expected bundle projectId`,
    );
  }
  if (branch.fromThreadId === branch.toThreadId) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: branch cannot self-reference`,
    );
  }
  if (branch.kind !== "branch" && branch.kind !== "merge") {
    throw new Error(
      `invalid args \`${key}.kind\` for command \`${command}\`: expected branch or merge`,
    );
  }
  return branch;
}

function requirePlotThreadMoveMarkerBundlePayload(
  args: CommandArgs,
): CommandArgs {
  const command = "plot_thread_move_marker_bundle";
  const payload = requireRecord(args, "payload", command);
  requirePlotMutationIdentity(payload, command);
  requireNonEmptyString(payload, "requestId", command);
  const projectId = requireNonEmptyString(payload, "projectId", command);
  const markerBefore = requirePlotMoveLinkSnapshot(
    payload.markerBefore,
    "markerBefore",
    command,
  );
  const markerAfter = requirePlotMoveLinkSnapshot(
    payload.markerAfter,
    "markerAfter",
    command,
  );
  if (markerBefore.id !== markerAfter.id) {
    throw new Error(
      `invalid args for command \`${command}\`: marker identity cannot change`,
    );
  }

  const ids = new Set<string>();
  requireArray(payload, "branchTransitions", command).forEach(
    (value, index) => {
      const key = `branchTransitions[${index}]`;
      const transition = requirePlotSnapshotRecord(value, key, command);
      if (
        !Object.hasOwn(transition, "before") ||
        !Object.hasOwn(transition, "after")
      ) {
        throw new Error(
          `invalid args \`${key}\` for command \`${command}\`: before and after are required`,
        );
      }
      const before =
        transition.before === null
          ? null
          : requirePlotMoveBranchSnapshot(
              transition.before,
              `${key}.before`,
              command,
              projectId,
            );
      const after =
        transition.after === null
          ? null
          : requirePlotMoveBranchSnapshot(
              transition.after,
              `${key}.after`,
              command,
              projectId,
            );
      if (before === null && after === null) {
        throw new Error(
          `invalid args \`${key}\` for command \`${command}\`: before or after is required`,
        );
      }
      if (before !== null && after !== null && before.id !== after.id) {
        throw new Error(
          `invalid args \`${key}\` for command \`${command}\`: branch identity cannot change`,
        );
      }
      const id = String(before?.id ?? after?.id);
      if (ids.has(id)) {
        throw new Error(
          `invalid args \`branchTransitions\` for command \`${command}\`: duplicate ids`,
        );
      }
      ids.add(id);
    },
  );
  return payload;
}

/** Tauri の i64 引数の写像（非 number は deserialize 失敗と同等に扱う）。 */
function requireNumber(args: CommandArgs, key: string, cmd: string): number {
  const value = args[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a number`,
    );
  }
  return value;
}

function requireBoolean(args: CommandArgs, key: string, cmd: string): boolean {
  const value = args[key];
  if (typeof value !== "boolean") {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a boolean`,
    );
  }
  return value;
}

function requireArray(args: CommandArgs, key: string, cmd: string): unknown[] {
  const value = requirePresent(args, key, cmd);
  if (!Array.isArray(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected an array`,
    );
  }
  return value;
}

/**
 * `timelapse-internal/doc.step.coverage` is a Native-owned proof row. The
 * renderer-facing batch command must never be an authority for that row: a
 * forged proof can otherwise make the body writer skip its full snapshot.
 * Keep the ordinary batch shape deliberately compatible and only reject the
 * reserved pair here; the Native/Tauri implementations repeat this guard.
 */
function requirePublicTimelapseAppendEvents(
  args: CommandArgs,
  command: string,
): unknown[] {
  const events = requireArray(args, "events", command);
  for (const [index, event] of events.entries()) {
    if (typeof event !== "object" || event === null || Array.isArray(event)) {
      continue;
    }
    const row = event as CommandArgs;
    if (
      row.domain === "timelapse-internal" &&
      row.opType === "doc.step.coverage"
    ) {
      throw new Error(
        `TIMELAPSE_COVERAGE_RESERVED: invalid args \`events[${index}]\` for command \`${command}\`: Native-owned timelapse coverage is not accepted by the public append batch`,
      );
    }
  }
  return events;
}

function requireSemanticRerankerShadowRequest(args: CommandArgs): CommandArgs {
  const command = "semantic_reranker_shadow_score";
  const allowedRequestKeys = new Set([
    "requestId",
    "expectedWorkspacePath",
    "projectId",
    "auditPathId",
    "language",
    "userMessage",
    "sceneTail",
    "candidates",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowedRequestKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }

  const requestId = requireNonEmptyString(args, "requestId", command);
  if (requestId.length > 128) {
    throw new Error(
      `invalid args \`requestId\` for command \`${command}\`: too long`,
    );
  }
  const expectedWorkspacePath = requireNonEmptyString(
    args,
    "expectedWorkspacePath",
    command,
  );
  if (expectedWorkspacePath.length > 16_384) {
    throw new Error(
      `invalid args \`expectedWorkspacePath\` for command \`${command}\`: too long`,
    );
  }
  const projectId = requireNonEmptyString(args, "projectId", command);
  if (projectId.length > 512) {
    throw new Error(
      `invalid args \`projectId\` for command \`${command}\`: too long`,
    );
  }
  const auditPathId = requireString(args, "auditPathId", command);
  if (
    auditPathId !== "semantic_reranker" &&
    auditPathId !== "semantic_reranker_shadow"
  ) {
    throw new Error(
      `invalid args \`auditPathId\` for command \`${command}\`: unsupported path`,
    );
  }
  const language = requireString(args, "language", command);
  if (language !== "ja" && language !== "en") {
    throw new Error(
      `invalid args \`language\` for command \`${command}\`: expected ja or en`,
    );
  }
  const userMessage = requireString(args, "userMessage", command);
  const sceneTail = requireString(args, "sceneTail", command);
  if (userMessage.trim().length === 0 && sceneTail.trim().length === 0) {
    throw new Error(
      `invalid args \`userMessage\` for command \`${command}\`: query must not be empty`,
    );
  }
  if (userMessage.length > 100_000 || sceneTail.length > 10_000) {
    throw new Error(
      `invalid args for command \`${command}\`: query input is too large`,
    );
  }

  const candidates = requireArray(args, "candidates", command);
  if (candidates.length < 1 || candidates.length > 30) {
    throw new Error(
      `invalid args \`candidates\` for command \`${command}\`: expected 1..30 items`,
    );
  }
  const candidateIds = new Set<string>();
  for (const [index, value] of candidates.entries()) {
    const candidate = requireSceneBundleRecord(
      value,
      `candidates[${index}]`,
      command,
    );
    for (const key of Object.keys(candidate)) {
      if (key !== "candidateId" && key !== "text") {
        throw new Error(
          `invalid args \`candidates[${index}].${key}\` for command \`${command}\`: unknown field`,
        );
      }
    }
    const candidateId = requireNonEmptyString(
      candidate,
      "candidateId",
      command,
    );
    const text = requireNonEmptyString(candidate, "text", command);
    if (
      candidateId.length > 512 ||
      text.trim().length === 0 ||
      text.length > 100_000
    ) {
      throw new Error(
        `invalid args \`candidates[${index}]\` for command \`${command}\`: invalid candidate size`,
      );
    }
    if (candidateIds.has(candidateId)) {
      throw new Error(
        `invalid args \`candidates[${index}].candidateId\` for command \`${command}\`: duplicate`,
      );
    }
    candidateIds.add(candidateId);
  }
  return args;
}

function requireSceneBundleRecord(
  value: unknown,
  key: string,
  command: string,
): CommandArgs {
  return requireRecord({ [key]: value }, key, command);
}

function requireSceneBundleRange(
  value: CommandArgs,
  prefix: string,
  fromKey: string,
  toKey: string,
  command: string,
): void {
  const from = requireNumber(value, fromKey, command);
  const to = requireNumber(value, toKey, command);
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to < from
  ) {
    throw new Error(
      `invalid args \`${prefix}\` for command \`${command}\`: expected a non-negative ordered integer range`,
    );
  }
}

function requireNullableSceneBundleString(
  value: CommandArgs,
  key: string,
  command: string,
): void {
  const field = requirePresent(value, key, command);
  if (field !== null && typeof field !== "string") {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a string or null`,
    );
  }
}

function requireRemovedForeshadowMarks(
  payload: CommandArgs,
  command: string,
): void {
  if (payload.removedForeshadowMarks === undefined) return;
  const reject = (key: string, expected: string): never => {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected ${expected}`,
    );
  };
  if (
    command !== "save_scene_body_bundle" ||
    payload.origin !== "human" ||
    payload.includeSidecars !== true
  ) {
    reject("removedForeshadowMarks", "only on the author's own scene saves");
  }
  const removed = requireRecord(payload, "removedForeshadowMarks", command);
  requireExactKeys(removed, ["setupIds", "foreshadowIds"], command);
  for (const key of ["setupIds", "foreshadowIds"] as const) {
    const ids = requireArray(removed, key, command);
    if (
      ids.length > MAX_REMOVED_FORESHADOW_MARKS ||
      new Set(ids).size !== ids.length ||
      !ids.every(
        (id) =>
          typeof id === "string" &&
          id.length > 0 &&
          id.length <= MAX_REMOVED_FORESHADOW_ID_LENGTH,
      )
    ) {
      reject(
        `removedForeshadowMarks.${key}`,
        "a bounded list of distinct non-empty ids",
      );
    }
  }
}

function requireSceneBodyBundlePayload(
  payload: CommandArgs,
  command:
    | "save_scene_body_bundle"
    | "agent_apply_prose_stage"
    | "agent_revert_prose_stage",
): CommandArgs {
  for (const key of [
    "sceneId",
    "projectId",
    "requestId",
    "sessionId",
    "eventUid",
  ] as const) {
    if (requireString(payload, key, command).length === 0) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  }
  if (
    !new Set(["human", "ai-apply"]).has(
      requireString(payload, "origin", command),
    )
  ) {
    throw new Error(
      `invalid args \`origin\` for command \`${command}\`: expected human or ai-apply`,
    );
  }
  if (payload.timelapseSteps !== undefined) {
    const steps = requireArray(payload, "timelapseSteps", command);
    if (steps.length === 0) {
      throw new Error(
        `invalid args \`timelapseSteps\` for command \`${command}\`: expected a non-empty array`,
      );
    }
    steps.forEach((step, index) => {
      requireSceneBundleRecord(step, `timelapseSteps[${index}]`, command);
    });
  }
  requireBoolean(payload, "includeSidecars", command);
  requireRemovedForeshadowMarks(payload, command);
  requireNonEmptyString(payload, "updatedAt", command);
  if (payload.baseVersion !== undefined && payload.baseVersion !== null) {
    const baseVersion = requireNumber(payload, "baseVersion", command);
    if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
      throw new Error(
        `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
  } else if (payload.baseVersion === null) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${command}\`: expected a non-negative safe integer when present`,
    );
  }
  requireString(payload, "contentJson", command);
  requireTimelapseDocStepCoverage(payload, command);
  requireString(payload, "unplacedBeatsDoc", command);
  for (const key of ["charCount", "docContentSize"] as const) {
    const value = requireNumber(payload, key, command);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
  }
  for (const key of ["placedBeatPreview", "unplacedBeatPreview"]) {
    requireNullableSceneBundleString(payload, key, command);
  }

  requireArray(payload, "authorshipSpans", command).forEach((item, index) => {
    const prefix = `authorshipSpans[${index}]`;
    const span = requireSceneBundleRecord(item, prefix, command);
    requireSceneBundleRange(span, prefix, "fromPos", "toPos", command);
    const source = requireString(span, "source", command);
    if (!["human", "ai", "unknown"].includes(source)) {
      throw new Error(
        `invalid args \`${prefix}.source\` for command \`${command}\`: invalid authorship source`,
      );
    }
    for (const key of ["model", "timestamp", "chatMsgId", "traceId"]) {
      requireNullableSceneBundleString(span, key, command);
    }
  });
  const foreshadowBaseVersions = requireRecord(
    payload,
    "foreshadowBaseVersions",
    command,
  );
  for (const [foreshadowId, version] of Object.entries(
    foreshadowBaseVersions,
  )) {
    if (
      foreshadowId.length === 0 ||
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 0
    ) {
      throw new Error(
        `invalid args \`foreshadowBaseVersions.${foreshadowId}\` for command \`${command}\``,
      );
    }
  }
  requireArray(payload, "foreshadowSetups", command).forEach((item, index) => {
    const prefix = `foreshadowSetups[${index}]`;
    const setup = requireSceneBundleRecord(item, prefix, command);
    requireString(setup, "id", command);
    requireString(setup, "foreshadowId", command);
    if (
      setup.baseVersion != null &&
      requireSafeInteger(setup, "baseVersion", command) < 0
    ) {
      throw new Error(
        `invalid args \`${prefix}.baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
    requireSceneBundleRange(setup, prefix, "fromPos", "toPos", command);
  });
  requireArray(payload, "foreshadowPayoffs", command).forEach((item, index) => {
    const prefix = `foreshadowPayoffs[${index}]`;
    const payoff = requireSceneBundleRecord(item, prefix, command);
    requireString(payoff, "foreshadowId", command);
    if (
      payoff.baseVersion != null &&
      requireSafeInteger(payoff, "baseVersion", command) < 0
    ) {
      throw new Error(
        `invalid args \`${prefix}.baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
      );
    }
    requireSceneBundleRange(payoff, prefix, "fromPos", "toPos", command);
  });
  requireArray(payload, "annotationAnchors", command).forEach((item, index) => {
    const prefix = `annotationAnchors[${index}]`;
    const anchor = requireSceneBundleRecord(item, prefix, command);
    requireString(anchor, "id", command);
    requireString(anchor, "textSnapshot", command);
    requireSceneBundleRange(anchor, prefix, "rangeStart", "rangeEnd", command);
  });
  requireArray(payload, "beatMentions", command).forEach((item, index) => {
    const prefix = `beatMentions[${index}]`;
    const mention = requireSceneBundleRecord(item, prefix, command);
    requireString(mention, "beatId", command);
    requireString(mention, "codexId", command);
    const role = requireString(mention, "role", command);
    if (!["actor", "target", "mentioned"].includes(role)) {
      throw new Error(
        `invalid args \`${prefix}.role\` for command \`${command}\`: invalid mention role`,
      );
    }
  });
  requireArray(payload, "beatPovOverrides", command).forEach((item, index) => {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error(
        `invalid args \`beatPovOverrides[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  return payload;
}

function requireProseStageBodyPayload(
  args: CommandArgs,
  command: "agent_apply_prose_stage" | "agent_revert_prose_stage",
): CommandArgs {
  const payload = requireRecord(args, "payload", command);
  if (
    requireNonEmptyString(payload, "stagingId", command).trim().length === 0
  ) {
    throw new Error(
      `invalid args \`stagingId\` for command \`${command}\`: expected a non-empty string`,
    );
  }
  const body = requireSceneBodyBundlePayload(
    requireRecord(payload, "body", command),
    command,
  );
  requirePresent(body, "baseVersion", command);
  // 出どころは上の共通の検査が human／ai-apply に限る（作者の反映は human）。
  if (command === "agent_revert_prose_stage") {
    requireExactKeys(args, ["payload"], command);
    requireExactKeys(payload, ["stagingId", "body"], command);
    requireExactKeys(
      body,
      [
        "sceneId",
        "projectId",
        "requestId",
        "sessionId",
        "eventUid",
        "origin",
        "timelapseSteps",
        "timelapseDocStepCoverage",
        "includeSidecars",
        "baseVersion",
        "updatedAt",
        "contentJson",
        "charCount",
        "placedBeatPreview",
        "unplacedBeatsDoc",
        "unplacedBeatPreview",
        "authorshipSpans",
        "foreshadowSetups",
        "foreshadowPayoffs",
        "foreshadowBaseVersions",
        "annotationAnchors",
        "beatMentions",
        "beatPovOverrides",
        "docContentSize",
      ],
      command,
    );
    if (body.origin !== "human") {
      throw new Error(
        `invalid args \`origin\` for command \`${command}\`: expected human`,
      );
    }
  }
  return payload;
}

function requireRuntimePerformanceSeedArgs(args: CommandArgs): {
  ownerToken: string;
  payload: CommandArgs;
} {
  const command = "runtime_performance_seed";
  const ownerToken = requireNonEmptyString(args, "ownerToken", command);
  if (ownerToken.length > 200) {
    throw new Error(
      `invalid args \`ownerToken\` for command \`${command}\`: input limit exceeded`,
    );
  }
  const payload = requireRecord(args, "payload", command);
  requireNonEmptyString(payload, "fixtureId", command);
  requireNonEmptyString(payload, "projectId", command);
  requireRecord(payload, "mapBoard", command);
  requireRecord(payload, "projectSetting", command);
  const arrays = [
    ["treeNodes", 10_500],
    ["mapNodePositions", 2_200],
    ["mapEdges", 2_200],
    ["plotThreads", 200],
    ["plotThreadSceneLinks", 6_000],
    ["events", 5_500],
    ["eventRelations", 1_100],
    ["chatMessages", 5_500],
  ] as const;
  let totalRows = 2;
  for (const [key, limit] of arrays) {
    const rows = requireArray(payload, key, command);
    if (rows.length > limit || (key === "treeNodes" && rows.length === 0)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: input limit exceeded`,
      );
    }
    totalRows += rows.length;
  }
  const chatSession = requirePresent(payload, "chatSession", command);
  if (
    chatSession !== null &&
    (typeof chatSession !== "object" || Array.isArray(chatSession))
  ) {
    throw new Error(
      `invalid args \`chatSession\` for command \`${command}\`: expected an object or null`,
    );
  }
  totalRows += Number(chatSession !== null);
  if (totalRows > 25_000) {
    throw new Error(
      `invalid args \`payload\` for command \`${command}\`: total input limit exceeded`,
    );
  }
  return { ownerToken, payload };
}

const RENDERER_CHRONICLE_AUTHORITY_ROUTES = [
  "human-direct",
  "import-apply",
  "history-replay",
  "restore-or-migration",
] as const;

/** Agent and renderer Chronicle writers carry project, session, and retry identity. */
function requireAgentChroniclePayload(
  args: CommandArgs,
  cmd: string,
  allowedRoutes: readonly string[] = ["interactive-agent-command"],
): CommandArgs {
  const rawPayload = requireRecord(args, "payload", cmd);
  const payload = Object.hasOwn(rawPayload, "authorityRoute")
    ? requireCanonicalWriterIdentity(args, cmd, allowedRoutes)
    : rawPayload;
  requireNonEmptyString(payload, "requestId", cmd);
  requireNonEmptyString(payload, "projectId", cmd);
  requireNonEmptyString(payload, "sessionId", cmd);
  return payload;
}

function requireAgentSceneEventLinkPayload(
  args: CommandArgs,
  cmd: string,
): CommandArgs {
  const payload = requireAgentChroniclePayload(args, cmd);
  if (
    Object.hasOwn(payload, "kind") &&
    payload.kind !== "draw" &&
    payload.kind !== "touch" &&
    payload.kind !== "unclassified"
  ) {
    throw new Error(`invalid args \`kind\` for command \`${cmd}\``);
  }
  return payload;
}

/** Event aggregate mutations also carry the loaded OCC token. */
function requireEventMutationPayload(
  args: CommandArgs,
  cmd: string,
  allowedRoutes: readonly string[] = ["interactive-agent-command"],
): CommandArgs {
  const payload = requireAgentChroniclePayload(args, cmd, allowedRoutes);
  const baseVersion = requireNumber(payload, "baseVersion", cmd);
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
    throw new Error(
      `invalid args \`baseVersion\` for command \`${cmd}\`: expected a non-negative safe integer`,
    );
  }
  return payload;
}

/**
 * 作者の開示の場面は、作者の画面（event_update の human-direct）だけが書ける。
 * 作成や AI の更新の payload にこの鍵が来たら、値（null・空文字を含む）によらず拒む。
 */
function assertNoAuthorRevealKey(payload: CommandArgs, cmd: string): void {
  if (Object.hasOwn(payload, "authorRevealSceneId")) {
    throw new Error(
      `invalid args \`authorRevealSceneId\` for command \`${cmd}\`: only the author's screen can set it`,
    );
  }
}

function requireNarrativeCommitReplayPayload(
  args: CommandArgs,
  cmd: string,
): CommandArgs {
  const payload = requireRecord(args, "payload", cmd);
  requireNonEmptyString(payload, "projectId", cmd);
  requireNonEmptyString(payload, "sessionId", cmd);
  requireNonEmptyString(payload, "commitId", cmd);
  requireNonEmptyString(payload, "requestId", cmd);
  return payload;
}

const MAX_SCENE_EVENT_LINK_BATCH_SIZE = 10_000;

function requireSceneEventLinkBatchPayload(
  args: CommandArgs,
  command = "agent_scene_event_link_batch",
  allowedRoutes: readonly string[] = ["interactive-agent-command"],
): CommandArgs {
  const rawPayload = requireRecord(args, "payload", command);
  const payload = Object.hasOwn(rawPayload, "authorityRoute")
    ? requireCanonicalWriterIdentity(args, command, allowedRoutes)
    : rawPayload;
  requireNonEmptyString(payload, "requestId", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "sessionId", command);
  requireNonEmptyString(payload, "eventId", command);
  if (Object.hasOwn(payload, "surface")) {
    requireNonEmptyString(payload, "surface", command);
  }
  const sceneIds = requireArray(payload, "sceneIds", command);
  if (
    sceneIds.length === 0 ||
    sceneIds.length > MAX_SCENE_EVENT_LINK_BATCH_SIZE
  ) {
    throw new Error(
      `invalid args \`sceneIds\` for command \`${command}\`: expected 1-${MAX_SCENE_EVENT_LINK_BATCH_SIZE} scene ids`,
    );
  }
  sceneIds.forEach((sceneId, index) => {
    if (typeof sceneId !== "string" || sceneId.length === 0) {
      throw new Error(
        `invalid args \`sceneIds[${index}]\` for command \`${command}\`: expected a non-empty string`,
      );
    }
  });
  return payload;
}

const MAX_CHRONICLE_BULK_PAYLOAD_BYTES = 8 * 1024 * 1024;

function requireChronicleBulkPayload(
  args: CommandArgs,
  command = "agent_chronicle_bulk_mutate",
  allowedRoutes: readonly string[] = ["interactive-agent-command"],
): CommandArgs {
  const rawPayload = requireRecord(args, "payload", command);
  const payload = Object.hasOwn(rawPayload, "authorityRoute")
    ? requireCanonicalWriterIdentity(args, command, allowedRoutes)
    : rawPayload;
  requireNonEmptyString(payload, "requestId", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "sessionId", command);
  if (Object.hasOwn(payload, "surface")) {
    requireNonEmptyString(payload, "surface", command);
  }
  const operations = requireArray(payload, "operations", command);
  if (operations.length === 0) {
    throw new Error(
      `invalid args \`operations\` for command \`${command}\`: expected at least one operation`,
    );
  }
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload)).length;
  if (payloadBytes > MAX_CHRONICLE_BULK_PAYLOAD_BYTES) {
    throw new Error(
      `invalid args \`payload\` for command \`${command}\`: encoded payload exceeds 8 MiB`,
    );
  }
  const targets = new Set<string>();
  const granularities = new Set([
    "none",
    "season",
    "year",
    "month",
    "day",
    "time",
  ]);
  const requireNullableSafeInteger = (
    operation: CommandArgs,
    field: string,
    key: string,
    minute: boolean,
  ): number | null => {
    const value = requirePresent(operation, field, command);
    if (
      value !== null &&
      (typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        (minute && (value < 0 || value >= 1440)))
    ) {
      throw new Error(
        `invalid args \`${key}.${field}\` for command \`${command}\`: expected ${
          minute
            ? "null or an integer from 0 to 1439"
            : "null or a safe integer"
        }`,
      );
    }
    return value as number | null;
  };
  const requireAbsoluteDate = (operation: CommandArgs, key: string): void => {
    const startTime = requireNumber(operation, "startTime", command);
    if (!Number.isSafeInteger(startTime)) {
      throw new Error(
        `invalid args \`${key}.startTime\` for command \`${command}\`: expected a safe integer`,
      );
    }
    const startMinute = requireNullableSafeInteger(
      operation,
      "startMinute",
      key,
      true,
    );
    const endTime = requireNullableSafeInteger(
      operation,
      "endTime",
      key,
      false,
    );
    const endMinute = requireNullableSafeInteger(
      operation,
      "endMinute",
      key,
      true,
    );
    const startGranularity = requireString(
      operation,
      "startGranularity",
      command,
    );
    const endGranularity = requireString(operation, "endGranularity", command);
    if (
      !granularities.has(startGranularity) ||
      !granularities.has(endGranularity) ||
      startGranularity === "none" ||
      (startGranularity === "time"
        ? startMinute === null
        : startMinute !== null) ||
      (endGranularity === "none"
        ? endTime !== null || endMinute !== null
        : endTime === null ||
          (endGranularity === "time" ? endMinute === null : endMinute !== null))
    ) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a canonical absolute Chronicle date`,
      );
    }
  };
  operations.forEach((value, index) => {
    const key = `operations[${index}]`;
    const operation = requireSceneBundleRecord(value, key, command);
    const kind = requireString(operation, "kind", command);
    let target: string;
    if (
      kind === "eventDelete" ||
      kind === "eventClearDate" ||
      kind === "eventSetLane" ||
      kind === "eventSetDate"
    ) {
      const eventId = requireNonEmptyString(operation, "eventId", command);
      const baseVersion = requireNumber(operation, "baseVersion", command);
      if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
        throw new Error(
          `invalid args \`${key}.baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
        );
      }
      if (kind === "eventSetLane") {
        for (const field of ["primaryCodexId", "laneGroup"] as const) {
          const laneValue = requirePresent(operation, field, command);
          if (
            laneValue !== null &&
            (typeof laneValue !== "string" || laneValue.length === 0)
          ) {
            throw new Error(
              `invalid args \`${key}.${field}\` for command \`${command}\`: expected null or a non-empty string`,
            );
          }
        }
      } else if (kind === "eventSetDate") {
        requireAbsoluteDate(operation, key);
      }
      target = `event:${eventId}`;
    } else if (
      kind === "sceneClearDate" ||
      kind === "sceneSetPov" ||
      kind === "sceneSetDate"
    ) {
      const sceneId = requireNonEmptyString(operation, "sceneId", command);
      requireNonEmptyString(operation, "baseUpdatedAt", command);
      if (kind === "sceneSetPov") {
        const pov = requirePresent(operation, "povCharacterId", command);
        if (pov !== null && (typeof pov !== "string" || pov.length === 0)) {
          throw new Error(
            `invalid args \`${key}.povCharacterId\` for command \`${command}\`: expected null or a non-empty string`,
          );
        }
      } else if (kind === "sceneSetDate") {
        requireAbsoluteDate(operation, key);
      }
      target = `scene:${sceneId}`;
    } else {
      throw new Error(
        `invalid args \`${key}.kind\` for command \`${command}\`: unsupported operation`,
      );
    }
    if (targets.has(target)) {
      throw new Error(
        `invalid args \`operations\` for command \`${command}\`: duplicate target ${target}`,
      );
    }
    targets.add(target);
  });
  return payload;
}

function requireUndoJournalPayload(args: CommandArgs): CommandArgs {
  const command = "agent_apply_undo_journal";
  const payload = requireRecord(args, "payload", command);
  requireNonEmptyString(payload, "requestId", command);
  requireNonEmptyString(payload, "projectId", command);
  requireNonEmptyString(payload, "sessionId", command);
  requireNonEmptyString(payload, "journalId", command);
  const direction = requireString(payload, "direction", command);
  if (direction !== "undo" && direction !== "redo") {
    throw new Error(
      `invalid args \`direction\` for command \`${command}\`: expected "undo" or "redo"`,
    );
  }
  if (requireString(payload, "authorityRoute", command) !== "history-replay") {
    throw new Error(
      `invalid authority route for command \`${command}\`: undo/redo requires history-replay`,
    );
  }
  if (requireString(payload, "origin", command) !== direction) {
    throw new Error(
      `invalid authority origin for command \`${command}\`: must match direction`,
    );
  }
  if (requireString(payload, "caller", command) !== "undo-redo-command") {
    throw new Error(
      `invalid authority caller for command \`${command}\`: expected undo-redo-command`,
    );
  }
  const controls = requireArray(payload, "controls", command);
  for (const control of [
    "original-transaction",
    "journal-lineage",
    "typed-writer",
    "occ",
    "change-event",
    "change-feed",
  ]) {
    if (!controls.includes(control)) {
      throw new Error(
        `invalid authority controls for command \`${command}\`: missing ${control}`,
      );
    }
  }
  return checkedLinkRequest(payload, command);
}

/** Tauri の usize を napi の u32 へ安全に写像する（必須引数）。 */
function requireUnsignedInteger(
  args: CommandArgs,
  key: string,
  cmd: string,
): number {
  const value = args[key];
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0xffff_ffff
  ) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected an unsigned integer`,
    );
  }
  return value;
}

/** Optional provider output limit. Present values must fit the native u32 and
 * be strictly positive; zero would create an unusable request body. */
function validateOptionalPositiveU32(
  args: CommandArgs,
  key: string,
  cmd: string,
): void {
  const value = args[key];
  if (value === undefined || value === null) return;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > 0xffff_ffff
  ) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a positive u32`,
    );
  }
}

const SQLITE_U64_MAX_DECIMAL = "18446744073709551615";

function isCanonicalU64Decimal(value: unknown): value is string {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    return false;
  }
  return (
    value.length < SQLITE_U64_MAX_DECIMAL.length ||
    (value.length === SQLITE_U64_MAX_DECIMAL.length &&
      value <= SQLITE_U64_MAX_DECIMAL)
  );
}

/** Validate the post-effect SQLite revision guard without changing nested keys. */
function validateOptionalSqliteSourceGuard(
  args: CommandArgs,
  cmd: string,
): void {
  const value = args.source_guard;
  if (value === undefined) {
    if (args.effect_type === "impact_review") {
      throw new Error(
        `invalid args \`source_guard\` for command \`${cmd}\`: required for impact_review`,
      );
    }
    return;
  }
  if (
    args.effect_type !== "impact_review" &&
    args.effect_type !== "consistency"
  ) {
    throw new Error(
      `invalid args \`source_guard\` for command \`${cmd}\`: only impact_review or consistency may use a source guard`,
    );
  }
  const guard = requireRecord(args, "source_guard", cmd);
  const allowedKeys = new Set(["kind", "expected_lineage", "expected_seq"]);
  if (Object.keys(guard).some((key) => !allowedKeys.has(key))) {
    throw new Error(
      `invalid args \`source_guard\` for command \`${cmd}\`: unexpected key`,
    );
  }
  if (guard.kind !== "sqlite_write_clock_v1") {
    throw new Error(
      `invalid args \`source_guard.kind\` for command \`${cmd}\`: expected sqlite_write_clock_v1`,
    );
  }
  if (
    typeof guard.expected_lineage !== "string" ||
    !/^[0-9a-f]{32}$/.test(guard.expected_lineage)
  ) {
    throw new Error(
      `invalid args \`source_guard.expected_lineage\` for command \`${cmd}\`: expected 32 lowercase hex characters`,
    );
  }
  if (!isCanonicalU64Decimal(guard.expected_seq)) {
    throw new Error(
      `invalid args \`source_guard.expected_seq\` for command \`${cmd}\`: expected a canonical u64 decimal string`,
    );
  }
}

/** Tauri の Option<i64> 引数の写像（欠落 / null / undefined は None）。 */
function optionalNumber(
  args: CommandArgs,
  key: string,
  cmd: string,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a number or null`,
    );
  }
  return value;
}

/** Tauri の Option<usize> を napi の Option<u32> へ安全に写像する。 */
function optionalUnsignedInteger(
  args: CommandArgs,
  key: string,
  cmd: string,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0xffff_ffff
  ) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected an unsigned integer or null`,
    );
  }
  return value;
}

const ENTITY_SEED_NORMALIZER_VERSION = "gdx-canonical-text/1";
const MAX_ENTITY_SEED_SOURCES = 900;
const MAX_ENTITY_SEED_OPAQUE_REF_BYTES = 1024;
const MAX_ENTITY_SEED_REQUEST_BYTES = 8 * 1024 * 1024;
const MAX_ENTITY_SEED_RESPONSE_BYTES = 8 * 1024 * 1024;

function hasLoneUtf16Surrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function requireExactEntitySeedKeys(
  value: CommandArgs,
  allowedKeys: readonly string[],
  path: string,
  command: string,
): void {
  const allowed = new Set(allowedKeys);
  const actual = Object.keys(value);
  if (
    actual.length !== allowedKeys.length ||
    actual.some((key) => !allowed.has(key))
  ) {
    throw new Error(
      `invalid args \`${path}\` for command \`${command}\`: expected exact fields ${allowedKeys.join(", ")}`,
    );
  }
}

function requireEntitySeedRecord(
  value: unknown,
  path: string,
  command: string,
): CommandArgs {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `invalid args \`${path}\` for command \`${command}\`: expected an object`,
    );
  }
  return value as CommandArgs;
}

function requireEntitySeedOpaqueRef(
  value: CommandArgs,
  key: "sourceRef" | "documentRef",
  path: string,
  command: string,
): string {
  const ref = requireString(value, key, command);
  if (
    ref.length === 0 ||
    hasLoneUtf16Surrogate(ref) ||
    /\p{Cc}/u.test(ref) ||
    new TextEncoder().encode(ref).length > MAX_ENTITY_SEED_OPAQUE_REF_BYTES
  ) {
    throw new Error(
      `invalid args \`${path}.${key}\` for command \`${command}\`: expected a non-empty opaque reference of at most ${MAX_ENTITY_SEED_OPAQUE_REF_BYTES} UTF-8 bytes`,
    );
  }
  return ref;
}

function entitySeedRequestFromArgs(args: CommandArgs): CommandArgs {
  // The renderer facade sends the request fields directly. The nested form is
  // retained for the initial command-contract caller; both forms are exact.
  if (Object.keys(args).length === 1 && Object.hasOwn(args, "request")) {
    return requireEntitySeedRecord(
      requirePresent(args, "request", "extract_codex_entity_seeds"),
      "request",
      "extract_codex_entity_seeds",
    );
  }
  return args;
}

function requireExtractCodexEntitySeedsRequest(
  args: CommandArgs,
): ExtractCodexEntitySeedsRequestV1 {
  const command = "extract_codex_entity_seeds";
  const request = entitySeedRequestFromArgs(args);
  requireExactEntitySeedKeys(
    request,
    [
      "schemaVersion",
      "normalizerVersion",
      "language",
      "minimumOccurrenceCount",
      "sources",
    ],
    "request",
    command,
  );

  if (requirePresent(request, "schemaVersion", command) !== 1) {
    throw new Error(
      `invalid args \`schemaVersion\` for command \`${command}\`: expected 1`,
    );
  }
  if (
    requireString(request, "normalizerVersion", command) !==
    ENTITY_SEED_NORMALIZER_VERSION
  ) {
    throw new Error(
      `invalid args \`normalizerVersion\` for command \`${command}\`: unsupported canonical normalizer`,
    );
  }
  const language = requireNonEmptyString(request, "language", command);
  if (
    hasLoneUtf16Surrogate(language) ||
    /\p{Cc}/u.test(language) ||
    new TextEncoder().encode(language).length > 64
  ) {
    throw new Error(
      `invalid args \`language\` for command \`${command}\`: expected at most 64 UTF-8 bytes without control characters`,
    );
  }
  const minimumOccurrenceCount = requireNumber(
    request,
    "minimumOccurrenceCount",
    command,
  );
  if (
    !Number.isSafeInteger(minimumOccurrenceCount) ||
    minimumOccurrenceCount < 1 ||
    minimumOccurrenceCount > 0xffff_ffff
  ) {
    throw new Error(
      `invalid args \`minimumOccurrenceCount\` for command \`${command}\`: expected a positive u32 integer`,
    );
  }

  const sources = requireArray(request, "sources", command);
  if (sources.length > MAX_ENTITY_SEED_SOURCES) {
    throw new Error(
      `invalid args \`sources\` for command \`${command}\`: expected at most ${MAX_ENTITY_SEED_SOURCES} sources`,
    );
  }
  const sourceRefs = new Set<string>();
  for (const [index, candidate] of sources.entries()) {
    const path = `sources[${index}]`;
    const source = requireEntitySeedRecord(candidate, path, command);
    requireExactEntitySeedKeys(
      source,
      ["sourceRef", "documentRef", "documentRange", "text"],
      path,
      command,
    );
    const sourceRef = requireEntitySeedOpaqueRef(
      source,
      "sourceRef",
      path,
      command,
    );
    requireEntitySeedOpaqueRef(source, "documentRef", path, command);
    if (sourceRefs.has(sourceRef)) {
      throw new Error(
        `invalid args \`${path}.sourceRef\` for command \`${command}\`: duplicate source reference`,
      );
    }
    sourceRefs.add(sourceRef);

    const rangePath = `${path}.documentRange`;
    const range = requireEntitySeedRecord(
      requirePresent(source, "documentRange", command),
      rangePath,
      command,
    );
    requireExactEntitySeedKeys(range, ["start", "end"], rangePath, command);
    const start = requireNumber(range, "start", command);
    const end = requireNumber(range, "end", command);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > 0xffff_ffff
    ) {
      throw new Error(
        `invalid args \`${rangePath}\` for command \`${command}\`: expected a non-negative safe CanonicalRange`,
      );
    }

    const text = requireString(source, "text", command);
    if (hasLoneUtf16Surrogate(text)) {
      throw new Error(
        `invalid args \`${path}.text\` for command \`${command}\`: invalid UTF-16`,
      );
    }
    if (end - start !== text.length) {
      throw new Error(
        `invalid args \`${rangePath}\` for command \`${command}\`: range width must equal text UTF-16 length`,
      );
    }
  }

  const encodedRequest = new TextEncoder().encode(JSON.stringify(request));
  if (encodedRequest.length > MAX_ENTITY_SEED_REQUEST_BYTES) {
    throw new Error(
      `invalid args \`request\` for command \`${command}\`: encoded payload exceeds 8 MiB`,
    );
  }
  return request as unknown as ExtractCodexEntitySeedsRequestV1;
}

/** Tauri の Option<String> 引数の写像（欠落 / null は None。文字列以外は拒否）。 */
function optionalString(
  args: CommandArgs,
  key: string,
  cmd: string,
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a string or null`,
    );
  }
  return value;
}

/** Turn-start Agent protocol snapshot. Only the two resolved values are valid. */
function validateOptionalResolvedToolProtocol(
  args: CommandArgs,
  key: string,
  cmd: string,
): void {
  const value = optionalString(args, key, cmd);
  if (value === undefined) return;
  if (value !== "native" && value !== "hermes") {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected native, hermes, or null`,
    );
  }
}

function requireNativeAiAuditContext(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const context = requireRecord(args, "auditContext", command);
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "operationId",
    "executionId",
    "parentExecutionId",
    "pathId",
  ]);
  if (
    Object.keys(context).length !== allowedKeys.size ||
    Object.keys(context).some((key) => !allowedKeys.has(key))
  ) {
    throw new Error(
      `invalid args \`auditContext\` for command \`${command}\`: expected the exact native AI audit correlation fields`,
    );
  }
  for (const key of [
    "expectedWorkspacePath",
    "operationId",
    "executionId",
    "pathId",
  ]) {
    const value = context[key];
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value !== value.trim()
    ) {
      throw new Error(
        `invalid args \`auditContext.${key}\` for command \`${command}\`: expected a non-empty trimmed string`,
      );
    }
  }
  for (const key of ["projectId", "parentExecutionId"] as const) {
    if (!Object.prototype.hasOwnProperty.call(context, key)) {
      throw new Error(
        `invalid args \`auditContext.${key}\` for command \`${command}\`: missing required key`,
      );
    }
    const value = context[key];
    if (
      value !== null &&
      (typeof value !== "string" ||
        value.trim().length === 0 ||
        value !== value.trim())
    ) {
      throw new Error(
        `invalid args \`auditContext.${key}\` for command \`${command}\`: expected a non-empty trimmed string or null`,
      );
    }
  }
  return context;
}

function requireNativeAiStreamCorrelation(
  args: CommandArgs,
  command: string,
): string {
  const context = requireNativeAiAuditContext(args, command);
  const streamId = requireNonEmptyString(args, "streamId", command);
  if (streamId !== streamId.trim()) {
    throw new Error(
      `invalid args \`streamId\` for command \`${command}\`: expected a trimmed string`,
    );
  }
  if (streamId !== context.executionId) {
    throw new Error(
      `invalid args \`streamId\` for command \`${command}\`: must equal auditContext.executionId`,
    );
  }
  return streamId;
}

function cliAuditPreconditionError(reason: string): Error {
  return new Error(`${AI_AUDIT_DISPATCH_PRECONDITION_FAILED_MARKER} ${reason}`);
}

interface CliDispatchRequestDigestInput {
  cli: string;
  model: string | null;
  prompt: string;
}

function cliDispatchRequestDigestInput(
  args: CommandArgs,
): CliDispatchRequestDigestInput {
  const payload = args.payload;
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    throw cliAuditPreconditionError("CLI payload is not an object");
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.cli !== "string" || record.cli.trim() !== record.cli) {
    throw cliAuditPreconditionError("CLI payload.cli is invalid");
  }
  if (typeof record.prompt !== "string") {
    throw cliAuditPreconditionError("CLI payload.prompt is invalid");
  }
  const model = record.model;
  if (
    model !== undefined &&
    model !== null &&
    model !== "" &&
    typeof model !== "string"
  ) {
    throw cliAuditPreconditionError("CLI payload.model is invalid");
  }
  return {
    cli: record.cli,
    model: typeof model === "string" && model.length > 0 ? model : null,
    prompt: record.prompt,
  };
}

async function sha256HexUtf8(value: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw cliAuditPreconditionError("Web Crypto SHA-256 is unavailable");
  }
  const digest = await subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function cliDispatchRequestSha256(args: CommandArgs): Promise<string> {
  const input = cliDispatchRequestDigestInput(args);
  return sha256HexUtf8(JSON.stringify(input));
}

/**
 * Main-side guard for the CLI shell command. The generic preload invoke path
 * must not be able to spawn a subprocess by supplying only a stream id and a
 * prompt. The native backend validates the pinned workspace, exact lifecycle,
 * prepared-request digest, and one-shot claim in one SQLite transaction before
 * the shell handler is allowed to resolve or spawn a binary.
 */
async function assertCliAiAuditDispatchPrecondition(
  args: CommandArgs,
  backend: NapiBackendLike | null,
): Promise<void> {
  const command = "send_cli_chat_stream";
  const context = requireNativeAiAuditContext(args, command);
  requireNativeAiStreamCorrelation(args, command);
  if (!backend) {
    throw cliAuditPreconditionError("native audit backend is unavailable");
  }

  const expectedWorkspacePath = context.expectedWorkspacePath as string;
  const projectId = context.projectId as string | null;
  const operationId = context.operationId as string;
  const executionId = context.executionId as string;
  const parentExecutionId = context.parentExecutionId as string | null;
  const pathId = context.pathId as string;
  if (typeof backend.aiAuditClaimCliDispatch !== "function") {
    throw cliAuditPreconditionError("native CLI dispatch claim is unavailable");
  }
  const expectedRequestSha256 = await cliDispatchRequestSha256(args);
  await backend.aiAuditClaimCliDispatch(
    expectedWorkspacePath,
    projectId,
    executionId,
    operationId,
    parentExecutionId,
    pathId,
    expectedRequestSha256,
  );
}

function requireStreamId(args: CommandArgs, command: string): string {
  const streamId = requireNonEmptyString(args, "streamId", command);
  if (streamId !== streamId.trim()) {
    throw new Error(
      `invalid args \`streamId\` for command \`${command}\`: expected a trimmed string`,
    );
  }
  return streamId;
}

/** FE生成のrun discriminator。空値/過長値をイベントpayloadへ持ち込ませない。 */
function optionalOpaqueRunId(
  args: CommandArgs,
  key: string,
  cmd: string,
): string | undefined {
  const value = optionalString(args, key, cmd);
  if (value === undefined) return undefined;
  // Rust/Tauri側の `chars().count()` と揃え、astral characterをUTF-16の2単位で
  // 数えない（emoji 256 code pointは受理、257は拒否）。
  const codePointLength = Array.from(value).length;
  if (codePointLength < 1 || codePointLength > 256) {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected 1..256 characters or null`,
    );
  }
  return value;
}

/** Tauri の Option<bool>（欠落 / null / undefined は None）。 */
function optionalBoolean(
  args: CommandArgs,
  key: string,
  cmd: string,
): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a boolean or null`,
    );
  }
  return value;
}

/** Tauri の Option<String> を napi へ渡す際、明示 null を失わない写像。 */
function nullableString(
  args: CommandArgs,
  key: string,
  cmd: string,
): string | null | undefined {
  const value = args[key];
  if (value === undefined || value === null) return value;
  if (typeof value !== "string") {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a string or null`,
    );
  }
  return value;
}

/** napi は JSON 文字列を返す（Tauri ワイヤと同形にするため parse して返す）。 */
function parseWire(json: string): unknown {
  return JSON.parse(json) as unknown;
}

/**
 * `save_global_settings` は GlobalSettings 全体の read-modify-write で、UI の設定変更も agent の
 * 「設定変更の提案」の適用も同じ経路を通る。agent に変更を提案させてよい 15 キー
 * （`agentSettingCatalog`）は、保存済みの値から**変わったもの**だけを、UI と同じ範囲・step・型で
 * 再検証する。変わっていない値は見ない（旧版の範囲外の値や移行値が 1 つあっても、他の設定の保存を
 * 妨げない）。font は main に選択肢が無いので、制御文字・200 字超でないかだけを見る。
 */
async function assertAgentSettingChangesValid(
  b: NapiBackendLike,
  settings: unknown,
): Promise<void> {
  const incoming =
    typeof settings === "object" && settings !== null
      ? (settings as { userPreferences?: unknown }).userPreferences
      : undefined;
  if (!containsAgentSettingKey(incoming)) return;
  const current = parseWire(await b.getGlobalSettings()) as {
    userPreferences?: unknown;
  } | null;
  const invalid = findInvalidAgentSettingChanges(
    incoming,
    current?.userPreferences,
  );
  if (invalid.length > 0) {
    throw new Error(
      `invalid settings for \`save_global_settings\`: ${invalid
        .map((entry) => `${entry.key}: ${entry.message}`)
        .join("; ")}`,
    );
  }
}

/**
 * `reply_to_annotation` commits a local DB row, but Native's read-back row
 * contains the reply body and other annotation plaintext.  Keep the local
 * mutation usable while returning only the opaque generated id over IPC.
 */
function parseOpaqueReplyToAnnotation(json: string): unknown {
  const value = parseWire(json);
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).id === "string" &&
    (value as Record<string, string>).id.trim() ===
      (value as Record<string, string>).id &&
    (value as Record<string, string>).id.length > 0
  ) {
    return { id: (value as Record<string, string>).id };
  }
  throw new Error("reply_to_annotation returned no opaque id");
}

function parseEntitySeedWire(json: string): unknown {
  if (
    json.length > MAX_ENTITY_SEED_RESPONSE_BYTES ||
    new TextEncoder().encode(json).length > MAX_ENTITY_SEED_RESPONSE_BYTES
  ) {
    throw new Error("entity seed response exceeds the 8 MiB wire budget");
  }
  return parseWire(json);
}

/** native mutationは既にcommit済みなので、window配信失敗でinvokeを失敗へ反転しない。 */
function broadcastBestEffort(
  deps: DispatchDeps,
  channel: string,
  payload: unknown,
): void {
  try {
    deps.broadcast?.(channel, payload);
  } catch {
    // Do not send thrown values to the production console: they may contain
    // payload fragments, SQL params, or a stack with workspace paths.
    console.warn(`[ipc] ${channel} broadcast failed`);
  }
}

/** validate失敗も「検証を試みた」事実なので、現在stateを全窓へ同期する。 */
async function broadcastCurrentLicenseStateBestEffort(
  backend: NapiBackendLike,
  deps: DispatchDeps,
): Promise<void> {
  if (!deps.broadcast) return;
  try {
    const state = parseWire(
      await requireNapiMethod(
        backend,
        backend.getLicenseState,
        "getLicenseState",
      )(),
    );
    broadcastBestEffort(deps, "license:state_changed", state);
  } catch {
    console.warn("[ipc] failed to read license state after revalidate error");
  }
}

export interface NapiCommandSpec {
  /**
   * FE 引数（Tauri 命名 = camelCase キー）→ Backend メソッド呼び出しへの
   * 明示写像。JSON 文字列返りは parse 済みオブジェクトにして Tauri の
   * invoke 返り値と同形にする。
   *
   * `deps` は AI チャット等がキー解決（secrets）を必要とするため渡す。大半の
   * コマンドは backend / args のみで完結し `deps` を使わない。
   */
  run(
    backend: NapiBackendLike,
    args: CommandArgs,
    deps: DispatchDeps,
  ): Promise<unknown>;
}

/**
 * The query bound of `chat_agent_ir_select` in UTF-16 code units, the unit of
 * the contract (§3.2), Related Scenes and `string.length`. Native checks it
 * again and is the authority (DR-CHATIR-S1-14).
 */
export const CHAT_AGENT_IR_QUERY_UTF16_MAX = 500;

/**
 * The Chronicle event IDs one `chat_agent_ir_select` request carries as
 * candidates (S1-A2): at most 30 (the year table's own over-fetch bound), each
 * 1 to 200 UTF-16 code units, none twice. Native checks the same and is the
 * authority; `chatAgentIrWire.ts` holds the same values for the renderer.
 */
export const CHAT_AGENT_IR_CHRONICLE_IDS_MAX = 30;
export const CHAT_AGENT_IR_CHRONICLE_ID_UTF16_MAX = 200;

function requireChatAgentIrSelectRequest(args: CommandArgs) {
  const command = "chat_agent_ir_select";
  requireExactKeys(
    args,
    [
      "query",
      "projectId",
      "expectedWorkspacePath",
      "currentSceneId",
      "chronicleEventIds",
    ],
    command,
  );
  const query = requireNonEmptyString(args, "query", command);
  if (
    query.trim().length === 0 ||
    query.length > CHAT_AGENT_IR_QUERY_UTF16_MAX
  ) {
    throw new Error(
      `IPC_INVALID_REQUEST: ${command} query is empty or exceeds ${CHAT_AGENT_IR_QUERY_UTF16_MAX} UTF-16 code units`,
    );
  }
  // The key is required: a missing key is not "no candidate" (an empty array is).
  const chronicleEventIds = args.chronicleEventIds;
  // A hole (`[, "a"]`) is refused: `every` skips it, `Object.keys` does not.
  // An ID of only white space is refused with U+0085 included: Native's Rust
  // `trim` counts it as white space, JS `trim` does not (the stricter side).
  if (
    !Array.isArray(chronicleEventIds) ||
    chronicleEventIds.length !== Object.keys(chronicleEventIds).length ||
    chronicleEventIds.length > CHAT_AGENT_IR_CHRONICLE_IDS_MAX ||
    !chronicleEventIds.every(
      (id) =>
        typeof id === "string" &&
        !/^[\s\u0085]*$/u.test(id) &&
        id.length <= CHAT_AGENT_IR_CHRONICLE_ID_UTF16_MAX,
    ) ||
    new Set(chronicleEventIds).size !== chronicleEventIds.length
  ) {
    throw new Error(
      `IPC_INVALID_REQUEST: ${command} chronicleEventIds is not up to ${CHAT_AGENT_IR_CHRONICLE_IDS_MAX} distinct IDs of 1 to ${CHAT_AGENT_IR_CHRONICLE_ID_UTF16_MAX} UTF-16 code units`,
    );
  }
  return {
    query,
    projectId: requireNonEmptyString(args, "projectId", command),
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    currentSceneId: requireNonEmptyString(args, "currentSceneId", command),
    chronicleEventIds: [...(chronicleEventIds as readonly string[])],
  };
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isDeletedCodexPhase(value: unknown): value is DeletedCodexPhase {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const row = value as Partial<DeletedCodexPhase>;
  return (
    typeof row.id === "string" &&
    typeof row.entryId === "string" &&
    isNullableString(row.anchorNodeId) &&
    typeof row.label === "string" &&
    isNullableString(row.summaryOverride) &&
    isNullableString(row.contentOverride) &&
    isNullableString(row.contextModeOverride) &&
    typeof row.createdAt === "string" &&
    typeof row.updatedAt === "string" &&
    Number.isSafeInteger(row.version) &&
    Array.isArray(row.detailOverrides) &&
    row.detailOverrides.every(
      (detail) =>
        typeof detail?.definitionId === "string" &&
        isNullableString(detail.value),
    )
  );
}

type DeletedCodexSticky = NonNullable<
  CodexDeleteResult["deletedStickies"]
>[number];

function isDeletedCodexSticky(value: unknown): value is DeletedCodexSticky {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const row = value as Partial<DeletedCodexSticky>;
  return (
    typeof row.id === "string" &&
    typeof row.projectId === "string" &&
    row.documentKey?.kind === "codex" &&
    typeof row.documentKey.id === "string" &&
    isNullableString(row.documentKey.phaseId) &&
    typeof row.body === "string" &&
    typeof row.paletteId === "string" &&
    Number.isSafeInteger(row.colorSlot) &&
    Number.isFinite(row.inlineOffset) &&
    Number.isFinite(row.blockOffset) &&
    Number.isSafeInteger(row.zIndex) &&
    Number.isSafeInteger(row.version) &&
    typeof row.createdAt === "string" &&
    typeof row.updatedAt === "string"
  );
}

function isLinkSnapshot(
  value: unknown,
): value is LinkSnapshot & { sceneId?: unknown } {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const row = value as Partial<LinkSnapshot>;
  return (
    typeof row.receiptId === "string" &&
    row.receiptId.trim().length > 0 &&
    typeof row.count === "number" &&
    Number.isSafeInteger(row.count) &&
    row.count >= 0 &&
    typeof row.unreadable === "number" &&
    Number.isSafeInteger(row.unreadable) &&
    row.unreadable >= 0
  );
}

function parseLinkResponse(json: string): unknown {
  const value = parseWire(json);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const receipt = value as CommandArgs;
  if (!isLinkSnapshot(receipt.linkSnapshot)) delete receipt.linkSnapshot;
  if (typeof receipt.linksExpired !== "boolean") delete receipt.linksExpired;
  if (Array.isArray(receipt.sceneLinkSnapshots)) {
    receipt.sceneLinkSnapshots = receipt.sceneLinkSnapshots.filter(
      (row) =>
        isLinkSnapshot(row) &&
        typeof row.sceneId === "string" &&
        row.sceneId.trim(),
    );
  } else delete receipt.sceneLinkSnapshots;
  if (Array.isArray(receipt.skippedLinks)) {
    const skipped = receipt.skippedLinks.filter(
      (row) =>
        LINK_KINDS.includes(row?.kind) &&
        LINK_REASONS.includes(row.reason) &&
        Number.isSafeInteger(row.count) &&
        row.count > 0,
    );
    for (const row of skipped) {
      if (row?.versionCounts === undefined) continue;
      const { total, restored } = row.versionCounts ?? {};
      if (
        row.kind !== "versions" ||
        row.reason !== "limit" ||
        !Number.isSafeInteger(total) ||
        !Number.isSafeInteger(restored) ||
        restored < 0 ||
        restored > total - row.count
      ) {
        delete row.versionCounts;
      }
    }
    receipt.skippedLinks = skipped;
  } else delete receipt.skippedLinks;
  return receipt;
}

function parseSnippetDeleteResponse(json: string): unknown {
  const value = parseLinkResponse(json);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const receipt = value as Record<string, unknown>;
  const { usageCount, sourceChatMessageId } = receipt;
  if (
    typeof usageCount !== "number" ||
    !Number.isSafeInteger(usageCount) ||
    usageCount < 0
  ) {
    delete receipt.usageCount;
  }
  if (sourceChatMessageId !== null && typeof sourceChatMessageId !== "string") {
    delete receipt.sourceChatMessageId;
  }
  return receipt;
}

function parseCodexCreateResponse(json: string): unknown {
  const value = parseLinkResponse(json);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const receipt = value as CommandArgs;
  if (Array.isArray(receipt.brokenLinks)) {
    receipt.brokenLinks = receipt.brokenLinks.filter(
      (key) => key === "entryHidden" || key === "phaseHidden",
    );
  } else delete receipt.brokenLinks;
  return receipt;
}

function parseCodexDeleteResponse(json: string): unknown {
  const value = parseLinkResponse(json);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const receipt = value as Record<string, unknown>;
  const { deletedPhases, deletedStickies, deletedStickiesUnreadable } = receipt;
  if (
    !Array.isArray(deletedPhases) ||
    !deletedPhases.every(isDeletedCodexPhase)
  ) {
    delete receipt.deletedPhases;
  }
  if (
    !Array.isArray(deletedStickies) ||
    !deletedStickies.every(isDeletedCodexSticky)
  ) {
    delete receipt.deletedStickies;
  }
  if (typeof deletedStickiesUnreadable !== "boolean")
    delete receipt.deletedStickiesUnreadable;
  return receipt;
}

function isRelatedRuleScene(value: unknown): value is RelatedRuleScene {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const row = value as Partial<RelatedRuleScene>;
  return (
    Object.keys(row).length === 3 &&
    typeof row.sceneId === "string" &&
    row.sceneId.trim().length > 0 &&
    row.sceneId.length <= RELATED_RULE_SCENE_LIMITS.sceneId &&
    typeof row.sceneTitle === "string" &&
    row.sceneTitle.length <= RELATED_RULE_SCENE_LIMITS.sceneTitle &&
    typeof row.synopsis === "string" &&
    row.synopsis.length <= RELATED_RULE_SCENE_LIMITS.synopsis
  );
}

function parseRelatedScenesBeginResponse(json: string): unknown {
  const value = parseWire(json);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return value;
  const { ruleScenes } = value as { ruleScenes?: unknown };
  const rows: RelatedScenesBeginResponse["ruleScenes"] =
    Array.isArray(ruleScenes) &&
    ruleScenes.length <= RELATED_RULE_SCENE_LIMITS.count &&
    ruleScenes.every(isRelatedRuleScene)
      ? ruleScenes
      : [];
  return { ...value, ruleScenes: rows };
}

function requireRelatedScenesBeginRequest(args: CommandArgs) {
  const command = "related_scenes_begin";
  const query = requireNonEmptyString(args, "query", command);
  if (query.trim().length === 0 || query.length > 500) {
    throw new Error(
      "IPC_INVALID_REQUEST: related_scenes_begin query exceeds Raw UTF-16 tail",
    );
  }
  const request = {
    ownerKey: requireNonEmptyString(args, "ownerKey", command),
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    projectId: requireNonEmptyString(args, "projectId", command),
    currentSceneId: requireNonEmptyString(args, "currentSceneId", command),
    query,
  };
  if ("graphForm" in args) {
    if (args.graphForm !== "extended" || "graphSeedEntityId" in args) {
      throw new Error("IPC_INVALID_REQUEST: related_scenes_begin graphForm");
    }
    return { ...request, graphForm: args.graphForm };
  }
  // CP-3a: an optional Graph seed.  Without the key, Native receives exactly
  // the five keys above (the Graph is neither started nor mentioned).  Native
  // owns the request-size limit and answers `limit`; this only refuses a seed
  // that can never name an Entity.
  if (args.graphSeedEntityId === undefined) return request;
  const seed = requireNonEmptyString(args, "graphSeedEntityId", command);
  if (seed.trim().length === 0 || seed.length > RELATED_SCENES_ID_UTF16_MAX) {
    throw new Error(
      "IPC_INVALID_REQUEST: related_scenes_begin graphSeedEntityId is not an Entity ID",
    );
  }
  return { ...request, graphSeedEntityId: seed };
}

/** Same bound as Native's ticket and Scene IDs (`graph.rs` `REQUEST_ID_UTF16_MAX`). */
const RELATED_SCENES_ID_UTF16_MAX = 200;
/** `maxScenes` of the ranking policy; Native re-checks it against the policy. */
const RELATED_SCENES_GRAPH_RAW_SCENES_MAX = 8;
const RELATED_SCENES_GRAPH_SETTLE_VALUES: ReadonlySet<unknown> = new Set([
  "used",
  "unused",
  "cancelled",
]);

/**
 * `related_scenes_graph_continue` (CP-3a): exactly one of
 * `{ operationTicket, rawSceneIds }` (wait) or `{ operationTicket, settle }`
 * (declare), plus the Main-bound `ownerKey` (returned separately).  Anything
 * else is a request error here, before Native; Native checks again.
 */
function requireRelatedScenesGraphContinueRequest(
  args: CommandArgs,
): readonly [string, Record<string, unknown>] {
  const command = "related_scenes_graph_continue";
  requireExactKeys(
    args,
    ["ownerKey", "operationTicket", "rawSceneIds", "settle"],
    command,
  );
  const ownerKey = requireNonEmptyString(args, "ownerKey", command);
  const operationTicket = requireNonEmptyString(
    args,
    "operationTicket",
    command,
  );
  const invalid = (what: string) =>
    new Error(`IPC_INVALID_REQUEST: ${command} ${what}`);
  const idOk = (id: string) =>
    id.trim().length > 0 && id.length <= RELATED_SCENES_ID_UTF16_MAX;
  if (!idOk(operationTicket)) throw invalid("operationTicket is not an ID");
  const hasRaw = args.rawSceneIds !== undefined;
  const hasSettle = args.settle !== undefined;
  if (hasRaw === hasSettle) {
    throw invalid("needs exactly one of rawSceneIds or settle");
  }
  if (hasSettle) {
    if (!RELATED_SCENES_GRAPH_SETTLE_VALUES.has(args.settle)) {
      throw invalid("settle is not used, unused or cancelled");
    }
    return [ownerKey, { operationTicket, settle: args.settle }];
  }
  const rawSceneIds = args.rawSceneIds;
  if (
    !Array.isArray(rawSceneIds) ||
    rawSceneIds.length > RELATED_SCENES_GRAPH_RAW_SCENES_MAX ||
    !rawSceneIds.every((id) => typeof id === "string" && idOk(id)) ||
    new Set(rawSceneIds).size !== rawSceneIds.length
  ) {
    throw invalid("rawSceneIds is not up to 8 distinct Scene IDs");
  }
  return [ownerKey, { operationTicket, rawSceneIds: [...rawSceneIds] }];
}

function requireNir1EntityRelationRevisionCreateRequest(
  args: CommandArgs,
): readonly [CommandArgs, CommandArgs] {
  const command = "nir1_entity_relation_revision_create";
  const [rawPayload, workspaceBinding] =
    requireNarrativeExtractionBoundMutation(args, command);
  const payload = requireRecord({ payload: rawPayload }, "payload", command);
  const allowedKeys = new Set(["runId", "projectId", "proposalKey", "bundle"]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of ["runId", "projectId", "proposalKey"] as const) {
    const value = requireNonEmptyString(payload, key, command);
    if (value.trim() !== value) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact string`,
      );
    }
  }
  const bundle = requireRecord(payload, "bundle", command);
  for (const key of [
    "projectId",
    "revisionId",
    "producer",
    "entities",
    "relations",
  ]) {
    requirePresent(bundle, key, command);
  }
  return [payload, workspaceBinding];
}

function requireNir1ChangeReviewReadRequest(args: CommandArgs): CommandArgs {
  const command = "nir1_change_review_read";
  requireExactKeys(
    args,
    ["expectedWorkspacePath", "projectId", "revisionId"],
    command,
  );
  const workspacePath = requireNonEmptyString(
    args,
    "expectedWorkspacePath",
    command,
  );
  if (workspacePath.trim() !== workspacePath) {
    throw new Error(
      `invalid args \`expectedWorkspacePath\` for command \`${command}\`: expected an exact string`,
    );
  }
  for (const key of ["projectId", "revisionId"] as const) {
    const value = requireNonEmptyString(args, key, command);
    if (value.trim() !== value || value.length > 512) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact non-empty string of at most 512 characters`,
      );
    }
  }
  return {
    expectedWorkspacePath: args.expectedWorkspacePath,
    projectId: args.projectId,
    revisionId: args.revisionId,
  };
}

function requireNir1EntityRelationBulkReviewList(
  args: CommandArgs,
): CommandArgs {
  const command = "nir1_entity_relation_bulk_review_list";
  requireExactKeys(
    args,
    ["expectedWorkspacePath", "projectId", "cursor", "limit"],
    command,
  );
  const exact = (key: string) => {
    const value = requireNonEmptyString(args, key, command);
    if (/^[\s\u0085]|[\s\u0085]$/u.test(value)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact string`,
      );
    }
    return value;
  };
  return {
    expectedWorkspacePath: exact("expectedWorkspacePath"),
    projectId: exact("projectId"),
    cursor: args.cursor === null ? null : exact("cursor"),
    limit: requireIntegerInRange(args, "limit", 1, 50, command),
  };
}

function requireNir1EntityRelationRevisionReadRequest(
  args: CommandArgs,
): CommandArgs {
  const command = "nir1_entity_relation_revision_read";
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "revisionId",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of [
    "expectedWorkspacePath",
    "projectId",
    "revisionId",
  ] as const) {
    const value = requireNonEmptyString(args, key, command);
    if (value.trim() !== value) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact string`,
      );
    }
  }
  return {
    expectedWorkspacePath: args.expectedWorkspacePath,
    projectId: args.projectId,
    revisionId: args.revisionId,
  };
}

const NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_IDS = 64;
const NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_ID_LENGTH = 512;

function requireNir1EntityRelationApprovedCodexFilterRequest(
  args: CommandArgs,
): CommandArgs {
  const command = "nir1_entity_relation_approved_codex_filter";
  requireExactKeys(
    args,
    ["expectedWorkspacePath", "projectId", "codexEntryIds"],
    command,
  );
  const expectedWorkspacePath = requireNonEmptyString(
    args,
    "expectedWorkspacePath",
    command,
  );
  const projectId = requireNonEmptyString(args, "projectId", command);
  const hasSurroundingWhitespace = (value: string) =>
    /^[\s\u0085]|[\s\u0085]$/u.test(value);
  if (
    hasSurroundingWhitespace(expectedWorkspacePath) ||
    hasSurroundingWhitespace(projectId)
  ) {
    throw new Error(
      `IPC_INVALID_REQUEST: ${command} requires exact workspace and project IDs`,
    );
  }
  const codexEntryIds = args.codexEntryIds;
  const idOk = (id: string) =>
    id.length > 0 &&
    !hasSurroundingWhitespace(id) &&
    id.length <= NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_ID_LENGTH;
  if (
    !Array.isArray(codexEntryIds) ||
    codexEntryIds.length === 0 ||
    codexEntryIds.length > NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_IDS ||
    !codexEntryIds.every((id) => typeof id === "string" && idOk(id)) ||
    new Set(codexEntryIds).size !== codexEntryIds.length
  ) {
    throw new Error(
      `IPC_INVALID_REQUEST: ${command} expects 1 to ${NIR1_ENTITY_RELATION_APPROVED_CODEX_FILTER_MAX_IDS} distinct Codex IDs`,
    );
  }
  return {
    expectedWorkspacePath,
    projectId,
    codexEntryIds: [...codexEntryIds],
  };
}

function requireNir1EntityRelationRevisionPrepareRequest(
  args: CommandArgs,
): readonly [CommandArgs, CommandArgs] {
  const command = "nir1_entity_relation_revision_prepare";
  const [rawPayload, workspaceBinding] =
    requireNarrativeExtractionBoundMutation(args, command);
  const payload = requireRecord({ payload: rawPayload }, "payload", command);
  const allowedKeys = new Set([
    "projectId",
    "sceneId",
    "entityIds",
    "relationIds",
    "proposalKey",
  ]);
  for (const key of Object.keys(payload)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of ["projectId", "sceneId"] as const) {
    const value = requireNonEmptyString(payload, key, command);
    if (value.trim() !== value) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact string`,
      );
    }
  }
  if (Object.hasOwn(payload, "proposalKey") && payload.proposalKey !== null) {
    const proposalKey = requireNonEmptyString(payload, "proposalKey", command);
    if (proposalKey.trim() !== proposalKey || proposalKey.length > 256) {
      throw new Error(
        `invalid args \`proposalKey\` for command \`${command}\`: expected an exact string of at most 256 characters`,
      );
    }
  }
  const identityLists = [
    ["entityIds", requireArray(payload, "entityIds", command)],
    ["relationIds", requireArray(payload, "relationIds", command)],
  ] as const;
  let total = 0;
  for (const [key, values] of identityLists) {
    const seen = new Set<string>();
    for (const [index, value] of values.entries()) {
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.trim() !== value
      ) {
        throw new Error(
          `invalid args \`${key}[${index}]\` for command \`${command}\`: expected an exact non-empty string`,
        );
      }
      if (seen.has(value)) {
        throw new Error(
          `invalid args \`${key}[${index}]\` for command \`${command}\`: duplicate identity`,
        );
      }
      seen.add(value);
      total += 1;
    }
  }
  if (total === 0 || total > 512) {
    throw new Error(
      `invalid args \`entityIds/relationIds\` for command \`${command}\`: expected between 1 and 512 identities`,
    );
  }
  return [payload, workspaceBinding];
}

function requireNir1EntityRelationRevisionCurrentReadRequest(
  args: CommandArgs,
): CommandArgs {
  const command = "nir1_entity_relation_revision_read_current";
  const allowedKeys = new Set(["expectedWorkspacePath", "projectId", "runId"]);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of ["expectedWorkspacePath", "projectId", "runId"] as const) {
    const value = requireNonEmptyString(args, key, command);
    if (value.trim() !== value) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact string`,
      );
    }
  }
  return {
    expectedWorkspacePath: args.expectedWorkspacePath,
    projectId: args.projectId,
    runId: args.runId,
  };
}

function requireNir1EntityRelationRevisionRestoreRequest(
  args: CommandArgs,
): CommandArgs {
  const command = "nir1_entity_relation_revision_restore";
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "entityId",
    "relationId",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of [
    "expectedWorkspacePath",
    "projectId",
    "entityId",
  ] as const) {
    const value = requireNonEmptyString(args, key, command);
    if (value.trim() !== value) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected an exact string`,
      );
    }
  }
  if (Object.hasOwn(args, "relationId") && args.relationId !== null) {
    const relationId = requireNonEmptyString(args, "relationId", command);
    if (relationId.trim() !== relationId) {
      throw new Error(
        `invalid args \`relationId\` for command \`${command}\`: expected an exact string`,
      );
    }
  }
  return {
    expectedWorkspacePath: args.expectedWorkspacePath,
    projectId: args.projectId,
    entityId: args.entityId,
    relationId: args.relationId ?? null,
  };
}

function requireNir1PackingRequest(args: CommandArgs): CommandArgs {
  const command = "nir1_pack_context";
  const payload = requireRecord(args, "payload", command);
  const budgetTokens = requireUnsignedInteger(payload, "budgetTokens", command);
  if (budgetTokens === 0) {
    throw new Error(
      `invalid args \`payload.budgetTokens\` for command \`${command}\`: expected a positive integer`,
    );
  }
  const rawItems = requirePresent(payload, "items", command);
  if (!Array.isArray(rawItems) || rawItems.length > 512) {
    throw new Error(
      `invalid args \`payload.items\` for command \`${command}\`: expected at most 512 items`,
    );
  }
  const items = rawItems.map((value, index) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(
        `invalid args \`payload.items[${index}]\` for command \`${command}\`: expected an object`,
      );
    }
    const item = value as CommandArgs;
    const allowedItemKeys = new Set(["kind", "id", "text", "tokens"]);
    for (const key of Object.keys(item)) {
      if (!allowedItemKeys.has(key)) {
        throw new Error(
          `invalid args \`payload.items[${index}].${key}\` for command \`${command}\`: unknown field`,
        );
      }
    }
    const kind = requireNonEmptyString(item, "kind", command);
    if (kind !== "raw") {
      throw new Error(
        `invalid args \`payload.items[${index}].kind\` for command \`${command}\`: unsupported context kind`,
      );
    }
    const base = {
      kind,
      id: requireNonEmptyString(item, "id", command),
      text: requireNonEmptyString(item, "text", command),
      tokens: requireUnsignedInteger(item, "tokens", command),
    };
    if (base.tokens === 0) {
      throw new Error(
        `invalid args \`payload.items[${index}].tokens\` for command \`${command}\`: expected a positive integer`,
      );
    }
    return base;
  });
  return { budgetTokens, items };
}

function requireChronicleTemporalInputsRequest(args: CommandArgs): CommandArgs {
  const command = "chronicle_temporal_inputs_read";
  requireExactKeys(
    args,
    ["expectedWorkspacePath", "projectId", "callerIdentity"],
    command,
  );
  return {
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    projectId: requireNonEmptyString(args, "projectId", command),
  };
}

const chronicleChecks = (() => {
  type Check = (v: unknown) => boolean;
  const text: Check = (v) => typeof v === "string";
  const nullable =
    (check: Check): Check =>
    (v) =>
      v === null || check(v);
  const list =
    (check: Check): Check =>
    (v) =>
      Array.isArray(v) && v.every(check);
  const record = (fields: Record<string, Check>): Check => {
    const entries = Object.entries(fields);
    return (v) =>
      typeof v === "object" &&
      v !== null &&
      !Array.isArray(v) &&
      Object.keys(v).length === entries.length &&
      entries.every(
        ([key, check]) =>
          Object.hasOwn(v, key) && check((v as CommandArgs)[key]),
      );
  };
  const any = record({ kind: (v) => v === "any" });
  const exact = record({ kind: (v) => v === "exact", ref: text });
  const unresolved = record({ kind: (v) => v === "unresolved", reason: text });
  const axis: Check = (v) => any(v) || exact(v) || unresolved(v);
  const time = nullable(Number.isSafeInteger);
  const revision = { version: Number.isSafeInteger, updatedAt: text };
  const sceneTime = {
    storyTimeOrder: nullable(text),
    chronicleStartTime: time,
    chronicleStartMinute: time,
    chronicleStartGranularity: text,
    chronicleEndTime: time,
    chronicleEndMinute: time,
    chronicleEndGranularity: text,
    chroniclePrecision: text,
    queryIdentity: nullable(
      record({ timeline: axis, worldline: axis, narrativeLayer: axis }),
    ),
  };
  const eventFields = {
    eventId: text,
    ordinal: text,
    precision: text,
    linkedSceneIds: list(text),
    startTime: time,
    startMinute: time,
    startGranularity: text,
    endTime: time,
    endMinute: time,
    endGranularity: text,
    createdAt: text,
    ...revision,
  };
  const linkedSceneLinks = list(
    record({
      sceneId: text,
      kind: (v) => v === "draw" || v === "touch" || v === "unclassified",
    }),
  );
  const withLinks = { ...eventFields, linkedSceneLinks };
  const withDateOrigin = (fields: Record<string, Check>) =>
    record({ ...fields, dateOrigin: (v) => v === "app-provisional" });
  const event = (v: unknown) =>
    record(eventFields)(v) || withDateOrigin(eventFields)(v);
  const eventWithLinks = (v: unknown) =>
    record(withLinks)(v) || withDateOrigin(withLinks)(v);
  const valid = record({
    projectId: text,
    scenes: list(record({ sceneId: text, ...sceneTime, ...revision })),
    events: list((v) => eventWithLinks(v) || event(v)),
    calendar: nullable(
      record({
        daysPerYear: Number.isSafeInteger,
        seasonBoundaries: text,
        startYear: Number.isSafeInteger,
        months: text,
        weekdayNames: text,
        weekdayStartIndex: Number.isSafeInteger,
        leapRule: text,
        ageReckoning: text,
        reform: text,
        ...revision,
      }),
    ),
  });
  return {
    valid,
    sceneSeen: record({ ...sceneTime, version: Number.isSafeInteger }),
  };
})();

function requireChronicleTemporalInputsResponse(value: unknown): unknown {
  if (!chronicleChecks.valid(value))
    throw new Error("invalid chronicle_temporal_inputs_read response");
  return value;
}

function requireSceneScopeReadRequest(args: CommandArgs): CommandArgs {
  const command = "narrative_scene_scope_read";
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "projectId",
    "sceneId",
    // Main-only D2a identity is checked by electron/main/profileEgress.ts;
    // this Native A1 reader does not need it and must not forward it into its
    // deny-unknown-fields request.
    "callerIdentity",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  return {
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    projectId: requireNonEmptyString(args, "projectId", command),
    sceneId: requireNonEmptyString(args, "sceneId", command),
  };
}

function requireSceneScopeMutationRequest(
  args: CommandArgs,
  command: string,
): CommandArgs {
  const allowedKeys = new Set([
    "expectedWorkspacePath",
    "payload",
    // Main-only D2a identity is checked by electron/main/profileEgress.ts;
    // A1 writers remain Native-authority-bound without forwarding it into the
    // deny-unknown-fields request.
    "callerIdentity",
  ]);
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  const payload = requireRecord(args, "payload", command);
  const requiredKeys =
    command === "narrative_scene_scope_update"
      ? [
          "projectId",
          "sceneId",
          "requestId",
          "sessionId",
          "eventUid",
          "baseVersion",
          "updatedAt",
          "scope",
        ]
      : [
          "projectId",
          "requestId",
          "sessionId",
          "eventUid",
          "baseVersion",
          "updatedAt",
          "registry",
        ];
  for (const key of requiredKeys) {
    requirePresent(payload, key, command);
  }
  if (
    typeof payload.baseVersion !== "number" ||
    !Number.isSafeInteger(payload.baseVersion) ||
    payload.baseVersion < 1
  ) {
    throw new Error(
      `invalid args \`payload.baseVersion\` for command \`${command}\`: expected a positive safe integer`,
    );
  }
  return {
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    payload,
  };
}

const SCOPE_DEFAULT_AXES = ["timeline", "worldline", "narrativeLayer"] as const;

function rejectUnknownKeys(
  value: CommandArgs,
  allowed: readonly string[],
  path: string,
  command: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(
        `invalid args \`${path}${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
}

function requireExactScopeDefaultAxes(
  parent: CommandArgs,
  key: "queryIdentity" | "materialConstraint",
  command: string,
): Record<string, string> {
  const value = parent[key];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `invalid args \`payload.default.${key}\` for command \`${command}\`: expected an object`,
    );
  }
  const axes = value as CommandArgs;
  rejectUnknownKeys(
    axes,
    SCOPE_DEFAULT_AXES,
    `payload.default.${key}.`,
    command,
  );
  const refs: Record<string, string> = {};
  for (const axis of SCOPE_DEFAULT_AXES) {
    const constraint = axes[axis];
    const path = `payload.default.${key}.${axis}`;
    if (
      constraint === null ||
      typeof constraint !== "object" ||
      Array.isArray(constraint)
    ) {
      throw new Error(
        `invalid args \`${path}\` for command \`${command}\`: expected an exact constraint`,
      );
    }
    const record = constraint as CommandArgs;
    rejectUnknownKeys(record, ["kind", "ref"], `${path}.`, command);
    if (
      record.kind !== "exact" ||
      typeof record.ref !== "string" ||
      record.ref.length === 0
    ) {
      throw new Error(
        `invalid args \`${path}\` for command \`${command}\`: the default must be exact`,
      );
    }
    refs[axis] = record.ref;
  }
  return refs;
}

/**
 * Main re-validation of the project Scene Scope default reader (SDEF/1 MD5,
 * DR-SDEF-26). Native checks the same request again.
 */
function requireScopeProjectDefaultReadRequest(args: CommandArgs): CommandArgs {
  const command = "narrative_scope_project_default_read";
  // `callerIdentity` is Main-only D2a identity; it is never forwarded into
  // the deny-unknown-fields Native request.
  rejectUnknownKeys(
    args,
    ["expectedWorkspacePath", "projectId", "callerIdentity"],
    "",
    command,
  );
  return {
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    projectId: requireNonEmptyString(args, "projectId", command),
  };
}

/**
 * Main re-validation of the project Scene Scope default writer (SDEF/1 R2,
 * MD4, MD5, DR-SDEF-26): exact keys, `baseVersion` >= 0 (the first write of a
 * project without a row expects 0), and the closed default value.
 */
function requireScopeProjectDefaultUpdateRequest(
  args: CommandArgs,
): CommandArgs {
  const command = "narrative_scope_project_default_update";
  rejectUnknownKeys(
    args,
    ["expectedWorkspacePath", "payload", "callerIdentity"],
    "",
    command,
  );
  const payload = requireRecord(args, "payload", command);
  const payloadKeys = [
    "projectId",
    "requestId",
    "sessionId",
    "eventUid",
    "baseVersion",
    "updatedAt",
    "default",
  ];
  rejectUnknownKeys(payload, payloadKeys, "payload.", command);
  for (const key of payloadKeys) requirePresent(payload, key, command);
  for (const key of [
    "projectId",
    "requestId",
    "sessionId",
    "eventUid",
    "updatedAt",
  ]) {
    requireNonEmptyString(payload, key, command);
  }
  if (
    typeof payload.baseVersion !== "number" ||
    !Number.isSafeInteger(payload.baseVersion) ||
    payload.baseVersion < 0
  ) {
    throw new Error(
      `invalid args \`payload.baseVersion\` for command \`${command}\`: expected a non-negative safe integer`,
    );
  }
  const value = requireRecord(payload, "default", command);
  if (value.state === "none") {
    rejectUnknownKeys(value, ["state"], "payload.default.", command);
  } else if (value.state === "set") {
    rejectUnknownKeys(
      value,
      ["state", "queryIdentity", "materialConstraint"],
      "payload.default.",
      command,
    );
    const query = requireExactScopeDefaultAxes(value, "queryIdentity", command);
    const material = requireExactScopeDefaultAxes(
      value,
      "materialConstraint",
      command,
    );
    for (const axis of SCOPE_DEFAULT_AXES) {
      if (query[axis] !== material[axis]) {
        throw new Error(
          `invalid args \`payload.default.materialConstraint.${axis}\` for command \`${command}\`: the material constraint must equal the query identity`,
        );
      }
    }
  } else {
    throw new Error(
      `invalid args \`payload.default.state\` for command \`${command}\`: expected "set" or "none"`,
    );
  }
  return {
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    payload,
  };
}

/**
 * Key under which Electron main attaches its `own-data-read` classification of
 * a generic DB command to the dispatch args (a `boolean` for `db_execute`, a
 * `boolean[]` per statement for `db_execute_batch`). A symbol, defined
 * non-enumerable by the router after the profile gate: structured-cloned
 * renderer input cannot carry a symbol key, so a renderer cannot supply or
 * forge it.
 */
export const D2A_DB_OWN_DATA_READ = Symbol("grimodex.d2a.dbOwnDataRead");

function ownDataReadWire(
  args: CommandArgs,
  command: "db_execute",
): boolean | undefined;
function ownDataReadWire(
  args: CommandArgs,
  command: "db_execute_batch",
): boolean[] | undefined;
function ownDataReadWire(
  args: CommandArgs,
  command: "db_execute" | "db_execute_batch",
): boolean | boolean[] | undefined {
  const value = (args as Record<symbol, unknown>)[D2A_DB_OWN_DATA_READ];
  if (value === undefined) return undefined;
  if (command === "db_execute" && typeof value === "boolean") return value;
  if (
    command === "db_execute_batch" &&
    Array.isArray(value) &&
    value.every((flag) => typeof flag === "boolean")
  ) {
    return [...value] as boolean[];
  }
  throw new Error(`invalid own-data-read classification for ${command}`);
}

function callerIdentityWire(args: CommandArgs): string | undefined {
  if (args.callerIdentity === undefined) return undefined;
  try {
    const serialized = JSON.stringify(args.callerIdentity);
    if (serialized === undefined) {
      throw new Error("caller identity is not JSON-serializable");
    }
    return serialized;
  } catch (error) {
    throw new Error(
      `invalid args \`callerIdentity\` for database command: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }
}

/**
 * Key under which Electron main attaches the one-time grant (MG-1) to the
 * dispatch args of the declaration entry: `{ grantId, senderId, windowId }`.
 * A symbol, defined non-enumerable by `electron/main/mainGrant.ts` after the
 * dialog was approved: structured-cloned renderer input cannot carry a symbol
 * key, so a renderer can neither supply nor read it.
 */
export const MAIN_GRANT_SIDECAR = Symbol("grimodex.mainGrant.sidecar");

function mainGrantSidecarWire(args: CommandArgs): string | undefined {
  const value = (args as Record<symbol, unknown>)[MAIN_GRANT_SIDECAR];
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(["grantId", "senderId", "windowId"])
  ) {
    throw new Error("invalid main grant sidecar");
  }
  const grant = value as Record<string, unknown>;
  if (
    typeof grant.grantId !== "string" ||
    !Number.isSafeInteger(grant.senderId) ||
    !Number.isSafeInteger(grant.windowId)
  ) {
    throw new Error("invalid main grant sidecar");
  }
  return JSON.stringify({
    grantId: grant.grantId,
    senderId: grant.senderId,
    windowId: grant.windowId,
  });
}

const BODY_DECLARATION_DECLARE_PAYLOAD_KEYS = [
  "projectId",
  "sceneId",
  "requestId",
  "expected",
  "values",
] as const;
const BODY_DECLARATION_REVOKE_PAYLOAD_KEYS = [
  "projectId",
  "sceneId",
  "requestId",
  "declarationToken",
] as const;
// The state read names only the Scene the author opened: no request ID, no
// declaration token, no grant.
const BODY_DECLARATION_STATE_PAYLOAD_KEYS = ["projectId", "sceneId"] as const;

/**
 * Closed request of the body declaration entries (declare, revoke and the
 * read-only state). The payload has no field
 * for a declaration ID, a time, a digest, a grant, a sender or a window: any
 * extra key is refused here, and Native refuses it again (`deny_unknown_fields`).
 * The grant itself is never read from `args`; it travels in the symbol sidecar.
 */
function requireBodyDeclarationRequest(
  args: CommandArgs,
  command: string,
): CommandArgs {
  requireExactKeys(
    args,
    ["expectedWorkspacePath", "payload", "callerIdentity"],
    command,
  );
  const payload = requireRecord(args, "payload", command);
  const payloadKeys =
    command === "narrative_scene_body_declaration_declare"
      ? BODY_DECLARATION_DECLARE_PAYLOAD_KEYS
      : command === "narrative_scene_body_declaration_state"
        ? BODY_DECLARATION_STATE_PAYLOAD_KEYS
        : BODY_DECLARATION_REVOKE_PAYLOAD_KEYS;
  for (const key of Object.keys(payload)) {
    if (!(payloadKeys as readonly string[]).includes(key)) {
      throw new Error(
        `invalid args \`payload.${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
  for (const key of payloadKeys) {
    requirePresent(payload, key, command);
  }
  for (const key of ["projectId", "sceneId"] as const) {
    requireNonEmptyString(payload, key, command);
  }
  if (command !== "narrative_scene_body_declaration_state") {
    requireNonEmptyString(payload, "requestId", command);
  }
  if (command === "narrative_scene_body_declaration_declare") {
    const expected = requireRecord(payload, "expected", command);
    for (const key of Object.keys(expected)) {
      if (!["scopeVersion", "scopeToken", "declarationToken"].includes(key)) {
        throw new Error(
          `invalid args \`payload.expected.${key}\` for command \`${command}\`: unknown field`,
        );
      }
    }
    requireRecord(payload, "values", command);
  } else if (command === "narrative_scene_body_declaration_revoke") {
    requireNonEmptyString(payload, "declarationToken", command);
  }
  return {
    expectedWorkspacePath: requireNonEmptyString(
      args,
      "expectedWorkspacePath",
      command,
    ),
    payload,
  };
}

/**
 * Call a `nir1-publication` / Scope Native entry with the Main-issued caller
 * identity as the trailing argument. Without an identity (a standalone caller
 * before D2a startup) the call keeps its original arity.
 */
function callPublicationEntry1<A>(
  call: (a: A, callerIdentity?: string) => Promise<string>,
  a: A,
  callerIdentity: string | undefined,
): Promise<string> {
  return callerIdentity === undefined ? call(a) : call(a, callerIdentity);
}

function callPublicationEntry2<A, B>(
  call: (a: A, b: B, callerIdentity?: string) => Promise<string>,
  a: A,
  b: B,
  callerIdentity: string | undefined,
): Promise<string> {
  return callerIdentity === undefined ? call(a, b) : call(a, b, callerIdentity);
}

function requireExactKeys(
  args: CommandArgs,
  allowedKeys: readonly string[],
  command: string,
): void {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: unknown field`,
      );
    }
  }
}

function requireRetireCurrentChatInputRequest(
  args: CommandArgs,
): RetireCurrentChatInputRequest {
  const command = "retire_current_chat_input";
  const chatSessionId = requireNonEmptyString(args, "chatSessionId", command);
  if (chatSessionId.trim() !== chatSessionId || chatSessionId.length > 256) {
    throw new Error(
      `invalid args \`chatSessionId\` for command \`${command}\`: expected a trimmed value of at most 256 characters`,
    );
  }
  return { chatSessionId };
}

function parseRetireCurrentChatInputReceipt(
  value: unknown,
  request: RetireCurrentChatInputRequest,
): RetireCurrentChatInputResult {
  const command = "retire_current_chat_input";
  const result = requireRecord({ value }, "value", command);
  if (result.status === "unrestricted") {
    requireExactKeys(result, ["status"], command);
    return { status: "legacy-only" };
  }
  requireExactKeys(result, ["status", "chatSessionId"], command);
  if (result.status !== "retired" && result.status !== "not-current") {
    throw new Error(`invalid result for command \`${command}\`: status`);
  }
  const receipt = {
    status: result.status,
    chatSessionId: requireNonEmptyString(result, "chatSessionId", command),
  } as const;
  if (receipt.chatSessionId !== request.chatSessionId) {
    throw new Error(`IPC_CHAT_CAPTURE_RETIRE_RESULT_BINDING_MISMATCH`);
  }
  return receipt;
}

function requireCaptureCurrentChatInputSubmission(
  args: CommandArgs,
): CaptureCurrentChatInputSubmission {
  const command = "capture_current_chat_input";
  const submission = requireRecord(args, "submission", command);
  const keys = [
    "submissionId",
    "messageId",
    "chatSessionId",
    "sceneId",
    "content",
    "createdAt",
  ] as const;
  requireExactKeys(submission, keys, command);
  const boundedIdentity = (key: (typeof keys)[number]): string => {
    const value = requireNonEmptyString(submission, key, command);
    if (value.trim() !== value || value.length > 256) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a trimmed value of at most 256 characters`,
      );
    }
    return value;
  };
  const content = requireNonEmptyString(submission, "content", command);
  if (!content.trim() || content.length > 2 * 1024 * 1024) {
    throw new Error(
      `invalid args \`content\` for command \`${command}\`: expected non-empty bounded text`,
    );
  }
  return {
    submissionId: boundedIdentity("submissionId"),
    messageId: boundedIdentity("messageId"),
    chatSessionId: boundedIdentity("chatSessionId"),
    sceneId: boundedIdentity("sceneId"),
    content,
    createdAt: boundedIdentity("createdAt"),
  };
}

function requireCancelCurrentChatInputSubmission(
  args: CommandArgs,
): CancelCurrentChatInputSubmission {
  const command = "cancel_current_chat_input";
  const submission = requireRecord(args, "submission", command);
  const keys = [
    "submissionId",
    "messageId",
    "chatSessionId",
    "sceneId",
  ] as const;
  requireExactKeys(submission, keys, command);
  const boundedIdentity = (key: (typeof keys)[number]): string => {
    const value = requireNonEmptyString(submission, key, command);
    if (value.trim() !== value || value.length > 256) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected a trimmed value of at most 256 characters`,
      );
    }
    return value;
  };
  return {
    submissionId: boundedIdentity("submissionId"),
    messageId: boundedIdentity("messageId"),
    chatSessionId: boundedIdentity("chatSessionId"),
    sceneId: boundedIdentity("sceneId"),
  };
}

function parseCaptureCurrentChatInputReceipt(
  value: unknown,
  submission: CaptureCurrentChatInputSubmission,
): CaptureCurrentChatInputResult {
  const command = "capture_current_chat_input";
  const result = requireRecord({ value }, "value", command);
  if (result.status === "unrestricted") {
    requireExactKeys(result, ["status"], command);
    return { status: "legacy-only" };
  }
  requireExactKeys(
    result,
    ["status", "projectId", "chatSessionId", "sceneId", "messageId"],
    command,
  );
  if (result.status !== "accepted") {
    throw new Error(`invalid result for command \`${command}\`: status`);
  }
  const receipt = {
    status: "accepted" as const,
    projectId: requireNonEmptyString(result, "projectId", command),
    chatSessionId: requireNonEmptyString(result, "chatSessionId", command),
    sceneId: requireNonEmptyString(result, "sceneId", command),
    messageId: requireNonEmptyString(result, "messageId", command),
  };
  if (
    receipt.chatSessionId !== submission.chatSessionId ||
    receipt.sceneId !== submission.sceneId ||
    receipt.messageId !== submission.messageId
  ) {
    throw new Error(`IPC_CAPTURE_RESULT_BINDING_MISMATCH: ${command}`);
  }
  return receipt;
}

function parseCancelCurrentChatInputReceipt(
  value: unknown,
  submission: CancelCurrentChatInputSubmission,
): CancelCurrentChatInputReceipt {
  const command = "cancel_current_chat_input";
  const result = requireRecord({ value }, "value", command);
  requireExactKeys(result, ["status", "submissionId", "messageId"], command);
  if (
    result.status !== "cancelled" &&
    result.status !== "not-current" &&
    result.status !== "not-found"
  ) {
    throw new Error(`invalid result for command \`${command}\`: status`);
  }
  const receipt = {
    status: result.status,
    submissionId: requireNonEmptyString(result, "submissionId", command),
    messageId: requireNonEmptyString(result, "messageId", command),
  } as const;
  if (
    receipt.submissionId !== submission.submissionId ||
    receipt.messageId !== submission.messageId
  ) {
    throw new Error(`IPC_CAPTURE_CANCEL_RESULT_BINDING_MISMATCH: ${command}`);
  }
  return receipt;
}

// ── NIR-1 local generation (DD-1b, DR-DD1B-2..5) ─────────────────────────
// K5/3 "IPC の command": six commands, Main-validated, behind Main's gate and
// Native's gate (both closed until PUB-L; only the journey seam opens them).
// Main re-validates the request (exact keys, the bounds of Native's
// `wire_id`, the purpose enum, the handle form) and Native's answer (closed
// statuses, closed reasons, the plaintext bounds), and never changes content.

/** The six commands of the route, in K5/3's table order. */
export const NIR1_LOCAL_GENERATION_COMMANDS = [
  "nir1_local_generation_start",
  "nir1_local_generation_continue",
  "nir1_local_generation_cancel",
  "nir1_local_conversation_create",
  "nir1_local_conversation_list",
  "nir1_local_conversation_read",
] as const;
export type Nir1LocalGenerationCommand =
  (typeof NIR1_LOCAL_GENERATION_COMMANDS)[number];

export function isNir1LocalGenerationCommand(
  command: string,
): command is Nir1LocalGenerationCommand {
  return (NIR1_LOCAL_GENERATION_COMMANDS as readonly string[]).includes(
    command,
  );
}

/**
 * Main's key verdict for the route's endpoint (DR-DD1B-5), attached by
 * Electron main as a non-enumerable sidecar under this symbol just before a
 * start is dispatched. A renderer input cannot carry a symbol key, so a
 * renderer can neither supply nor forge it.
 */
export const NIR1_LOCAL_MAIN_KEY_VERDICT = Symbol(
  "grimodex.nir1.localMainKeyVerdict",
);

export type Nir1LocalPurpose = "writing" | "review";
export type Nir1LocalKeyVerdict = "absent" | "present" | "check-failed";

export interface Nir1LocalMainKeyVerdict {
  readonly endpointId: string;
  readonly keyVerdict: Nir1LocalKeyVerdict;
}

/**
 * Every closed reason the route returns: Native's `Nir1LocalRefusal::code`
 * (`electron/native/grimodex-node/src/nir1_local_entry.rs`; a test pins the
 * two lists together) and the two Main adds (DR-DD1B-3).
 */
export const NIR1_LOCAL_REFUSAL_REASONS = [
  "NIR1_LOCAL_GATE_CLOSED",
  "NIR1_LOCAL_REQUEST_INVALID",
  "NIR1_LOCAL_PROFILE_NOT_ADMITTED",
  "NIR1_LOCAL_WORKSPACE_NOT_READY",
  "NIR1_LOCAL_KEY_PRESENT",
  "NIR1_LOCAL_KEY_CHECK_FAILED",
  "NIR1_LOCAL_STARTUP_GATE_CLOSED",
  "NIR1_LOCAL_NOT_THIS_ROUTE",
  "NIR1_LOCAL_CONVERSATION_MISSING",
  "NIR1_LOCAL_PURPOSE_MISMATCH",
  "NIR1_LOCAL_SCENE_MISMATCH",
  "NIR1_LOCAL_CAPTURE_NOT_CURRENT",
  "NIR1_LOCAL_HANDLE_CAPACITY",
  "NIR1_LOCAL_START_RECORD_FULL",
  "NIR1_LOCAL_ALREADY_STARTED",
  "NIR1_LOCAL_SESSION_BUSY",
  "NIR1_LOCAL_SAME_SUBMISSION_IN_FLIGHT",
  "NIR1_LOCAL_SESSION_UNRESOLVED",
  "NIR1_LOCAL_ALREADY_ATTEMPTED",
  "NIR1_LOCAL_IN_FLIGHT_CAPACITY",
  "NIR1_LOCAL_PROFILE_REVOKED",
  "NIR1_LOCAL_ROUTE_CHANGED",
  "NIR1_LOCAL_CANCELLED",
  "NIR1_LOCAL_OWNER_REFUSED",
  "NIR1_LOCAL_PREPARATION_FAILED",
  "NIR1_LOCAL_POLICY_DENIED",
  "NIR1_LOCAL_POLICY_UNREADABLE",
  "NIR1_LOCAL_STARTER_UNAVAILABLE",
  "NIR1_LOCAL_HANDLE_NOT_FOUND",
  "NIR1_LOCAL_CALLER_REVOKED",
  "NIR1_LOCAL_CANCEL_CAPTURE_FAILED",
  "NIR1_LOCAL_CONVERSATION_ROW_LIMIT",
  "NIR1_LOCAL_UNAVAILABLE",
  // Main (DR-DD1B-3, DR-DD1B-5).
  "NIR1_LOCAL_SENDER_REFUSED",
  "NIR1_LOCAL_ENDPOINT_UNAVAILABLE",
] as const;
export type Nir1LocalRefusalReason =
  (typeof NIR1_LOCAL_REFUSAL_REASONS)[number];

/** Native's `MAX_WIRE_ID_BYTES` (the IPC bound for chat IDs). */
const NIR1_LOCAL_MAX_ID_BYTES = 256;
/** Native's `NIR1_LOCAL_CONVERSATION_PAGE_ROWS`. */
export const NIR1_LOCAL_READ_MAX_LIMIT = 64;
/** Native's `NIR1_LOCAL_CONTINUE_MAX_BYTES` (text and thinking each). */
const NIR1_LOCAL_CONTINUE_MAX_BYTES = 64 * 1024;
/**
 * Native's `NIR1_LOCAL_CONVERSATION_PAGE_BYTES`: the text and thinking bytes
 * of one read range (Native counts the body and the whole metadata, so the
 * re-serialized `thinking_blocks` fit inside it).
 */
const NIR1_LOCAL_READ_PAGE_BYTES = 4 * 1024 * 1024;
/** An RFC 3339 instant (the create time Native writes and parses). */
const NIR1_LOCAL_RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
/** Native's `NIR1_LOCAL_CONVERSATION_LIST_LIMIT`. */
const NIR1_LOCAL_LIST_LIMIT = 256;
/** Native's u32 offset. */
const NIR1_LOCAL_MAX_OFFSET = 0xffff_ffff;
const NIR1_LOCAL_HANDLE = /^[0-9a-f]{32}$/u;
const NIR1_LOCAL_CONVERSATION_ID =
  /^nir1-local-(writing|review)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** A closed terminal word (`starter-ended`, `cancelled`, …). */
const NIR1_LOCAL_CLOSED_WORD = /^[a-z][a-z0-9-]{0,63}$/u;
/** A closed upper-case code (`NIR1_GENERATION_MESSAGE_BODY_MISMATCH`, …). */
const NIR1_LOCAL_CLOSED_CODE = /^NIR1_[A-Z0-9_]{1,80}$/u;
const NIR1_LOCAL_RUN_STATES = [
  "starting",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
const UTF8 = new TextEncoder();

function utf8Bytes(value: string): number {
  return UTF8.encode(value).byteLength;
}

/** Native's `wire_id`: non-empty, trimmed, ≤256 UTF-8 bytes, no control. */
export function isNir1LocalWireId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    utf8Bytes(value) <= NIR1_LOCAL_MAX_ID_BYTES &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value)
  );
}

function requireNir1LocalId(
  record: CommandArgs,
  key: string,
  command: string,
): string {
  const value = requireNonEmptyString(record, key, command);
  if (!isNir1LocalWireId(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected a trimmed id of at most ${NIR1_LOCAL_MAX_ID_BYTES} bytes without control characters`,
    );
  }
  return value;
}

function requireNir1LocalPurpose(
  record: CommandArgs,
  command: string,
): Nir1LocalPurpose {
  const value = record.purpose;
  if (value !== "writing" && value !== "review") {
    throw new Error(
      `invalid args \`purpose\` for command \`${command}\`: expected writing or review`,
    );
  }
  return value;
}

function requireNir1LocalHandle(args: CommandArgs, command: string): string {
  requireExactKeys(args, ["handle"], command);
  const handle = requireString(args, "handle", command);
  if (!NIR1_LOCAL_HANDLE.test(handle)) {
    throw new Error(
      `invalid args \`handle\` for command \`${command}\`: expected an opaque handle`,
    );
  }
  return handle;
}

function requireNir1LocalCaller(args: CommandArgs, command: string): string {
  const callerIdentity = callerIdentityWire(args);
  if (!callerIdentity) {
    throw new Error(
      `IPC_NIR1_LOCAL_CALLER_IDENTITY_REQUIRED: main-issued caller identity is missing for ${command}`,
    );
  }
  return callerIdentity;
}

/** Main's verdict sidecar; never a renderer value (DR-DD1B-5). */
function requireNir1LocalMainKeyVerdict(
  args: CommandArgs,
): Nir1LocalMainKeyVerdict {
  const command = "nir1_local_generation_start";
  const value = (args as Record<PropertyKey, unknown>)[
    NIR1_LOCAL_MAIN_KEY_VERDICT
  ];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `IPC_NIR1_LOCAL_KEY_VERDICT_REQUIRED: Main's key verdict is missing for ${command}`,
    );
  }
  const verdict = value as Record<string, unknown>;
  requireExactKeys(verdict, ["endpointId", "keyVerdict"], command);
  const keyVerdict = verdict.keyVerdict;
  if (
    keyVerdict !== "absent" &&
    keyVerdict !== "present" &&
    keyVerdict !== "check-failed"
  ) {
    throw new Error(
      `IPC_NIR1_LOCAL_KEY_VERDICT_REQUIRED: Main's key verdict is malformed for ${command}`,
    );
  }
  return {
    endpointId: requireNir1LocalId(verdict, "endpointId", command),
    keyVerdict,
  };
}

/** Exact keys of a Native answer; an unknown one is an invalid result. */
function requireNir1LocalResultKeys(
  result: CommandArgs,
  allowedKeys: readonly string[],
  command: string,
): void {
  for (const key of Object.keys(result)) {
    if (!allowedKeys.includes(key)) {
      throw nir1LocalResultError(
        command,
        `unknown field ${JSON.stringify(key.slice(0, 64))}`,
      );
    }
  }
}

function nir1LocalResultError(command: string, detail: string): Error {
  return new Error(`${nir1LocalResultRejectionPrefix(command)} ${detail}`);
}

function nir1LocalResultRejectionPrefix(command: string): string {
  return `invalid result for command \`${command}\`:`;
}

/** Whether `error` is Main's refusal of Native's answer to `command`. */
export function isNir1LocalResultRejection(
  command: Nir1LocalGenerationCommand,
  error: string,
): boolean {
  return error.startsWith(nir1LocalResultRejectionPrefix(command));
}

function nir1LocalResultRecord(raw: string, command: string): CommandArgs {
  let value: unknown;
  try {
    value = parseWire(raw);
  } catch {
    // An answer that is not JSON is the same refusal as a malformed one, so
    // Main stops what Native may have started (DR-DD1B-16).
    throw nir1LocalResultError(command, "not JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw nir1LocalResultError(command, "expected an object");
  }
  return value as CommandArgs;
}

function nir1LocalReason(result: CommandArgs, command: string): string {
  const reason = result.reason;
  if (
    typeof reason !== "string" ||
    !(NIR1_LOCAL_REFUSAL_REASONS as readonly string[]).includes(reason)
  ) {
    throw nir1LocalResultError(command, "reason");
  }
  return reason;
}

/** `{status:"refused"|"unavailable", reason}` with a closed reason. */
function nir1LocalRefusalResult(
  result: CommandArgs,
  status: "refused" | "unavailable",
  command: string,
): { status: typeof status; reason: string } | null {
  if (result.status !== status) return null;
  requireNir1LocalResultKeys(result, ["status", "reason"], command);
  return { status, reason: nir1LocalReason(result, command) };
}

function nir1LocalClosedWord(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (NIR1_LOCAL_CLOSED_WORD.test(value) || NIR1_LOCAL_CLOSED_CODE.test(value))
  );
}

/** The value Main's gate answers instead of Native (DR-DD1B-3). */
export function nir1LocalRefusalValue(
  command: Nir1LocalGenerationCommand,
  reason: Nir1LocalRefusalReason,
): { status: "unavailable" | "refused"; reason: Nir1LocalRefusalReason } {
  return {
    status:
      command === "nir1_local_generation_start" ? "unavailable" : "refused",
    reason,
  };
}

export function requireNir1LocalGenerationStartIntent(args: CommandArgs): {
  purpose: Nir1LocalPurpose;
  conversationId: string;
  sceneId: string;
} {
  const command = "nir1_local_generation_start";
  requireExactKeys(args, ["purpose", "conversationId", "sceneId"], command);
  return {
    purpose: requireNir1LocalPurpose(args, command),
    conversationId: requireNir1LocalId(args, "conversationId", command),
    sceneId: requireNir1LocalId(args, "sceneId", command),
  };
}

function parseNir1LocalStartResult(raw: string): unknown {
  const command = "nir1_local_generation_start";
  const result = nir1LocalResultRecord(raw, command);
  const refused = nir1LocalRefusalResult(result, "unavailable", command);
  if (refused) return refused;
  if (result.status !== "started") {
    throw nir1LocalResultError(command, "status");
  }
  requireNir1LocalResultKeys(result, ["status", "handle"], command);
  if (
    typeof result.handle !== "string" ||
    !NIR1_LOCAL_HANDLE.test(result.handle)
  ) {
    throw nir1LocalResultError(command, "handle");
  }
  return { status: "started", handle: result.handle };
}

function parseNir1LocalContinueResult(raw: string): unknown {
  const command = "nir1_local_generation_continue";
  const result = nir1LocalResultRecord(raw, command);
  const refused = nir1LocalRefusalResult(result, "refused", command);
  if (refused) return refused;
  if (result.status !== "ok") throw nir1LocalResultError(command, "status");
  requireNir1LocalResultKeys(
    result,
    ["status", "text", "thinking", "state", "reason", "drained"],
    command,
  );
  const { text, thinking, state, reason, drained } = result;
  if (
    typeof text !== "string" ||
    typeof thinking !== "string" ||
    utf8Bytes(text) > NIR1_LOCAL_CONTINUE_MAX_BYTES ||
    utf8Bytes(thinking) > NIR1_LOCAL_CONTINUE_MAX_BYTES
  ) {
    throw nir1LocalResultError(command, "delta");
  }
  if (
    typeof state !== "string" ||
    !(NIR1_LOCAL_RUN_STATES as readonly string[]).includes(state)
  ) {
    throw nir1LocalResultError(command, "state");
  }
  if (reason !== undefined && !nir1LocalClosedWord(reason)) {
    throw nir1LocalResultError(command, "reason");
  }
  if (typeof drained !== "boolean") {
    throw nir1LocalResultError(command, "drained");
  }
  return {
    status: "ok",
    text,
    thinking,
    state,
    ...(reason === undefined ? {} : { reason }),
    drained,
  };
}

function parseNir1LocalCancelResult(raw: string): unknown {
  const command = "nir1_local_generation_cancel";
  const result = nir1LocalResultRecord(raw, command);
  const refused = nir1LocalRefusalResult(result, "refused", command);
  if (refused) return refused;
  if (result.status !== "ok") throw nir1LocalResultError(command, "status");
  requireNir1LocalResultKeys(result, ["status"], command);
  return { status: "ok" };
}

function nir1LocalConversationView(
  value: unknown,
  command: string,
  purpose?: Nir1LocalPurpose,
): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw nir1LocalResultError(command, "conversation");
  }
  const view = value as CommandArgs;
  requireNir1LocalResultKeys(view, ["conversationId", "displayName"], command);
  const id = view.conversationId;
  const match =
    typeof id === "string" ? NIR1_LOCAL_CONVERSATION_ID.exec(id) : null;
  if (!match || (purpose !== undefined && match[1] !== purpose)) {
    throw nir1LocalResultError(command, "conversationId");
  }
  const displayName = view.displayName;
  if (
    displayName === null ||
    typeof displayName !== "object" ||
    Array.isArray(displayName)
  ) {
    throw nir1LocalResultError(command, "displayName");
  }
  const name = displayName as CommandArgs;
  requireNir1LocalResultKeys(name, ["purpose", "createdAt"], command);
  if (name.purpose !== match[1]) {
    throw nir1LocalResultError(command, "displayName.purpose");
  }
  const createdAt = name.createdAt;
  if (
    createdAt !== null &&
    (typeof createdAt !== "string" || !NIR1_LOCAL_RFC3339.test(createdAt))
  ) {
    throw nir1LocalResultError(command, "displayName.createdAt");
  }
  return {
    conversationId: id,
    displayName: { purpose: name.purpose, createdAt },
  };
}

function parseNir1LocalCreateResult(
  raw: string,
  purpose: Nir1LocalPurpose,
): unknown {
  const command = "nir1_local_conversation_create";
  const result = nir1LocalResultRecord(raw, command);
  const refused = nir1LocalRefusalResult(result, "refused", command);
  if (refused) return refused;
  if (result.status !== "created") {
    throw nir1LocalResultError(command, "status");
  }
  const { status: _status, ...view } = result;
  return {
    status: "created",
    ...(nir1LocalConversationView(view, command, purpose) as object),
  };
}

function parseNir1LocalListResult(raw: string): unknown {
  const command = "nir1_local_conversation_list";
  const result = nir1LocalResultRecord(raw, command);
  const refused = nir1LocalRefusalResult(result, "refused", command);
  if (refused) return refused;
  if (result.status !== "ok") throw nir1LocalResultError(command, "status");
  requireNir1LocalResultKeys(
    result,
    ["status", "conversations", "truncated"],
    command,
  );
  const { conversations, truncated } = result;
  if (
    !Array.isArray(conversations) ||
    conversations.length > NIR1_LOCAL_LIST_LIMIT
  ) {
    throw nir1LocalResultError(command, "conversations");
  }
  if (typeof truncated !== "boolean") {
    throw nir1LocalResultError(command, "truncated");
  }
  return {
    status: "ok",
    conversations: conversations.map((view) =>
      nir1LocalConversationView(view, command),
    ),
    truncated,
  };
}

export function requireNir1LocalConversationReadRequest(args: CommandArgs): {
  conversationId: string;
  offset: number;
  limit: number;
} {
  const command = "nir1_local_conversation_read";
  requireExactKeys(args, ["conversationId", "offset", "limit"], command);
  const offset = requireSafeInteger(args, "offset", command);
  const limit = requireSafeInteger(args, "limit", command);
  if (offset < 0 || offset > NIR1_LOCAL_MAX_OFFSET) {
    throw new Error(
      `invalid args \`offset\` for command \`${command}\`: expected 0 to ${NIR1_LOCAL_MAX_OFFSET}`,
    );
  }
  if (limit < 1 || limit > NIR1_LOCAL_READ_MAX_LIMIT) {
    throw new Error(
      `invalid args \`limit\` for command \`${command}\`: expected 1 to ${NIR1_LOCAL_READ_MAX_LIMIT}`,
    );
  }
  return {
    conversationId: requireNir1LocalId(args, "conversationId", command),
    offset,
    limit,
  };
}

function parseNir1LocalReadResult(
  raw: string,
  request: { readonly limit: number },
): unknown {
  const command = "nir1_local_conversation_read";
  const result = nir1LocalResultRecord(raw, command);
  const refused = nir1LocalRefusalResult(result, "refused", command);
  if (refused) return refused;
  if (result.status !== "ok") throw nir1LocalResultError(command, "status");
  requireNir1LocalResultKeys(
    result,
    ["status", "purpose", "rows", "total", "truncated"],
    command,
  );
  const { purpose, rows, total, truncated } = result;
  if (purpose !== "writing" && purpose !== "review") {
    throw nir1LocalResultError(command, "purpose");
  }
  if (!Array.isArray(rows) || rows.length > request.limit) {
    throw nir1LocalResultError(command, "rows");
  }
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    typeof truncated !== "boolean"
  ) {
    throw nir1LocalResultError(command, "page");
  }
  let pageBytes = 0;
  const checkedRows = rows.map((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw nir1LocalResultError(command, "row");
    }
    const row = value as CommandArgs;
    requireNir1LocalResultKeys(
      row,
      [
        "messageId",
        "kind",
        "createdAtMs",
        "text",
        "thinking",
        "attemptStatus",
        "unavailable",
      ],
      command,
    );
    if (
      typeof row.messageId !== "string" ||
      row.messageId.length === 0 ||
      utf8Bytes(row.messageId) > NIR1_LOCAL_MAX_ID_BYTES ||
      (row.kind !== "input" && row.kind !== "output") ||
      typeof row.createdAtMs !== "number" ||
      !Number.isSafeInteger(row.createdAtMs)
    ) {
      throw nir1LocalResultError(command, "row");
    }
    if (row.unavailable !== undefined) {
      // A row of stage (a) or (b) that failed its verification: no content.
      if (
        !nir1LocalClosedWord(row.unavailable) ||
        row.text !== undefined ||
        row.thinking !== undefined ||
        row.attemptStatus !== undefined
      ) {
        throw nir1LocalResultError(command, "row.unavailable");
      }
    } else if (typeof row.text !== "string") {
      throw nir1LocalResultError(command, "row.text");
    }
    if (
      row.attemptStatus !== undefined &&
      !nir1LocalClosedWord(row.attemptStatus)
    ) {
      throw nir1LocalResultError(command, "row.attemptStatus");
    }
    // `thinking` is an output's verified `thinking_blocks` (an array) only.
    if (
      row.thinking !== undefined &&
      (row.kind !== "output" || !Array.isArray(row.thinking))
    ) {
      throw nir1LocalResultError(command, "row.thinking");
    }
    pageBytes +=
      (typeof row.text === "string" ? utf8Bytes(row.text) : 0) +
      (row.thinking === undefined
        ? 0
        : utf8Bytes(JSON.stringify(row.thinking)));
    if (pageBytes > NIR1_LOCAL_READ_PAGE_BYTES) {
      throw nir1LocalResultError(command, "page bytes");
    }
    // Only the known fields leave, rebuilt.
    return {
      messageId: row.messageId,
      kind: row.kind,
      createdAtMs: row.createdAtMs,
      ...(row.text === undefined ? {} : { text: row.text }),
      ...(row.thinking === undefined ? {} : { thinking: row.thinking }),
      ...(row.attemptStatus === undefined
        ? {}
        : { attemptStatus: row.attemptStatus }),
      ...(row.unavailable === undefined
        ? {}
        : { unavailable: row.unavailable }),
    };
  });
  return { status: "ok", purpose, rows: checkedRows, total, truncated };
}

// ── DA-2b typed writers (NIR-1 DA-2b ST4-A, DR-DA2-50..53) ──────────────
// Main re-validates every request before Native: exact keys, id lengths,
// array sizes, enums and integer ranges (the same bounds as grimodex-db's
// `chat_typed_writes`, `revision_writes` and `impact_review_baselines`).

const D2B_MAX_ID_LENGTH = 256;
const D2B_MAX_PATH_LENGTH = 4096;
// Not a K3/2 threshold: one atomic deletion of a user message and every
// later message of its session (DR-DA2-56).
const D2B_MAX_MESSAGE_IDS = 10_000;
// The longest renderer key a refusal message names (DR-DA2-56).
const D2B_MAX_ECHOED_KEY_LENGTH = 64;
const D2B_MAX_TITLE_LENGTH = 4096;
const D2B_MAX_RECORD_IDS = 64;
const D2B_MAX_KEEP_COUNT = 100_000;
const D2B_MAX_HASH_LENGTH = 64;
const D2B_MAX_SNAPSHOT_JSON_BYTES = 16 * 1024 * 1024;
const D2B_RECORD_METADATA_KEYS = [
  "extractedCodex",
  "extractedSnippets",
  "insertedToEditor",
] as const;
const D2B_REVISION_ENTITY_TYPES = [
  "scene",
  "note",
  "codex_entry",
  "snippet",
] as const;

function requireD2bPayload(
  args: CommandArgs,
  keys: readonly string[],
  command: string,
): CommandArgs {
  requireExactKeys(args, ["payload"], command);
  const payload = requireRecord(args, "payload", command);
  requireExactKeys(payload, keys, command);
  return payload;
}

function requireD2bId(
  record: CommandArgs,
  key: string,
  command: string,
): string {
  const value = requireNonEmptyString(record, key, command);
  if (value.length > D2B_MAX_ID_LENGTH) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected at most ${D2B_MAX_ID_LENGTH} characters`,
    );
  }
  return value;
}

function requireD2bIdArray(
  record: CommandArgs,
  key: string,
  command: string,
  min: number,
  max: number,
): string[] {
  const values = requireArray(record, key, command);
  if (values.length < min || values.length > max) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected ${min} to ${max} ids`,
    );
  }
  return values.map((value, index) =>
    requireD2bId({ [`${key}[${index}]`]: value }, `${key}[${index}]`, command),
  );
}

function requireD2bWorkspacePath(record: CommandArgs, command: string): string {
  const value = requireNonEmptyString(record, "expectedWorkspacePath", command);
  if (value.length > D2B_MAX_PATH_LENGTH) {
    throw new Error(
      `invalid args \`expectedWorkspacePath\` for command \`${command}\`: expected at most ${D2B_MAX_PATH_LENGTH} characters`,
    );
  }
  return value;
}

function requireD2bEnum<T extends string>(
  record: CommandArgs,
  key: string,
  allowed: readonly T[],
  command: string,
): T {
  const value = requireString(record, key, command);
  if (!(allowed as readonly string[]).includes(value)) {
    throw new Error(
      `invalid args \`${key}\` for command \`${command}\`: expected one of ${allowed.join(", ")}`,
    );
  }
  return value as T;
}

function requireChatMessagesDeletePayload(args: CommandArgs): CommandArgs {
  const command = "chat_messages_delete";
  const payload = requireD2bPayload(
    args,
    ["expectedWorkspacePath", "projectId", "sessionId", "messageIds"],
    command,
  );
  return {
    expectedWorkspacePath: requireD2bWorkspacePath(payload, command),
    projectId: requireD2bId(payload, "projectId", command),
    sessionId: requireD2bId(payload, "sessionId", command),
    messageIds: requireD2bIdArray(
      payload,
      "messageIds",
      command,
      1,
      D2B_MAX_MESSAGE_IDS,
    ),
  };
}

function requireChatSessionDeletePayload(args: CommandArgs): CommandArgs {
  const command = "chat_session_delete";
  const payload = requireD2bPayload(
    args,
    ["expectedWorkspacePath", "projectId", "sessionId"],
    command,
  );
  return {
    expectedWorkspacePath: requireD2bWorkspacePath(payload, command),
    projectId: requireD2bId(payload, "projectId", command),
    sessionId: requireD2bId(payload, "sessionId", command),
  };
}

function requireChatProjectHistoryClearPayload(args: CommandArgs): CommandArgs {
  const command = "chat_project_history_clear";
  const payload = requireD2bPayload(
    args,
    ["expectedWorkspacePath", "projectId"],
    command,
  );
  return {
    expectedWorkspacePath: requireD2bWorkspacePath(payload, command),
    projectId: requireD2bId(payload, "projectId", command),
  };
}

function requireChatSessionRenamePayload(args: CommandArgs): CommandArgs {
  const command = "chat_session_rename";
  const payload = requireD2bPayload(
    args,
    ["expectedWorkspacePath", "projectId", "sessionId", "title"],
    command,
  );
  const title = requireString(payload, "title", command);
  if (title.length > D2B_MAX_TITLE_LENGTH) {
    throw new Error(
      `invalid args \`title\` for command \`${command}\`: expected at most ${D2B_MAX_TITLE_LENGTH} characters`,
    );
  }
  return {
    expectedWorkspacePath: requireD2bWorkspacePath(payload, command),
    projectId: requireD2bId(payload, "projectId", command),
    sessionId: requireD2bId(payload, "sessionId", command),
    title,
  };
}

function requireChatMessageMetadataRecordPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "chat_message_metadata_record";
  requireExactKeys(args, ["payload"], command);
  const payload = requireRecord(args, "payload", command);
  const scopeKeys = ["expectedWorkspacePath", "projectId", "messageId"];
  if (Object.hasOwn(payload, "kind")) {
    requireExactKeys(payload, [...scopeKeys, "sessionId", "kind"], command);
    return {
      kind: requireD2bEnum(
        payload,
        "kind",
        ["beginResume", "clearResuming"],
        command,
      ),
      expectedWorkspacePath: requireD2bWorkspacePath(payload, command),
      projectId: requireD2bId(payload, "projectId", command),
      sessionId: requireD2bId(payload, "sessionId", command),
      messageId: requireD2bId(payload, "messageId", command),
    };
  }
  requireExactKeys(payload, [...scopeKeys, "patch"], command);
  const patch = requireRecord(payload, "patch", command);
  const keys = Object.keys(patch);
  for (const key of keys) {
    if (!(D2B_RECORD_METADATA_KEYS as readonly string[]).includes(key)) {
      // The same typed reason Native gives (CW condition 2). The renderer's
      // key is echoed only up to a bound.
      const shown =
        key.length > D2B_MAX_ECHOED_KEY_LENGTH
          ? `${key.slice(0, D2B_MAX_ECHOED_KEY_LENGTH)}…`
          : key;
      throw new Error(
        `CHAT_WRITE_REFUSED:metadata-key-not-allowed (invalid args \`patch.${shown}\` for command \`${command}\`)`,
      );
    }
  }
  if (keys.length === 0) {
    throw new Error(
      `invalid args \`patch\` for command \`${command}\`: expected at least one record key`,
    );
  }
  const validated: CommandArgs = {};
  for (const key of keys) {
    validated[key] =
      key === "insertedToEditor"
        ? requireBoolean(patch, key, command)
        : requireD2bIdArray(patch, key, command, 0, D2B_MAX_RECORD_IDS);
  }
  return {
    expectedWorkspacePath: requireD2bWorkspacePath(payload, command),
    projectId: requireD2bId(payload, "projectId", command),
    messageId: requireD2bId(payload, "messageId", command),
    patch: validated,
  };
}

function requireRevisionCreatePayload(args: CommandArgs): CommandArgs {
  const command = "revision_create";
  const payload = requireD2bPayload(
    args,
    ["projectId", "entityType", "entityId", "content", "snapshotType"],
    command,
  );
  return {
    projectId: requireD2bId(payload, "projectId", command),
    entityType: requireD2bEnum(
      payload,
      "entityType",
      D2B_REVISION_ENTITY_TYPES,
      command,
    ),
    entityId: requireD2bId(payload, "entityId", command),
    content: requireString(payload, "content", command),
    snapshotType: requireD2bEnum(
      payload,
      "snapshotType",
      ["auto", "manual"] as const,
      command,
    ),
  };
}

function requireRevisionPrunePayload(args: CommandArgs): CommandArgs {
  const command = "revision_prune";
  const payload = requireD2bPayload(
    args,
    ["projectId", "entityType", "entityId", "keepCount"],
    command,
  );
  const keepCount = requireSafeInteger(payload, "keepCount", command);
  if (keepCount < 0 || keepCount > D2B_MAX_KEEP_COUNT) {
    throw new Error(
      `invalid args \`keepCount\` for command \`${command}\`: expected 0 to ${D2B_MAX_KEEP_COUNT}`,
    );
  }
  return {
    projectId: requireD2bId(payload, "projectId", command),
    entityType: requireD2bEnum(
      payload,
      "entityType",
      D2B_REVISION_ENTITY_TYPES,
      command,
    ),
    entityId: requireD2bId(payload, "entityId", command),
    keepCount,
  };
}

function requireProjectSnapshotDeletePayload(args: CommandArgs): CommandArgs {
  const command = "project_snapshot_delete";
  const payload = requireD2bPayload(args, ["projectId", "snapshotId"], command);
  return {
    projectId: requireD2bId(payload, "projectId", command),
    snapshotId: requireD2bId(payload, "snapshotId", command),
  };
}

function requireImpactReviewBaselineUpdateVisibilityPayload(
  args: CommandArgs,
): CommandArgs {
  const command = "impact_review_baseline_update_visibility";
  const payload = requireD2bPayload(
    args,
    [
      "projectId",
      "entryId",
      "expectedContentHash",
      "snapshotJson",
      "contentHash",
    ],
    command,
  );
  const snapshotJson = requireString(payload, "snapshotJson", command);
  if (
    new TextEncoder().encode(snapshotJson).byteLength >
    D2B_MAX_SNAPSHOT_JSON_BYTES
  ) {
    throw new Error(
      `invalid args \`snapshotJson\` for command \`${command}\`: expected at most ${D2B_MAX_SNAPSHOT_JSON_BYTES} bytes`,
    );
  }
  const hash = (key: string): string => {
    const value = requireNonEmptyString(payload, key, command);
    if (value.length > D2B_MAX_HASH_LENGTH) {
      throw new Error(
        `invalid args \`${key}\` for command \`${command}\`: expected at most ${D2B_MAX_HASH_LENGTH} characters`,
      );
    }
    return value;
  };
  return {
    projectId: requireD2bId(payload, "projectId", command),
    entryId: requireD2bId(payload, "entryId", command),
    expectedContentHash: hash("expectedContentHash"),
    snapshotJson,
    contentHash: hash("contentHash"),
  };
}

/** napi 実装済みコマンドの明示写像（Phase 3 の各バッチで追加）。 */
export const NAPI_COMMANDS: Readonly<Record<string, NapiCommandSpec>> = {
  db_execute: {
    run: async (b, a) => {
      const sql = requireString(a, "sql", "db_execute");
      const params = requirePresent(a, "params", "db_execute");
      const method = requireString(a, "method", "db_execute");
      const callerIdentity = callerIdentityWire(a);
      const ownDataRead = ownDataReadWire(a, "db_execute");
      const raw =
        callerIdentity === undefined
          ? await b.dbExecute(sql, params, method)
          : ownDataRead === undefined
            ? await b.dbExecute(sql, params, method, callerIdentity)
            : await b.dbExecute(
                sql,
                params,
                method,
                callerIdentity,
                ownDataRead,
              );
      return parseWire(raw);
    },
  },
  db_execute_batch: {
    run: async (b, a) => {
      const statements = requirePresent(a, "statements", "db_execute_batch");
      const callerIdentity = callerIdentityWire(a);
      const ownDataRead = ownDataReadWire(a, "db_execute_batch");
      const raw =
        callerIdentity === undefined
          ? await b.dbExecuteBatch(statements)
          : ownDataRead === undefined
            ? await b.dbExecuteBatch(statements, callerIdentity)
            : await b.dbExecuteBatch(statements, callerIdentity, ownDataRead);
      return parseWire(raw);
    },
  },
  narrative_runtime_policy_get: {
    run: async (b) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeRuntimePolicyGet,
          "narrativeRuntimePolicyGet",
        )(),
      ),
  },
  narrative_runtime_policy_set: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeRuntimePolicySet,
          "narrativeRuntimePolicySet",
        )(requireNarrativeRuntimePolicySetPayload(a)),
      ),
  },
  // DA-2b typed writers (DR-DA2-50..53): `internal` in the D2a route ledger.
  chat_messages_delete: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(b, b.chatMessagesDelete, "chatMessagesDelete"),
          requireChatMessagesDeletePayload(a),
          callerIdentityWire(a),
        ),
      ),
  },
  chat_session_delete: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(b, b.chatSessionDelete, "chatSessionDelete"),
          requireChatSessionDeletePayload(a),
          callerIdentityWire(a),
        ),
      ),
  },
  chat_project_history_clear: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.chatProjectHistoryClear,
            "chatProjectHistoryClear",
          ),
          requireChatProjectHistoryClearPayload(a),
          callerIdentityWire(a),
        ),
      ),
  },
  chat_session_rename: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(b, b.chatSessionRename, "chatSessionRename"),
          requireChatSessionRenamePayload(a),
          callerIdentityWire(a),
        ),
      ),
  },
  chat_message_metadata_record: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.chatMessageMetadataRecord,
            "chatMessageMetadataRecord",
          ),
          requireChatMessageMetadataRecordPayload(a),
          callerIdentityWire(a),
        ),
      ),
  },
  revision_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.revisionCreate,
          "revisionCreate",
        )(requireRevisionCreatePayload(a)),
      ),
  },
  revision_prune: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.revisionPrune,
          "revisionPrune",
        )(requireRevisionPrunePayload(a)),
      ),
  },
  project_snapshot_delete: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.projectSnapshotDelete,
          "projectSnapshotDelete",
        )(requireProjectSnapshotDeletePayload(a)),
      ),
  },
  impact_review_baseline_update_visibility: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.impactReviewBaselineUpdateVisibility,
          "impactReviewBaselineUpdateVisibility",
        )(requireImpactReviewBaselineUpdateVisibilityPayload(a)),
      ),
  },
  editor_sticky_list: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.editorStickyList,
          "editorStickyList",
        )(
          requireNonEmptyString(a, "projectId", "editor_sticky_list"),
          requireNonEmptyString(a, "documentKey", "editor_sticky_list"),
        ),
      ),
  },
  editor_sticky_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.editorStickyCreate,
          "editorStickyCreate",
        )(requireEditorStickyCreatePayload(a)),
      ),
  },
  editor_sticky_update: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.editorStickyUpdate,
          "editorStickyUpdate",
        )(requireEditorStickyUpdatePayload(a)),
      ),
  },
  editor_sticky_delete: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.editorStickyDelete,
        "editorStickyDelete",
      )(requireEditorStickyDeletePayload(a));
      return null;
    },
  },
  lint_ignore_list: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintIgnoreList,
          "lintIgnoreList",
        )(requireNonEmptyString(a, "projectId", "lint_ignore_list")),
      ),
  },
  lint_ignore_list_scene: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintIgnoreListScene,
          "lintIgnoreListScene",
        )(
          requireNonEmptyString(a, "projectId", "lint_ignore_list_scene"),
          requireNonEmptyString(a, "sceneId", "lint_ignore_list_scene"),
        ),
      ),
  },
  lint_ignore_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintIgnoreCreate,
          "lintIgnoreCreate",
        )(requireLintIgnoreCreatePayload(a)),
      ),
  },
  lint_ignore_delete: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.lintIgnoreDelete,
        "lintIgnoreDelete",
      )(
        requireNonEmptyString(a, "projectId", "lint_ignore_delete"),
        requireNonEmptyString(a, "id", "lint_ignore_delete"),
      );
      return null;
    },
  },
  lint_ignore_copy: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintIgnoreCopy,
          "lintIgnoreCopy",
        )(requireLintIgnoreCopyPayload(a)),
      ),
  },
  lint_ignore_move: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintIgnoreMove,
          "lintIgnoreMove",
        )(requireLintIgnoreMovePayload(a)),
      ),
  },
  lint_term_dictionary_list: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintTermDictionaryList,
          "lintTermDictionaryList",
        )(requireNonEmptyString(a, "projectId", "lint_term_dictionary_list")),
      ),
  },
  lint_term_dictionary_insert: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintTermDictionaryInsert,
          "lintTermDictionaryInsert",
        )(requireLintTermDictionaryPayload(a, "lint_term_dictionary_insert")),
      ),
  },
  lint_term_dictionary_update: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintTermDictionaryUpdate,
          "lintTermDictionaryUpdate",
        )(requireLintTermDictionaryPayload(a, "lint_term_dictionary_update")),
      ),
  },
  lint_term_dictionary_set_enabled: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.lintTermDictionarySetEnabled,
          "lintTermDictionarySetEnabled",
        )(
          requireNonEmptyString(
            a,
            "projectId",
            "lint_term_dictionary_set_enabled",
          ),
          requireNonEmptyString(a, "id", "lint_term_dictionary_set_enabled"),
          requireBoolean(a, "enabled", "lint_term_dictionary_set_enabled"),
          requireSafeInteger(
            a,
            "updatedAt",
            "lint_term_dictionary_set_enabled",
          ),
        ),
      ),
  },
  lint_term_dictionary_delete: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.lintTermDictionaryDelete,
        "lintTermDictionaryDelete",
      )(
        requireNonEmptyString(a, "projectId", "lint_term_dictionary_delete"),
        requireNonEmptyString(a, "id", "lint_term_dictionary_delete"),
      );
      return null;
    },
  },
  event_get_version: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventGetVersion,
          "eventGetVersion",
        )(
          requireNonEmptyString(a, "projectId", "event_get_version"),
          requireNonEmptyString(a, "eventId", "event_get_version"),
        ),
      ),
  },
  // Codex 関係の抽出の記録がある関係の番号だけを返す（作者本人の作品内の読み取り、番号のみ）。
  codex_relation_extraction_record_ids: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.codexRelationExtractionRecordIds,
          "codexRelationExtractionRecordIds",
        )(
          requireStateId(
            a,
            "projectId",
            "codex_relation_extraction_record_ids",
          ),
        ),
      ),
  },
  // 年表の出来事の取り込み記録と今の出来事の比較（作者本人の作品内の読み取り、DR-SRA1-S6-9）。
  // 読み取りだけ。projectId・eventId は、履歴の id と同じ規則（requireStateId）で main が検査し、
  // 空白・制御文字・lone surrogate・256 バイト超を Native へ渡す前に拒む。
  chronicle_event_record_comparison: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.chronicleEventRecordComparison,
          "chronicleEventRecordComparison",
        )(
          // 識別子の検査は、履歴の id の規則と同じものを意図して共有する。
          requireStateId(a, "projectId", "chronicle_event_record_comparison"),
          requireStateId(a, "eventId", "chronicle_event_record_comparison"),
        ),
      ),
  },
  // 年表の AI 抽出を通って取り込まれた出来事の一覧（監査 ZIP 用の作者本人の読み取り）。読み取りだけ。
  chronicle_ai_event_list: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.chronicleAiEventList,
          "chronicleAiEventList",
        )(requireStateId(a, "projectId", "chronicle_ai_event_list")),
      ),
  },
  author_declaration_summary: {
    run: async (b, a) => {
      const command = "author_declaration_summary";
      const projectId = requireStateId(a, "projectId", command);
      const read = requireNapiMethod(
        b,
        b.authorDeclarationSummary,
        "authorDeclarationSummary",
      );
      try {
        const value = requireRecord(
          { result: parseWire(await read(projectId)) },
          "result",
          command,
        );
        const reasons = requireRecord(value, "notComparableByReason", command);
        const counts = <K extends string>(
          record: CommandArgs,
          keys: K[],
        ): record is CommandArgs & Record<K, number> =>
          keys.every((key) => {
            const n = record[key];
            return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
          });
        if (
          Object.keys(value).length === 17 &&
          Object.keys(reasons).length === 6 &&
          counts(value, [
            "notHandMade",
            "undeterminable",
            "notCounted",
            "fieldsUndeterminable",
            "matchedConfirmed",
            "matchedNotConfirmed",
            "textSame",
            "titleOnlyDiffers",
            "noteOnlyDiffers",
            "titleAndNoteDiffer",
            "textNotComparable",
            "titleCompared",
            "noteCompared",
            "candidatePending",
            "notComparable",
            "declarationOnly",
          ]) &&
          counts(reasons, [
            "sceneNotInScope",
            "runNotCompleted",
            "sceneNotInSnapshot",
            "bodyVersionMismatch",
            "unknown",
            "noBoundScene",
          ])
        ) {
          // 各値が安全な整数でも、合計はその範囲を超えうる。
          const title = BigInt(value.titleOnlyDiffers);
          const note = BigInt(value.noteOnlyDiffers);
          const both = BigInt(value.titleAndNoteDiffer);
          const comparable = BigInt(value.textSame) + title + note + both;
          const total = comparable + BigInt(value.textNotComparable);
          if (
            total ===
              BigInt(value.matchedConfirmed) +
                BigInt(value.matchedNotConfirmed) &&
            title + both <= value.titleCompared &&
            note + both <= value.noteCompared &&
            value.titleCompared <= comparable &&
            value.noteCompared <= comparable
          )
            return value;
        }
      } catch {
        // Native の例外と不正な応答は同じ固定の失敗にする。
      }
      throw new Error("AUTHOR_DECLARATION_SUMMARY_FAILED");
    },
  },
  event_set_participants: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventSetParticipants,
          "eventSetParticipants",
        )(requireEventSetParticipantsPayload(a)),
      ),
  },
  project_calendar_upsert: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.projectCalendarUpsert,
          "projectCalendarUpsert",
        )(requireProjectCalendarUpsertPayload(a)),
      ),
  },
  authorship_replace_lane: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.authorshipReplaceLane,
        "authorshipReplaceLane",
      )(requireAuthorshipReplaceLanePayload(a));
      return null;
    },
  },
  entity_tags_set: {
    run: async (b, a) => {
      const version = await requireNapiMethod(
        b,
        b.entityTagsSet,
        "entityTagsSet",
      )(requireEntityTagsSetPayload(a));
      if (version === null) return null;
      if (!Number.isSafeInteger(version) || version <= 0) {
        throw new Error("entity_tags_set: invalid written version");
      }
      return version;
    },
  },
  codex_rename_undo: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.codexRenameUndo,
          "codexRenameUndo",
        )(requireCodexRenameUndoPayload(a)),
      ),
  },
  codex_rename_apply: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.codexRenameApply,
          "codexRenameApply",
        )(requireCodexRenameApplyPayload(a)),
      ),
  },
  scan_staging_project_create: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.scanStagingProjectCreate,
        "scanStagingProjectCreate",
      )(requireScanStagingProjectCreatePayload(a));
      return null;
    },
  },
  scan_staging_project_publish: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.scanStagingProjectPublish,
          "scanStagingProjectPublish",
        )(requireScanStagingProjectPublishPayload(a)),
      ),
  },
  project_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.projectCreate,
          "projectCreate",
        )(requireProjectCreatePayload(a)),
      ),
  },
  project_patch: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.projectPatch,
          "projectPatch",
        )(requireProjectPatchPayload(a)),
      ),
  },
  project_delete: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.projectDelete,
        "projectDelete",
      )(requireProjectDeletePayload(a));
      return null;
    },
  },
  ai_tree_dialog_apply: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.aiTreePlanApply,
          "aiTreePlanApply",
        )(requireAiTreePlanApplyPayload(a, "ai_tree_dialog_apply")),
      ),
  },
  ai_tree_plan_apply: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.aiTreePlanApply,
          "aiTreePlanApply",
        )(requireAiTreePlanApplyPayload(a, "ai_tree_plan_apply")),
      ),
  },
  ai_tree_plan_undo: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.aiTreePlanUndo,
          "aiTreePlanUndo",
        )(requireAiTreePlanUndoPayload(a)),
      ),
  },
  tree_node_create: {
    run: async (b, a) =>
      parseLinkResponse(
        await requireNapiMethod(
          b,
          b.treeNodeCreate,
          "treeNodeCreate",
        )(requireTreeNodeCreatePayload(a)),
      ),
  },
  tree_node_delete: {
    run: async (b, a) =>
      parseLinkResponse(
        await requireNapiMethod(
          b,
          b.treeNodeDelete,
          "treeNodeDelete",
        )(requireTreeNodeDeletePayload(a)),
      ),
  },
  tree_node_patch: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.treeNodePatch,
          "treeNodePatch",
        )(requireTreeNodePatchPayload(a)),
      ),
  },
  temporal_scene_patch: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.temporalScenePatch,
          "temporalScenePatch",
        )(requireTemporalScenePatchPayload(a)),
      ),
  },
  map_write_bundle: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.mapWriteBundle,
          "mapWriteBundle",
        )(requireMapWritePayload(a)),
      ),
  },
  project_snapshot_create: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.projectSnapshotCreate,
        "projectSnapshotCreate",
      )(requireProjectSnapshotCreatePayload(a));
      return null;
    },
  },
  project_snapshot_restore_context: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.projectSnapshotRestoreContext,
          "projectSnapshotRestoreContext",
        )(
          requireNonEmptyString(
            a,
            "projectId",
            "project_snapshot_restore_context",
          ),
          requireNonEmptyString(
            a,
            "snapshotId",
            "project_snapshot_restore_context",
          ),
          requireProjectSnapshotScopes(
            a,
            "scopes",
            "project_snapshot_restore_context",
          ),
        ),
      ),
  },
  project_snapshot_apply_restore: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.projectSnapshotApplyRestore,
          "projectSnapshotApplyRestore",
        )(requireProjectSnapshotApplyPayload(a)),
      ),
  },
  revision_scene_restore: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.revisionSceneRestore,
          "revisionSceneRestore",
        )(requireRevisionSceneRestorePayload(a)),
      ),
  },
  save_scene_body_bundle: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.saveSceneBodyBundle,
          "saveSceneBodyBundle",
        )(
          requireSceneBodyBundlePayload(
            requireRecord(a, "payload", "save_scene_body_bundle"),
            "save_scene_body_bundle",
          ),
        ),
      ),
  },
  runtime_performance_seed: {
    run: async (b, a) => {
      const { ownerToken, payload } = requireRuntimePerformanceSeedArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.runtimePerformanceSeed,
          "runtimePerformanceSeed",
        )(ownerToken, payload),
      );
    },
  },
  vacuum_database: {
    run: async (b) => {
      await b.vacuumDatabase();
      return null;
    },
  },
  open_workspace: {
    run: async (b, a) =>
      parseWire(
        await b.openWorkspace(requireString(a, "path", "open_workspace")),
      ),
  },
  validate_workspace_path: {
    run: (b, a) =>
      Promise.resolve(
        b.validateWorkspacePath(
          requireString(a, "path", "validate_workspace_path"),
        ),
      ),
  },
  list_backups: {
    run: async (b) =>
      parseWire(await requireNapiMethod(b, b.listBackups, "listBackups")()),
  },
  restore_backup: {
    run: async (b, a) => {
      const wire = await requireNapiMethod(
        b,
        b.restoreBackup,
        "restoreBackup",
      )(requireBackupFileName(a));
      return parseWorkspaceRestoreOutcome(wire);
    },
  },
  list_recovery_candidates: {
    run: async (b) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.listRecoveryCandidates,
          "listRecoveryCandidates",
        )(),
      ),
  },
  verify_recovery_candidate: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.verifyRecoveryCandidate,
          "verifyRecoveryCandidate",
        )(requireRecoveryCandidateId(a, "verify_recovery_candidate")),
      ),
  },
  restore_recovery_candidate: {
    run: async (b, a) => {
      await requireNapiMethod(
        b,
        b.restoreRecoveryCandidate,
        "restoreRecoveryCandidate",
      )(requireRecoveryCandidateId(a, "restore_recovery_candidate"));
      return null;
    },
  },
  quarantine_live_database: {
    run: async (b) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.quarantineLiveDatabase,
          "quarantineLiveDatabase",
        )(),
      ),
  },
  export_safe_mode_diagnostics: {
    run: async (b) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.exportSafeModeDiagnostics,
          "exportSafeModeDiagnostics",
        )(),
      ),
  },
  get_global_settings: {
    run: async (b) => parseWire(await b.getGlobalSettings()),
  },
  save_global_settings: {
    // Tauri の unit 返りコマンドは null を resolve する（ワイヤ同形）
    run: async (b, a) => {
      const settings = requirePresent(a, "settings", "save_global_settings");
      await assertAgentSettingChangesValid(b, settings);
      await b.saveGlobalSettings(settings);
      return null;
    },
  },
  seed_sample_workspace: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.seedSampleWorkspace,
          "seedSampleWorkspace",
        )(
          requireString(a, "language", "seed_sample_workspace"),
          requireString(a, "aiPolicy", "seed_sample_workspace"),
        ),
      ),
  },
  import_web_editor_workspace: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.importWebEditorWorkspace,
          "importWebEditorWorkspace",
        )(requireString(a, "handoffJson", "import_web_editor_workspace")),
      ),
  },
  timelapse_append_batch: {
    run: async (b, a) =>
      parseWire(
        await b.timelapseAppendBatch(
          requireString(a, "projectId", "timelapse_append_batch"),
          requireString(a, "sessionId", "timelapse_append_batch"),
          requirePublicTimelapseAppendEvents(a, "timelapse_append_batch"),
          requireCanonicalPositiveDecimalString(
            a,
            "expectedAuthorityInstanceId",
            "timelapse_append_batch",
          ),
        ),
      ),
  },
  timelapse_genesis_baselines_append: {
    run: async (b, a) => {
      const input = requireTimelapseGenesisBaselinesAppendArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.timelapseGenesisBaselinesAppend,
          "timelapseGenesisBaselinesAppend",
        )(
          input.expectedWorkspacePath,
          input.projectId,
          input.kind,
          input.entityIds,
          input.anchorTimestamp,
        ),
      );
    },
  },
  timelapse_body_baselines_append: {
    run: async (b, a) => {
      const input = requireTimelapseBodyBaselinesAppendArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.timelapseBodyBaselinesAppend,
          "timelapseBodyBaselinesAppend",
        )(
          input.expectedWorkspacePath,
          input.projectId,
          input.targets,
          input.expectedAnchorSequence,
        ),
      );
    },
  },
  timelapse_history_purge: {
    run: async (b, a) => {
      const input = requireTimelapseHistoryPurgeArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.timelapseHistoryPurge,
          "timelapseHistoryPurge",
        )(input.expectedWorkspacePath, input.projectId),
      );
    },
  },
  author_memory_settings_get: {
    run: async (b, a) => {
      const scope = authorMemoryScope(a, "author_memory_settings_get");
      return parseWire(
        await requireNapiMethod(
          b,
          b.authorMemorySettingsGet,
          "authorMemorySettingsGet",
        )(...scope),
      );
    },
  },
  author_memory_setting_set: {
    run: async (b, a) => {
      const scope = authorMemoryScope(a, "author_memory_setting_set", "change");
      if (!isAuthorMemorySettingChange(a.change))
        throw new Error("invalid author memory setting");
      return parseWire(
        await requireNapiMethod(
          b,
          b.authorMemorySettingSet,
          "authorMemorySettingSet",
        )(...scope, a.change),
      );
    },
  },
  author_memory_note_get: {
    run: async (b, a) => {
      const scope = authorMemoryScope(a, "author_memory_note_get");
      return parseWire(
        await requireNapiMethod(
          b,
          b.authorMemoryNoteGet,
          "authorMemoryNoteGet",
        )(...scope),
      );
    },
  },
  author_memory_note_set: {
    run: async (b, a) => {
      const scope = authorMemoryScope(a, "author_memory_note_set", "note");
      if (a.note !== null && typeof a.note !== "string")
        throw new Error("invalid author memory note");
      return parseWire(
        await requireNapiMethod(
          b,
          b.authorMemoryNoteSet,
          "authorMemoryNoteSet",
        )(...scope, a.note),
      );
    },
  },
  author_memory_observations_clear: {
    run: async (b, a, d) => {
      const scope = authorMemoryScope(
        a,
        "author_memory_observations_clear",
        "threadId",
      );
      const threadId = requireNonEmptyString(
        a,
        "threadId",
        "author_memory_observations_clear",
      );
      const clear = () =>
        requireNapiMethod(
          b,
          b.authorMemoryObservationsClear,
          "authorMemoryObservationsClear",
        )(...scope, threadId);
      return parseWire(
        await (d.withObservationClear
          ? d.withObservationClear(scope[1], threadId, clear)
          : clear()),
      );
    },
  },
  timelapse_enabled_set: {
    run: async (b, a) => {
      const input = requireTimelapseEnabledSetArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.timelapseEnabledSet,
          "timelapseEnabledSet",
        )(input.expectedWorkspacePath, input.projectId, input.enabled),
      );
    },
  },
  timelapse_layout_snapshot_record: {
    run: async (b, a) => {
      const input = requireTimelapseLayoutSnapshotRecordArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.timelapseLayoutSnapshotRecord,
          "timelapseLayoutSnapshotRecord",
        )(
          input.expectedWorkspacePath,
          input.projectId,
          input.payload,
          input.expectedAnchorSequence,
        ),
      );
    },
  },
  ai_audit_append_batch: {
    run: (b, a) => runAiAuditAppendBatch(b, a),
  },
  ai_audit_read_snapshot: {
    run: async (b, a) =>
      parseWire(
        await b.aiAuditReadSnapshot(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "ai_audit_read_snapshot",
          ),
          requireAiAuditProjectId(a, "ai_audit_read_snapshot"),
          optionalNonNegativeSafeInteger(
            a,
            "afterSequence",
            "ai_audit_read_snapshot",
          ),
          optionalNonNegativeSafeInteger(
            a,
            "highWaterSequence",
            "ai_audit_read_snapshot",
          ),
          optionalAiAuditPageLimit(a, "ai_audit_read_snapshot"),
        ),
      ),
  },
  ai_audit_verify: {
    run: async (b, a) =>
      parseWire(
        await b.aiAuditVerify(
          requireNonEmptyString(a, "expectedWorkspacePath", "ai_audit_verify"),
          requireAiAuditProjectId(a, "ai_audit_verify"),
          optionalNonNegativeSafeInteger(
            a,
            "highWaterSequence",
            "ai_audit_verify",
          ),
        ),
      ),
  },
  // IME 連携 Phase 2。status は napi の JSON 文字列を typed renderer の
  // camelCase object に戻し、unit コマンドは null を返す。
  ime_export_refresh: {
    run: async (b, a) =>
      parseWire(
        await b.imeExportRefresh(
          requireString(a, "projectId", "ime_export_refresh"),
          requireString(a, "expectedWorkspacePath", "ime_export_refresh"),
          requirePresent(a, "options", "ime_export_refresh"),
        ),
      ),
  },
  ime_export_set_active_project: {
    run: async (b, a) =>
      parseWire(
        await b.imeExportSetActiveProject(
          nullableString(a, "projectId", "ime_export_set_active_project"),
          nullableString(
            a,
            "expectedWorkspacePath",
            "ime_export_set_active_project",
          ),
          requireString(a, "mode", "ime_export_set_active_project"),
        ),
      ),
  },
  ime_export_get_status: {
    run: async (b, a) =>
      parseWire(
        await b.imeExportGetStatus(
          requireString(a, "mode", "ime_export_get_status"),
        ),
      ),
  },
  ime_export_clear_all: {
    run: async (b) => {
      await b.imeExportClearAll();
      return null;
    },
  },
  ime_export_remove_project: {
    run: async (b, a) => {
      await b.imeExportRemoveProject(
        requireString(a, "projectId", "ime_export_remove_project"),
        requireString(a, "expectedWorkspacePath", "ime_export_remove_project"),
      );
      return null;
    },
  },
  // trash_bin commands（起動時の trash_bin_list IPC_UNIMPLEMENTED 修正 +
  // structural restore の Native atomic aggregate）。
  // Tauri 側 fn 署名（src-tauri/src/commands/trash_bin.rs）との対応:
  //   create(payload: TrashBinCreatePayload) — struct 内は serde rename_all の
  //   camelCase に合わせ、控えの受け取り ID を検査する
  //   list(project_id, limit: Option<i64>) / delete(id) / clear_all(project_id)
  //   prune(project_id, retention_days, max_count)
  trash_bin_create: {
    run: async (b, a) =>
      parseWire(
        await b.trashBinCreate(
          checkedLinkRequest(
            requireRecord(a, "payload", "trash_bin_create"),
            "trash_bin_create",
          ),
        ),
      ),
  },
  trash_bin_restore: {
    run: async (b, a) =>
      parseLinkResponse(
        await b.trashBinRestore(requireTrashBinRestorePayload(a)),
      ),
  },
  trash_bin_list: {
    run: async (b, a) =>
      parseWire(
        await b.trashBinList(
          requireString(a, "projectId", "trash_bin_list"),
          optionalNumber(a, "limit", "trash_bin_list"),
        ),
      ),
  },
  trash_bin_delete: {
    // Tauri の unit 返りコマンドは null を resolve する（ワイヤ同形）
    run: async (b, a) => {
      await b.trashBinDelete(requireString(a, "id", "trash_bin_delete"));
      return null;
    },
  },
  trash_bin_clear_all: {
    run: async (b, a) => {
      await b.trashBinClearAll(
        requireString(a, "projectId", "trash_bin_clear_all"),
      );
      return null;
    },
  },
  trash_bin_prune: {
    run: async (b, a) =>
      parseWire(
        await b.trashBinPrune(
          requireString(a, "projectId", "trash_bin_prune"),
          requireNumber(a, "retentionDays", "trash_bin_prune"),
          requireNumber(a, "maxCount", "trash_bin_prune"),
        ),
      ),
  },
  // integrity / FTS 6 コマンド（Phase 3 バッチ1 — 実装本体は grimodex-db の
  // Database メソッドを Tauri と共用。コード移動なしの直接写像）。
  // Tauri 側 fn 署名（src-tauri/src/commands/integrity.rs）:
  //   fts_optimize() / fts_rebuild() / fts_rebuild_en() /
  //   fts_search(project_id, query, scope, limit: u32) /
  //   integrity_check(project_id) / repair_integrity(payload)
  fts_optimize: {
    run: async (b) => {
      await b.ftsOptimize();
      return null;
    },
  },
  fts_rebuild: {
    run: async (b) => {
      await b.ftsRebuild();
      return null;
    },
  },
  fts_rebuild_en: {
    run: async (b) => {
      await b.ftsRebuildEn();
      return null;
    },
  },
  // 画面専用の scope: snippets_ui は言及を含む断片を検索し、all_ui は all の断片だけを同じ扱いにする。
  fts_search: {
    run: async (b, a) =>
      parseWire(
        await b.ftsSearch(
          requireString(a, "projectId", "fts_search"),
          requireString(a, "query", "fts_search"),
          requireString(a, "scope", "fts_search"),
          requireNumber(a, "limit", "fts_search"),
        ),
      ),
  },
  integrity_check: {
    run: async (b, a) =>
      parseWire(
        await b.integrityCheck(
          requireString(a, "projectId", "integrity_check"),
        ),
      ),
  },
  repair_integrity: {
    run: async (b, a) => {
      const command = "repair_integrity";
      const payload = requireRecord(a, "payload", command);
      for (const key of [
        "projectId",
        "requestId",
        "sessionId",
        "eventUid",
        "occurredAt",
      ]) {
        requireNonEmptyString(payload, key, command);
      }
      return parseWire(await b.repairIntegrity(payload));
    },
  },
  // lint / reorder / fonts（Phase 3 バッチ1b — grimodex-lint / grimodex-fonts
  // を Tauri と共用）。Tauri 側 fn 署名:
  //   lint_text(blocks, language, scope, config, disables: Option<…>) —
  //     エラーは LintError の {type,data} object（napi は reason に JSON を
  //     載せるため、ここで parse して WireErrorValue へ復元する）
  //   segment_bunsetsu(text) / list_system_fonts()
  lint_text: {
    run: async (b, a) => {
      try {
        return parseWire(
          await b.lintText(
            requirePresent(a, "blocks", "lint_text"),
            requireString(a, "language", "lint_text"),
            requirePresent(a, "scope", "lint_text"),
            requirePresent(a, "config", "lint_text"),
            a.disables,
          ),
        );
      } catch (e) {
        throw restoreLintWireError(e);
      }
    },
  },
  segment_bunsetsu: {
    run: async (b, a) =>
      parseWire(
        await b.segmentBunsetsu(requireString(a, "text", "segment_bunsetsu")),
      ),
  },
  list_system_fonts: {
    run: async (b) => parseWire(await b.listSystemFonts()),
  },
  // Codex 名寄せマッチャ（Phase 3 バッチ1c — grimodex-core::codex_matching を
  // Tauri と共用）。Tauri 側 fn 署名（src-tauri/src/codex_matching.rs）:
  //   codex_rebuild_matcher(entries: Vec<MatchEntry>) — {entries} を素通し
  //   codex_match_text(text, exclude_entry_ids) — camelCase excludeEntryIds
  codex_rebuild_matcher: {
    run: async (b, a) =>
      b.codexRebuildMatcher(
        requirePresent(a, "entries", "codex_rebuild_matcher"),
      ),
  },
  codex_match_text: {
    run: async (b, a) => {
      const exclude = a.excludeEntryIds;
      const excludeIds = Array.isArray(exclude)
        ? exclude.filter((e): e is string => typeof e === "string")
        : [];
      return parseWire(
        await b.codexMatchText(
          requireString(a, "text", "codex_match_text"),
          excludeIds,
          requireString(a, "matcherKey", "codex_match_text"),
        ),
      );
    },
  },
  // 履歴の一覧（DR-M3-68、I2）。読み取りだけ。画面からは呼ばない（製品未接続）。
  // 引数を先に検査してから、version skew を requireNapiMethod で明示エラーにする。
  codex_state_history_list: {
    run: async (b, a) => {
      const projectId = requireStateId(
        a,
        "projectId",
        "codex_state_history_list",
      );
      const entryId = requireStateId(a, "entryId", "codex_state_history_list");
      const includeDeleted = requireBoolean(
        a,
        "includeDeleted",
        "codex_state_history_list",
      );
      const limit = requireIntegerInRange(
        a,
        "limit",
        1,
        100,
        "codex_state_history_list",
      );
      const cursor = requireNullableUtf8String(
        a,
        "cursor",
        4096,
        "codex_state_history_list",
      );
      return parseWire(
        await requireNapiMethod(
          b,
          b.codexStateHistoryList,
          "codexStateHistoryList",
        )(projectId, entryId, includeDeleted, limit, cursor),
      );
    },
  },
  // Codex 未確定候補 (Phase 3 Batch 4)。Tauri 側 Option<usize> は main 境界で
  // u32 に狭めて検証し、native は開始時に active DB を pin してから解析する。
  extract_codex_candidates: {
    run: async (b, a) =>
      parseWire(
        await b.extractCodexCandidates(
          requireString(a, "projectId", "extract_codex_candidates"),
          optionalUnsignedInteger(a, "minCount", "extract_codex_candidates"),
        ),
      ),
  },
  extract_codex_entity_seeds: {
    run: async (b, a) => {
      const request = requireExtractCodexEntitySeedsRequest(a);
      return parseEntitySeedWire(
        await requireNapiMethod(
          b,
          b.extractCodexEntitySeeds,
          "extractCodexEntitySeeds",
        )(request),
      );
    },
  },
  // Semantic Phase 3 Batch 4。native methodsはversion skewを許容する構造型にし、
  // 実行時は必ず存在検証する。JSON文字列をparseしてTauri invokeと同じwireへ戻す。
  semantic_download_model: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.semanticDownloadModel,
          "semanticDownloadModel",
        )(requireString(a, "language", "semantic_download_model")),
      ),
  },
  semantic_cancel_background: {
    run: async (b) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.semanticCancelBackground,
          "semanticCancelBackground",
        )(),
      ),
  },
  semantic_index_scene: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(b, b.semanticIndexScene, "semanticIndexScene")(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "semantic_index_scene",
          ),
          requireNonEmptyString(a, "projectId", "semantic_index_scene"),
          requireString(a, "sceneId", "semantic_index_scene"),
        ),
      ),
  },
  semantic_search: {
    run: async (b, a) => {
      if ("verify" in a) {
        return parseWire(
          await requireNapiMethod(
            b,
            b.semanticVerifyRecall,
            "semanticVerifyRecall",
          )(
            requireNonEmptyString(
              a,
              "expectedWorkspacePath",
              "semantic_search",
            ),
            requireNonEmptyString(a, "projectId", "semantic_search"),
            requireRecallKeys(a),
          ),
        );
      }
      return parseWire(
        await requireNapiMethod(b, b.semanticSearch, "semanticSearch")(
          requireNonEmptyString(a, "expectedWorkspacePath", "semantic_search"),
          requireString(a, "projectId", "semantic_search"),
          requireString(a, "query", "semantic_search"),
          requireUnsignedInteger(a, "limit", "semantic_search"),
          optionalString(a, "sceneScope", "semantic_search"),
          optionalBoolean(a, "descriptionMode", "semantic_search"),
        ),
      );
    },
  },
  related_scenes_begin: {
    run: async (b, a) =>
      parseRelatedScenesBeginResponse(
        await callPublicationEntry1(
          requireNapiMethod(b, b.relatedScenesBegin, "relatedScenesBegin"),
          requireRelatedScenesBeginRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  chat_agent_ir_select: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.chatAgentIrSelect,
          "chatAgentIrSelect",
        )(requireChatAgentIrSelectRequest(a)),
      ),
  },
  related_scenes_continue: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry2(
          requireNapiMethod(
            b,
            b.relatedScenesContinue,
            "relatedScenesContinue",
          ),
          requireNonEmptyString(a, "ownerKey", "related_scenes_continue"),
          requireNonEmptyString(
            a,
            "operationTicket",
            "related_scenes_continue",
          ),
          callerIdentityWire(a),
        ),
      ),
  },
  related_scenes_graph_continue: {
    run: async (b, a) => {
      const [ownerKey, request] = requireRelatedScenesGraphContinueRequest(a);
      return parseWire(
        await callPublicationEntry2(
          requireNapiMethod(
            b,
            b.relatedScenesGraphContinue,
            "relatedScenesGraphContinue",
          ),
          ownerKey,
          request,
          callerIdentityWire(a),
        ),
      );
    },
  },
  related_scenes_release: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.relatedScenesRelease,
          "relatedScenesRelease",
        )(
          requireNonEmptyString(a, "ownerKey", "related_scenes_release"),
          requireNonEmptyString(a, "operationTicket", "related_scenes_release"),
        ),
      ),
  },
  nir1_evidence_qualify: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry2(
          requireNapiMethod(b, b.nir1EvidenceQualify, "nir1EvidenceQualify"),
          requireNonEmptyString(a, "ownerKey", "nir1_evidence_qualify"),
          requireNonEmptyString(
            a,
            "navigationIdentity",
            "nir1_evidence_qualify",
          ),
          callerIdentityWire(a),
        ),
      ),
  },
  nir1_pack_context: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.nir1PackContext,
          "nir1PackContext",
        )(requireNir1PackingRequest(a)),
      ),
  },
  nir1_entity_relation_revision_create: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNir1EntityRelationRevisionCreateRequest(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.nir1EntityRelationRevisionCreate,
          "nir1EntityRelationRevisionCreate",
        )(payload, workspaceBinding),
      );
    },
  },
  nir1_entity_relation_revision_prepare: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNir1EntityRelationRevisionPrepareRequest(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.nir1EntityRelationRevisionPrepare,
          "nir1EntityRelationRevisionPrepare",
        )(payload, workspaceBinding),
      );
    },
  },
  nir1_change_review_read: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(b, b.nir1ChangeReviewRead, "nir1ChangeReviewRead"),
          requireNir1ChangeReviewReadRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  nir1_entity_relation_bulk_review_list: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.nir1EntityRelationBulkReviewList,
            "nir1EntityRelationBulkReviewList",
          ),
          requireNir1EntityRelationBulkReviewList(a),
          callerIdentityWire(a),
        ),
      ),
  },
  nir1_entity_relation_revision_read: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.nir1EntityRelationRevisionRead,
            "nir1EntityRelationRevisionRead",
          ),
          requireNir1EntityRelationRevisionReadRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  nir1_entity_relation_approved_codex_filter: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.nir1EntityRelationApprovedCodexFilter,
            "nir1EntityRelationApprovedCodexFilter",
          ),
          requireNir1EntityRelationApprovedCodexFilterRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  nir1_entity_relation_revision_read_current: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.nir1EntityRelationRevisionReadCurrent,
            "nir1EntityRelationRevisionReadCurrent",
          ),
          requireNir1EntityRelationRevisionCurrentReadRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  nir1_entity_relation_revision_restore: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.nir1EntityRelationRevisionRestore,
            "nir1EntityRelationRevisionRestore",
          ),
          requireNir1EntityRelationRevisionRestoreRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  chronicle_temporal_inputs_read: {
    run: async (b, a) =>
      requireChronicleTemporalInputsResponse(
        parseWire(
          await callPublicationEntry1(
            requireNapiMethod(
              b,
              b.chronicleTemporalInputsRead,
              "chronicleTemporalInputsRead",
            ),
            requireChronicleTemporalInputsRequest(a),
            callerIdentityWire(a),
          ),
        ),
      ),
  },
  narrative_scene_scope_read: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.narrativeSceneScopeRead,
            "narrativeSceneScopeRead",
          ),
          requireSceneScopeReadRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  narrative_scene_scope_update: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.narrativeSceneScopeUpdate,
            "narrativeSceneScopeUpdate",
          ),
          requireSceneScopeMutationRequest(a, "narrative_scene_scope_update"),
          callerIdentityWire(a),
        ),
      ),
  },
  narrative_scene_body_declaration_declare: {
    run: async (b, a) => {
      const call = requireNapiMethod(
        b,
        b.narrativeSceneBodyDeclarationDeclare,
        "narrativeSceneBodyDeclarationDeclare",
      );
      const request = requireBodyDeclarationRequest(
        a,
        "narrative_scene_body_declaration_declare",
      );
      const callerIdentity = callerIdentityWire(a);
      const grant = mainGrantSidecarWire(a);
      return parseWire(
        grant === undefined
          ? await callPublicationEntry1(call, request, callerIdentity)
          : await call(request, callerIdentity, grant),
      );
    },
  },
  narrative_scene_body_declaration_revoke: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.narrativeSceneBodyDeclarationRevoke,
            "narrativeSceneBodyDeclarationRevoke",
          ),
          requireBodyDeclarationRequest(
            a,
            "narrative_scene_body_declaration_revoke",
          ),
          callerIdentityWire(a),
        ),
      ),
  },
  narrative_scene_body_declaration_state: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.narrativeSceneBodyDeclarationState,
            "narrativeSceneBodyDeclarationState",
          ),
          requireBodyDeclarationRequest(
            a,
            "narrative_scene_body_declaration_state",
          ),
          callerIdentityWire(a),
        ),
      ),
  },
  narrative_scope_project_default_read: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.narrativeScopeProjectDefaultRead,
            "narrativeScopeProjectDefaultRead",
          ),
          requireScopeProjectDefaultReadRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  narrative_scope_project_default_update: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.narrativeScopeProjectDefaultUpdate,
            "narrativeScopeProjectDefaultUpdate",
          ),
          requireScopeProjectDefaultUpdateRequest(a),
          callerIdentityWire(a),
        ),
      ),
  },
  narrative_scene_scope_registry_update: {
    run: async (b, a) =>
      parseWire(
        await callPublicationEntry1(
          requireNapiMethod(
            b,
            b.narrativeSceneScopeRegistryUpdate,
            "narrativeSceneScopeRegistryUpdate",
          ),
          requireSceneScopeMutationRequest(
            a,
            "narrative_scene_scope_registry_update",
          ),
          callerIdentityWire(a),
        ),
      ),
  },
  semantic_reranker_shadow_score: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.semanticRerankerShadowScore,
          "semanticRerankerShadowScore",
        )(requireSemanticRerankerShadowRequest(a)),
      ),
  },
  codex_index_entry: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(b, b.codexIndexEntry, "codexIndexEntry")(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "codex_index_entry",
          ),
          requireNonEmptyString(a, "projectId", "codex_index_entry"),
          requireString(a, "entryId", "codex_index_entry"),
        ),
      ),
  },
  codex_semantic_search: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.codexSemanticSearch,
          "codexSemanticSearch",
        )(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "codex_semantic_search",
          ),
          requireString(a, "projectId", "codex_semantic_search"),
          requireString(a, "query", "codex_semantic_search"),
          requireUnsignedInteger(a, "limit", "codex_semantic_search"),
        ),
      ),
  },
  codex_index_status: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.codexIndexStatus,
          "codexIndexStatus",
        )(requireString(a, "projectId", "codex_index_status")),
      ),
  },
  codex_reindex_all: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.codexReindexAll,
          "codexReindexAll",
        )(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "codex_reindex_all",
          ),
          requireString(a, "projectId", "codex_reindex_all"),
        ),
      ),
  },
  events_index_entry: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(b, b.eventsIndexEntry, "eventsIndexEntry")(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "events_index_entry",
          ),
          requireNonEmptyString(a, "projectId", "events_index_entry"),
          requireString(a, "eventId", "events_index_entry"),
        ),
      ),
  },
  events_semantic_search: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventsSemanticSearch,
          "eventsSemanticSearch",
        )(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "events_semantic_search",
          ),
          requireString(a, "projectId", "events_semantic_search"),
          requireString(a, "query", "events_semantic_search"),
          requireUnsignedInteger(a, "limit", "events_semantic_search"),
        ),
      ),
  },
  events_index_status: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventsIndexStatus,
          "eventsIndexStatus",
        )(requireString(a, "projectId", "events_index_status")),
      ),
  },
  events_reindex_all: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventsReindexAll,
          "eventsReindexAll",
        )(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "events_reindex_all",
          ),
          requireString(a, "projectId", "events_reindex_all"),
        ),
      ),
  },
  chat_index_message: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(b, b.chatIndexMessage, "chatIndexMessage")(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "chat_index_message",
          ),
          requireNonEmptyString(a, "projectId", "chat_index_message"),
          requireString(a, "messageId", "chat_index_message"),
        ),
      ),
  },
  chat_message_search: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(b, b.chatMessageSearch, "chatMessageSearch")(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "chat_message_search",
          ),
          requireString(a, "projectId", "chat_message_search"),
          requireString(a, "query", "chat_message_search"),
          requireUnsignedInteger(a, "limit", "chat_message_search"),
        ),
      ),
  },
  chat_index_status: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.chatIndexStatus,
          "chatIndexStatus",
        )(requireString(a, "projectId", "chat_index_status")),
      ),
  },
  chat_reindex_all: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.chatReindexAll,
          "chatReindexAll",
        )(
          requireNonEmptyString(a, "expectedWorkspacePath", "chat_reindex_all"),
          requireString(a, "projectId", "chat_reindex_all"),
        ),
      ),
  },
  semantic_index_status: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.semanticIndexStatus,
          "semanticIndexStatus",
        )(
          requireString(a, "projectId", "semantic_index_status"),
          ...(optionalBoolean(a, "onOpen", "semantic_index_status")
            ? ([true] as const)
            : []),
        ),
      ),
  },
  semantic_reindex_all: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(b, b.semanticReindexAll, "semanticReindexAll")(
          requireNonEmptyString(
            a,
            "expectedWorkspacePath",
            "semantic_reindex_all",
          ),
          requireString(a, "projectId", "semantic_reindex_all"),
          optionalOpaqueRunId(a, "runId", "semantic_reindex_all"),
          ...(optionalBoolean(a, "onOpen", "semantic_reindex_all")
            ? ([true] as const)
            : []),
        ),
      ),
  },
  semantic_chunk_context: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.semanticChunkContext,
          "semanticChunkContext",
        )(
          requireString(a, "sceneId", "semantic_chunk_context"),
          requireUnsignedInteger(a, "charStart", "semantic_chunk_context"),
          requireUnsignedInteger(a, "charEnd", "semantic_chunk_context"),
          requireUnsignedInteger(a, "padding", "semantic_chunk_context"),
        ),
      ),
  },
  semantic_debug_dump: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(b, b.semanticDebugDump, "semanticDebugDump")(
          requireString(a, "projectId", "semantic_debug_dump"),
          optionalString(a, "sceneId", "semantic_debug_dump"),
          optionalUnsignedInteger(a, "limit", "semantic_debug_dump"),
        ),
      ),
  },
  // plot_threads 8 コマンド（Phase 3 バッチ1 — grimodex-db::plot_threads を
  // Tauri と共用）。Tauri 側 fn 署名（src-tauri/src/commands/plot_threads.rs）:
  //   create(payload) / update(id, patch) / delete(id) / list(project_id) /
  //   link_create(payload) / link_update(id, patch) / link_delete(id) /
  //   list_links(project_id)。payload / patch は camelCase オブジェクトを素通し
  //   （from_wire が serde rename_all で受ける）。返り値は生の SQLite 行。
  plot_thread_create: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadCreate(
          requirePlotCreatePayload(a, "plot_thread_create"),
        ),
      ),
  },
  plot_thread_update: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadUpdate(
          requireString(a, "id", "plot_thread_update"),
          requirePlotVersionedPatch(a, "plot_thread_update"),
        ),
      ),
  },
  plot_thread_delete: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadDelete(
          requirePlotDeletePayload(a, "plot_thread_delete"),
        ),
      ),
  },
  plot_thread_list: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadList(
          requireString(a, "projectId", "plot_thread_list"),
        ),
      ),
  },
  plot_thread_plan_list: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanList,
          "plotThreadPlanList",
        )(requireNonEmptyString(a, "projectId", "plot_thread_plan_list")),
      ),
  },
  plot_thread_plan_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanCreate,
          "plotThreadPlanCreate",
        )(requirePlanPayload(a, "create")),
      ),
  },
  plot_thread_plan_update: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanUpdate,
          "plotThreadPlanUpdate",
        )(requirePlanPayload(a, "update")),
      ),
  },
  plot_thread_plan_delete: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanDelete,
          "plotThreadPlanDelete",
        )(requirePlanPayload(a, "delete")),
      ),
  },
  plot_thread_plan_attach: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanAttach,
          "plotThreadPlanAttach",
        )(requirePlanPayload(a, "attach")),
      ),
  },
  plot_thread_plan_detach: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanDetach,
          "plotThreadPlanDetach",
        )(requirePlanPayload(a, "detach")),
      ),
  },
  plot_thread_plan_delete_snapshot: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanDeleteSnapshot,
          "plotThreadPlanDeleteSnapshot",
        )(requirePlanPayload(a, "delete_snapshot")),
      ),
  },
  plot_thread_plan_restore_snapshot: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadPlanRestoreSnapshot,
          "plotThreadPlanRestoreSnapshot",
        )(requirePlanPayload(a, "restore_snapshot")),
      ),
  },
  plot_thread_link_create: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadLinkCreate(
          requirePlotCreatePayload(a, "plot_thread_link_create"),
        ),
      ),
  },
  plot_thread_branch_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadBranchCreate,
          "plotThreadBranchCreate",
        )(requirePlotThreadBranchCreatePayload(a)),
      ),
  },
  plot_thread_branch_update: {
    run: async (b, a) => {
      const id = requireString(a, "id", "plot_thread_branch_update");
      const patch = requirePlotVersionedPatch(a, "plot_thread_branch_update");
      return parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadBranchUpdate,
          "plotThreadBranchUpdate",
        )(id, patch),
      );
    },
  },
  plot_thread_branch_delete: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadBranchDelete,
          "plotThreadBranchDelete",
        )(requirePlotDeletePayload(a, "plot_thread_branch_delete")),
      ),
  },
  plot_thread_move_marker_bundle: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadMoveMarkerBundle,
          "plotThreadMoveMarkerBundle",
        )(requirePlotThreadMoveMarkerBundlePayload(a)),
      ),
  },
  plot_thread_restore_snapshot: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadRestoreSnapshot,
          "plotThreadRestoreSnapshot",
        )(requirePlotThreadRestoreSnapshotPayload(a)),
      ),
  },
  plot_thread_delete_snapshot: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.plotThreadDeleteSnapshot,
          "plotThreadDeleteSnapshot",
        )(requirePlotThreadDeleteSnapshotPayload(a)),
      ),
  },
  plot_thread_link_update: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadLinkUpdate(
          requireString(a, "id", "plot_thread_link_update"),
          requirePlotVersionedPatch(a, "plot_thread_link_update"),
        ),
      ),
  },
  plot_thread_link_delete: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadLinkDelete(
          requirePlotDeletePayload(a, "plot_thread_link_delete"),
        ),
      ),
  },
  plot_thread_list_links: {
    run: async (b, a) =>
      parseWire(
        await b.plotThreadListLinks(
          requireString(a, "projectId", "plot_thread_list_links"),
        ),
      ),
  },
  identity_correction_rule_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.identityCorrectionRuleCreate,
          "identityCorrectionRuleCreate",
        )(
          requireIdentityCorrectionWritePayload(
            a,
            "identity_correction_rule_create",
          ),
        ),
      ),
  },
  identity_correction_rule_supersede: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.identityCorrectionRuleSupersede,
          "identityCorrectionRuleSupersede",
        )(
          requireNonEmptyString(
            a,
            "previousRevisionId",
            "identity_correction_rule_supersede",
          ),
          requireIdentityCorrectionWritePayload(
            a,
            "identity_correction_rule_supersede",
          ),
        ),
      ),
  },
  identity_correction_rule_retire: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.identityCorrectionRuleRetire,
          "identityCorrectionRuleRetire",
        )(
          requireIdentityCorrectionWritePayload(
            a,
            "identity_correction_rule_retire",
          ),
        ),
      ),
  },
  identity_correction_rules_list: {
    run: async (b, a) => {
      requireExactKeys(a, ["projectId"], "identity_correction_rules_list");
      return parseWire(
        await requireNapiMethod(
          b,
          b.identityCorrectionRulesList,
          "identityCorrectionRulesList",
        )(
          requireNonEmptyString(
            a,
            "projectId",
            "identity_correction_rules_list",
          ),
        ),
      );
    },
  },
  identity_correction_resolve_surfaces: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.identityCorrectionResolveSurfaces,
          "identityCorrectionResolveSurfaces",
        )(
          requireNonEmptyString(
            a,
            "projectId",
            "identity_correction_resolve_surfaces",
          ),
          requireIdentityCorrectionSurfaceInputs(a),
        ),
      ),
  },
  identity_correction_extraction_apply: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.identityCorrectionExtractionApply,
          "identityCorrectionExtractionApply",
        )(requireIdentityCorrectionExtractionApply(a)),
      ),
  },
  identity_correction_rule_reapply: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.identityCorrectionRuleReapply,
          "identityCorrectionRuleReapply",
        )(requireIdentityCorrectionRuleReapply(a)),
      ),
  },
  // foreshadow 20 コマンド（Phase 3 バッチ1 — grimodex-db::foreshadow を Tauri と
  // 共用。到達不能だった旧 foreshadow_list は両ランタイムから撤去済み）。
  // payload / patch / setups / payoffs は camelCase を素通し（from_wire が
  // serde rename_all + normalize_integer_numbers で受ける）。Value/応答 struct は
  // parse して返す。unit 返りは null。
  foreshadow_create: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowCreate(
          requireForeshadowPayload(a, "foreshadow_create"),
        ),
      ),
  },
  foreshadow_update: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowUpdate(
          requireString(a, "id", "foreshadow_update"),
          requireForeshadowVersionedPatch(a, "foreshadow_update"),
        ),
      ),
  },
  foreshadow_delete: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowDelete(
          requireForeshadowDeletePayload(a, "foreshadow_delete"),
        ),
      ),
  },
  foreshadow_list_with_labels: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowListWithLabels(
          requireString(a, "projectId", "foreshadow_list_with_labels"),
        ),
      ),
  },
  foreshadow_list_open_for_context: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowListOpenForContext(
          requireString(a, "projectId", "foreshadow_list_open_for_context"),
        ),
      ),
  },
  foreshadow_get_scene_info: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowGetSceneInfo(
          requireString(a, "sceneId", "foreshadow_get_scene_info"),
        ),
      ),
  },
  foreshadow_get_scene_context: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowGetSceneContext(
          requireString(a, "sceneId", "foreshadow_get_scene_context"),
        ),
      ),
  },
  foreshadow_list_by_codex_entry: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowListByCodexEntry(
          requireString(a, "codexEntryId", "foreshadow_list_by_codex_entry"),
        ),
      ),
  },
  foreshadow_get_chapter_stats: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowGetChapterStats(
          requireString(a, "chapterId", "foreshadow_get_chapter_stats"),
        ),
      ),
  },
  foreshadow_get_setup: {
    // Option<Value> — null 許容（parseWire("null") = null）。
    run: async (b, a) =>
      parseWire(
        await b.foreshadowGetSetup(
          requireString(a, "setupId", "foreshadow_get_setup"),
        ),
      ),
  },
  foreshadow_update_setup: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowUpdateSetup(
          requireString(a, "id", "foreshadow_update_setup"),
          requireForeshadowVersionedPatch(a, "foreshadow_update_setup"),
        ),
      ),
  },
  foreshadow_get: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowGet(requireString(a, "id", "foreshadow_get")),
      ),
  },
  foreshadow_link_codex: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowLinkCodex(
          requireForeshadowAssociationPayload(a, "foreshadow_link_codex"),
        ),
      ),
  },
  foreshadow_unlink_codex: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowUnlinkCodex(
          requireForeshadowAssociationPayload(a, "foreshadow_unlink_codex"),
        ),
      ),
  },
  foreshadow_list_linked_codex: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowListLinkedCodex(
          requireString(a, "foreshadowId", "foreshadow_list_linked_codex"),
        ),
      ),
  },
  foreshadow_set_setup_strength: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowSetSetupStrength(
          requireForeshadowSetupStrengthPayload(
            a,
            "foreshadow_set_setup_strength",
          ),
        ),
      ),
  },
  foreshadow_setup_create_ai: {
    // FE は 12 個の flat な camelCase キーを送る（payload ラップ無し）。args
    // オブジェクトをそのまま渡し、napi 側 from_wire が SetupCreateAiInput に落とす。
    run: async (b, a) => {
      requireForeshadowBaseVersion(a, "foreshadow_setup_create_ai");
      requireForeshadowMutationIdentity(a, "foreshadow_setup_create_ai");
      requireForeshadowRendererAuthority(a, "foreshadow_setup_create_ai", [
        "human-direct",
        "interactive-agent-command",
      ]);
      return parseWire(await b.foreshadowSetupCreateAi(a));
    },
  },
  foreshadow_resolve_orphan: {
    // Option<String> — reinsert 時のみ new_id、その他 null（parseWire で復元）。
    run: async (b, a) => {
      const payload = requireRecord(a, "payload", "foreshadow_resolve_orphan");
      const action = requireString(
        payload,
        "action",
        "foreshadow_resolve_orphan",
      );
      if (!["delete", "discard", "reanchor", "reinsert"].includes(action)) {
        throw new Error(
          "invalid args `action` for command `foreshadow_resolve_orphan`: expected delete, discard, reanchor or reinsert",
        );
      }
      requireForeshadowBaseVersion(payload, "foreshadow_resolve_orphan");
      requireForeshadowMutationIdentity(payload, "foreshadow_resolve_orphan");
      requireForeshadowRendererAuthority(payload, "foreshadow_resolve_orphan", [
        "human-direct",
      ]);
      return parseWire(await b.foreshadowResolveOrphan(payload));
    },
  },
  foreshadow_save_anchors_for_scene: {
    run: async (b, a) => {
      const payload = requireForeshadowPayload(
        a,
        "foreshadow_save_anchors_for_scene",
      );
      requireForeshadowAnchorPayloads(
        payload,
        "foreshadow_save_anchors_for_scene",
      );
      requireString(payload, "sceneId", "foreshadow_save_anchors_for_scene");
      requireNumber(
        payload,
        "docContentSize",
        "foreshadow_save_anchors_for_scene",
      );
      return parseWire(await b.foreshadowSaveAnchorsForScene(payload));
    },
  },
  foreshadow_load_anchors_for_scene: {
    run: async (b, a) =>
      parseWire(
        await b.foreshadowLoadAnchorsForScene(
          requireString(a, "sceneId", "foreshadow_load_anchors_for_scene"),
        ),
      ),
  },
  // agent_writes 19 コマンド（Phase 3 バッチ1 — shared grimodex-db を Tauri と
  // 共用）。すべて FE は単一の `{ payload }` を送り、AgentWriteResult /
  // ProseStageResult (camelCase) が返る。payload はそのまま素通し（napi 側 from_wire
  // が serde rename_all + normalize_integer_numbers で受ける）。
  agent_codex_create: {
    run: async (b, a) =>
      parseWire(
        await b.agentCodexCreate(
          refuseRendererCodexFlags(
            requireCanonicalWriterIdentity(a, "agent_codex_create", [
              "interactive-agent-command",
            ]),
            "agent_codex_create",
          ),
        ),
      ),
  },
  agent_codex_update: {
    run: async (b, a) =>
      parseWire(
        await b.agentCodexUpdate(
          refuseRendererCodexFlags(
            requireCanonicalWriterIdentity(a, "agent_codex_update", [
              "interactive-agent-command",
            ]),
            "agent_codex_update",
          ),
        ),
      ),
  },
  agent_codex_delete: {
    run: async (b, a) =>
      parseWire(
        await b.agentCodexDelete(
          requireCanonicalWriterIdentity(a, "agent_codex_delete", [
            "interactive-agent-command",
          ]),
        ),
      ),
  },
  codex_create: {
    run: async (b, a) =>
      parseCodexCreateResponse(
        await requireNapiMethod(
          b,
          b.codexCreate,
          "codexCreate",
        )(requireCodexEntryWrite(a, "codex_create")),
      ),
  },
  codex_update: {
    run: async (b, a) => {
      const payload = requireCodexEntryWrite(a, "codex_update");
      requireTimelapseDocStepCoverage(payload, "codex_update");
      return parseWire(
        await requireNapiMethod(b, b.codexUpdate, "codexUpdate")(payload),
      );
    },
  },
  codex_delete: {
    run: async (b, a) =>
      parseCodexDeleteResponse(
        await requireNapiMethod(
          b,
          b.codexDelete,
          "codexDelete",
        )(
          requireCanonicalWriterIdentity(a, "codex_delete", [
            "human-direct",
            "import-apply",
            "history-replay",
            "restore-or-migration",
          ]),
        ),
      ),
  },
  agent_codex_mutate: {
    run: async (b, a) =>
      parseWire(
        await b.agentCodexMutate(
          refuseRendererCodexFlags(
            requireCanonicalWriterIdentity(a, "agent_codex_mutate", [
              "interactive-agent-command",
            ]),
            "agent_codex_mutate",
          ),
        ),
      ),
  },
  codex_mutate: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.codexMutate,
          "codexMutate",
        )(
          requireScanStagingFlag(
            requireCanonicalWriterIdentity(
              a,
              "codex_mutate",
              RENDERER_CHRONICLE_AUTHORITY_ROUTES,
            ),
            "codex_mutate",
          ),
        ),
      ),
  },
  agent_write_bundle: {
    run: async (b, a) =>
      parseWire(
        await b.agentWriteBundle(
          requirePresent(a, "payload", "agent_write_bundle"),
        ),
      ),
  },
  agent_snippet_create: {
    run: async (b, a) =>
      parseWire(
        await b.agentSnippetCreate(
          requireCanonicalAgentCreatePayload(a, "agent_snippet_create"),
        ),
      ),
  },
  snippet_create: {
    run: async (b, a) =>
      parseWire(
        await b.snippetCreate(requireSnippetWriterPayload(a, "snippet_create")),
      ),
  },
  snippet_update: {
    run: async (b, a) =>
      parseWire(
        await b.snippetUpdate(requireSnippetWriterPayload(a, "snippet_update")),
      ),
  },
  snippet_delete: {
    run: async (b, a) =>
      parseSnippetDeleteResponse(
        await b.snippetDelete(requireSnippetWriterPayload(a, "snippet_delete")),
      ),
  },
  agent_propose_scene_body: {
    run: async (b, a) =>
      parseWire(
        await b.agentProposeSceneBody(
          requirePresent(a, "payload", "agent_propose_scene_body"),
        ),
      ),
  },
  agent_accept_prose_stage: {
    run: async (b, a) =>
      parseWire(
        await b.agentAcceptProseStage(
          requirePresent(a, "payload", "agent_accept_prose_stage"),
        ),
      ),
  },
  agent_apply_prose_stage: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.agentApplyProseStage,
          "agentApplyProseStage",
        )(requireProseStageBodyPayload(a, "agent_apply_prose_stage")),
      ),
  },
  agent_revert_prose_stage: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.agentRevertProseStage,
          "agentRevertProseStage",
        )(requireProseStageBodyPayload(a, "agent_revert_prose_stage")),
      ),
  },
  agent_discard_prose_stage: {
    run: async (b, a) =>
      parseWire(
        await b.agentDiscardProseStage(
          requirePresent(a, "payload", "agent_discard_prose_stage"),
        ),
      ),
  },
  agent_apply_undo_journal: {
    run: async (b, a) =>
      parseLinkResponse(
        await b.agentApplyUndoJournal(requireUndoJournalPayload(a)),
      ),
  },
  agent_foreshadow_create: {
    run: async (b, a) =>
      parseWire(
        await b.agentForeshadowCreate(requireAgentForeshadowCreatePayload(a)),
      ),
  },
  agent_foreshadow_update: {
    run: async (b, a) =>
      parseWire(
        await b.agentForeshadowUpdate(requireAgentForeshadowUpdatePayload(a)),
      ),
  },
  agent_event_create: {
    run: async (b, a) => {
      const payload = requireAgentChroniclePayload(a, "agent_event_create");
      assertNoAuthorRevealKey(payload, "agent_event_create");
      return parseWire(await b.agentEventCreate(payload));
    },
  },
  event_create: {
    run: async (b, a) => {
      const payload = requireAgentChroniclePayload(
        a,
        "event_create",
        RENDERER_CHRONICLE_AUTHORITY_ROUTES,
      );
      assertNoAuthorRevealKey(payload, "event_create");
      return parseWire(
        await requireNapiMethod(b, b.eventCreate, "eventCreate")(payload),
      );
    },
  },
  agent_event_update: {
    run: async (b, a) => {
      assertNoHumanApprovalInRequest(a);
      const payload = requireEventMutationPayload(a, "agent_event_update");
      assertNoAuthorRevealKey(payload, "agent_event_update");
      assertNoHumanApprovalKey(payload);
      const approval = readMainEventUpdateApproval(a, payload.projectId);
      return parseWire(
        await b.agentEventUpdate(
          approval ? { ...payload, humanApproval: approval } : payload,
        ),
      );
    },
  },
  event_update: {
    run: async (b, a) => {
      assertNoHumanApprovalInRequest(a);
      if (Object.hasOwn(a, MAIN_EVENT_UPDATE_APPROVAL_SIDECAR))
        throw new Error("IPC_INVALID_REQUEST: Unsupported request fields");
      const payload = requireEventMutationPayload(
        a,
        "event_update",
        RENDERER_CHRONICLE_AUTHORITY_ROUTES,
      );
      assertNoHumanApprovalKey(payload);
      return parseWire(
        await requireNapiMethod(b, b.eventUpdate, "eventUpdate")(payload),
      );
    },
  },
  agent_event_delete: {
    run: async (b, a) =>
      parseWire(
        await b.agentEventDelete(
          requireEventMutationPayload(a, "agent_event_delete"),
        ),
      ),
  },
  event_delete: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventDelete,
          "eventDelete",
        )(
          requireEventMutationPayload(
            a,
            "event_delete",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  agent_chronicle_bulk_mutate: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.agentChronicleBulkMutate,
          "agentChronicleBulkMutate",
        )(requireChronicleBulkPayload(a)),
      ),
  },
  chronicle_bulk_mutate: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.chronicleBulkMutate,
          "chronicleBulkMutate",
        )(
          requireChronicleBulkPayload(
            a,
            "chronicle_bulk_mutate",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  agent_event_set_participants: {
    run: async (b, a) =>
      parseWire(
        await b.agentEventSetParticipants(
          requireEventMutationPayload(a, "agent_event_set_participants"),
        ),
      ),
  },
  event_participants_set: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventParticipantsSet,
          "eventParticipantsSet",
        )(
          requireEventMutationPayload(
            a,
            "event_participants_set",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  agent_scene_event_link: {
    run: async (b, a) =>
      parseWire(
        await b.agentSceneEventLink(
          requireAgentSceneEventLinkPayload(a, "agent_scene_event_link"),
        ),
      ),
  },
  scene_event_link: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.sceneEventLink,
          "sceneEventLink",
        )(
          requireAgentChroniclePayload(
            a,
            "scene_event_link",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  agent_scene_event_link_batch: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.agentSceneEventLinkBatch,
          "agentSceneEventLinkBatch",
        )(requireSceneEventLinkBatchPayload(a)),
      ),
  },
  scene_event_link_batch: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.sceneEventLinkBatch,
          "sceneEventLinkBatch",
        )(
          requireSceneEventLinkBatchPayload(
            a,
            "scene_event_link_batch",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  agent_scene_event_set_kind: {
    run: async (b, a) => {
      const command = "agent_scene_event_set_kind";
      const payload = requireCanonicalWriterIdentity(a, command, [
        "human-direct",
      ]);
      requireNonEmptyString(payload, "sceneId", command);
      requireNonEmptyString(payload, "eventId", command);
      if (payload.caller !== "manual-wrapper" || payload.surface !== "manual") {
        throw new Error(`invalid authority for command \`${command}\``);
      }
      if (
        !["draw", "touch", "unclassified"].includes(
          requireString(payload, "kind", command),
        )
      ) {
        throw new Error(`invalid kind for command \`${command}\``);
      }
      return parseWire(
        await requireNapiMethod(
          b,
          b.agentSceneEventSetKind,
          "agentSceneEventSetKind",
        )(payload),
      );
    },
  },
  agent_scene_event_unlink: {
    run: async (b, a) =>
      parseWire(
        await b.agentSceneEventUnlink(
          requireAgentChroniclePayload(a, "agent_scene_event_unlink"),
        ),
      ),
  },
  scene_event_unlink: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.sceneEventUnlink,
          "sceneEventUnlink",
        )(
          requireAgentChroniclePayload(
            a,
            "scene_event_unlink",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  agent_event_relation_add: {
    run: async (b, a) =>
      parseWire(
        await b.agentEventRelationAdd(
          requireAgentChroniclePayload(a, "agent_event_relation_add"),
        ),
      ),
  },
  event_relation_add: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventRelationAdd,
          "eventRelationAdd",
        )(
          requireAgentChroniclePayload(
            a,
            "event_relation_add",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  agent_event_relation_remove: {
    run: async (b, a) =>
      parseWire(
        await b.agentEventRelationRemove(
          requireAgentChroniclePayload(a, "agent_event_relation_remove"),
        ),
      ),
  },
  event_relation_remove: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.eventRelationRemove,
          "eventRelationRemove",
        )(
          requireAgentChroniclePayload(
            a,
            "event_relation_remove",
            RENDERER_CHRONICLE_AUTHORITY_ROUTES,
          ),
        ),
      ),
  },
  narrative_extraction_capture_workspace_binding: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionCaptureWorkspaceBinding,
          "narrativeExtractionCaptureWorkspaceBinding",
        )(requireNarrativeExtractionCaptureWorkspacePath(a)),
      ),
  },
  narrative_extraction_create_run: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNarrativeExtractionBoundMutation(
          a,
          "narrative_extraction_create_run",
        );
      return parseWire(
        await b.narrativeExtractionCreateRun(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_resolve_codex_catalog_revision: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireResolveCodexCatalogRevisionArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionResolveCodexCatalogRevision,
          "narrativeExtractionResolveCodexCatalogRevision",
        )(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_codex_carryover_source: {
    run: async (b, a) => {
      const [payload, workspaceBinding] = requireCodexCarryoverSourceArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionCodexCarryoverSource,
          "narrativeExtractionCodexCarryoverSource",
        )(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_get_run: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionGetRun(
          requirePresent(a, "payload", "narrative_extraction_get_run"),
        ),
      ),
  },
  narrative_extraction_list_resumable_runs: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionListResumableRuns(
          requirePresent(
            a,
            "payload",
            "narrative_extraction_list_resumable_runs",
          ),
        ),
      ),
  },
  narrative_extraction_is_run_resumable_for_review: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionIsRunResumableForReview,
          "narrativeExtractionIsRunResumableForReview",
        )(requireReviewResumabilityPayload(a)),
      ),
  },
  narrative_extraction_list_chronicle_task_resume_candidates: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionListChronicleTaskResumeCandidates,
          "narrativeExtractionListChronicleTaskResumeCandidates",
        )(requireChronicleTaskResumeCandidatesPayload(a)),
      ),
  },
  narrative_extraction_list_scene_proposals: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionListSceneProposals,
          "narrativeExtractionListSceneProposals",
        )(
          requireProposalPagePayload(
            a,
            "narrative_extraction_list_scene_proposals",
          ),
        ),
      ),
  },
  narrative_extraction_list_redecidable_proposals: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionListRedecidableProposals,
          "narrativeExtractionListRedecidableProposals",
        )(
          requireProposalPagePayload(
            a,
            "narrative_extraction_list_redecidable_proposals",
          ),
        ),
      ),
  },
  narrative_extraction_cancel_run: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNarrativeExtractionBoundMutation(
          a,
          "narrative_extraction_cancel_run",
        );
      return parseWire(
        await b.narrativeExtractionCancelRun(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_claim_task: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNarrativeExtractionBoundMutation(
          a,
          "narrative_extraction_claim_task",
        );
      return parseWire(
        await b.narrativeExtractionClaimTask(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_finish_task: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNarrativeExtractionBoundMutation(
          a,
          "narrative_extraction_finish_task",
        );
      return parseWire(
        await b.narrativeExtractionFinishTask(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_fail_task: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNarrativeExtractionBoundMutation(
          a,
          "narrative_extraction_fail_task",
        );
      return parseWire(
        await b.narrativeExtractionFailTask(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_save_proposal_set: {
    run: async (b, a) => {
      const [payload, workspaceBinding] =
        requireNarrativeExtractionBoundMutation(
          a,
          "narrative_extraction_save_proposal_set",
        );
      return parseWire(
        await b.narrativeExtractionSaveProposalSet(payload, workspaceBinding),
      );
    },
  },
  narrative_extraction_create_human_derived_revision: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionCreateHumanDerivedRevision,
          "narrativeExtractionCreateHumanDerivedRevision",
        )(
          requireRecord(
            a,
            "payload",
            "narrative_extraction_create_human_derived_revision",
          ),
        ),
      ),
  },
  narrative_extraction_get_run_review_bundle: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionGetRunReviewBundle(
          requirePresent(
            a,
            "payload",
            "narrative_extraction_get_run_review_bundle",
          ),
        ),
      ),
  },
  narrative_extraction_append_revision: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionAppendRevision(
          requirePresent(a, "payload", "narrative_extraction_append_revision"),
        ),
      ),
  },
  narrative_extraction_discard_unreadable_d4_proposal: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionDiscardUnreadableD4Proposal,
          "narrativeExtractionDiscardUnreadableD4Proposal",
        )(requireD4DiscardProposalArgs(a)),
      ),
  },
  narrative_extraction_append_decision: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionAppendDecision(
          requirePresent(a, "payload", "narrative_extraction_append_decision"),
        ),
      ),
  },
  narrative_extraction_append_human_decision: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionAppendHumanDecision(
          requirePresent(
            a,
            "payload",
            "narrative_extraction_append_human_decision",
          ),
        ),
      ),
  },
  narrative_extraction_chronicle_bulk_approve: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionChronicleBulkApprove,
          "narrativeExtractionChronicleBulkApprove",
        )(
          requireRecord(
            a,
            "payload",
            "narrative_extraction_chronicle_bulk_approve",
          ),
        ),
      ),
  },
  narrative_extraction_reapprove_applied_proposals: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeExtractionReapproveAppliedProposals,
          "narrativeExtractionReapproveAppliedProposals",
        )(requireReapproveAppliedProposalsPayload(a)),
      ),
  },
  narrative_extraction_revise_and_decide: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionReviseAndDecide(
          requirePresent(
            a,
            "payload",
            "narrative_extraction_revise_and_decide",
          ),
        ),
      ),
  },
  narrative_extraction_revise_and_decide_as_human: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionReviseAndDecideAsHuman(
          requirePresent(
            a,
            "payload",
            "narrative_extraction_revise_and_decide_as_human",
          ),
        ),
      ),
  },
  narrative_extraction_set_human_field_lock: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionSetHumanFieldLock(
          requirePresent(
            a,
            "payload",
            "narrative_extraction_set_human_field_lock",
          ),
        ),
      ),
  },
  narrative_extraction_prepare_commit: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionPrepareCommit(
          requirePresent(a, "payload", "narrative_extraction_prepare_commit"),
        ),
      ),
  },
  narrative_extraction_apply_commit: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionApplyCommit(
          requirePresent(a, "payload", "narrative_extraction_apply_commit"),
        ),
      ),
  },
  narrative_extraction_get_commit_status: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionGetCommitStatus(
          requirePresent(
            a,
            "payload",
            "narrative_extraction_get_commit_status",
          ),
        ),
      ),
  },
  narrative_extraction_undo_commit: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionUndoCommit(
          requireNarrativeCommitReplayPayload(
            a,
            "narrative_extraction_undo_commit",
          ),
        ),
      ),
  },
  narrative_extraction_redo_commit: {
    run: async (b, a) =>
      parseWire(
        await b.narrativeExtractionRedoCommit(
          requireNarrativeCommitReplayPayload(
            a,
            "narrative_extraction_redo_commit",
          ),
        ),
      ),
  },
  narrative_author_order_create: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeAuthorOrderCreate,
          "narrativeAuthorOrderCreate",
        )(requireAuthorOrderWrite(a, "narrative_author_order_create")),
      ),
  },
  narrative_author_order_list: {
    run: async (b, a) => {
      const args = requireAuthorOrderListArgs(a);
      return parseWire(
        await requireNapiMethod(
          b,
          b.narrativeAuthorOrderList,
          "narrativeAuthorOrderList",
        )(...args),
      );
    },
  },
  narrative_author_order_cancel: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeAuthorOrderCancel,
          "narrativeAuthorOrderCancel",
        )(requireAuthorOrderWrite(a, "narrative_author_order_cancel")),
      ),
  },
  // Structure health: author decision
  narrative_structure_health_decide: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeStructureHealthDecide,
          "narrativeStructureHealthDecide",
        )(requireStructureHealthDecidePayload(a)),
      ),
  },
  /** unrecordedCount：読める項目が2つ以上ある表記のうち、まだ有効な注意の記録が無いものの数。読み取りの時に数え、保存しない。注意の一覧（findings）の件数とは別。 */
  narrative_structure_health_list: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeStructureHealthList,
          "narrativeStructureHealthList",
        )(requireStructureHealthListPayload(a)),
      ),
  },
  narrative_structure_health_detail: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeStructureHealthDetail,
          "narrativeStructureHealthDetail",
        )(requireStructureHealthDetailPayload(a)),
      ),
  },
  // Gate C2-T1: Attention typed writer / Maintenance Inbox read model
  narrative_maintenance_attention_set: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeMaintenanceAttentionSet,
          "narrativeMaintenanceAttentionSet",
        )(requireNarrativeMaintenanceAttentionSetPayload(a)),
      ),
  },
  narrative_maintenance_attention_clear: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeMaintenanceAttentionClear,
          "narrativeMaintenanceAttentionClear",
        )(requireNarrativeMaintenanceAttentionClearPayload(a)),
      ),
  },
  narrative_maintenance_inbox_list: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeMaintenanceInboxList,
          "narrativeMaintenanceInboxList",
        )(requireNarrativeMaintenanceInboxListPayload(a)),
      ),
  },
  narrative_maintenance_health_summary: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeMaintenanceHealthSummary,
          "narrativeMaintenanceHealthSummary",
        )(requireNarrativeMaintenanceHealthSummaryPayload(a)),
      ),
  },
  narrative_maintenance_stale_proposal_count: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeMaintenanceStaleProposalCount,
          "narrativeMaintenanceStaleProposalCount",
        )(requireNarrativeMaintenanceStaleProposalCountPayload(a)),
      ),
  },
  narrative_maintenance_stale_proposal_scenes: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.narrativeMaintenanceStaleProposalScenes,
          "narrativeMaintenanceStaleProposalScenes",
        )(requireNarrativeMaintenanceStaleProposalScenesPayload(a)),
      ),
  },
  // Gate C2 Run Kind Policy: the five named operations replacing the old
  // two-value rebuildNarrativeDependencyIndex(mode: verify|repair)
  // (policies/narrative/narrative-run-kind-policy.json's apiSplit).
  verify_narrative_dependency_graph: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.verifyNarrativeDependencyGraph,
          "verifyNarrativeDependencyGraph",
        )(requireVerifyNarrativeDependencyGraphPayload(a)),
      ),
  },
  rebuild_narrative_derived_state: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.rebuildNarrativeDerivedState,
          "rebuildNarrativeDerivedState",
        )(requireRebuildNarrativeDerivedStatePayload(a)),
      ),
  },
  get_narrative_backfill_status: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.getNarrativeBackfillStatus,
          "getNarrativeBackfillStatus",
        )(requireGetNarrativeBackfillStatusPayload(a)),
      ),
  },
  retry_narrative_legacy_backfill: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.retryNarrativeLegacyBackfill,
          "retryNarrativeLegacyBackfill",
        )(requireRetryNarrativeLegacyBackfillPayload(a)),
      ),
  },
  repair_narrative_dependency_declarations: {
    run: async (b, a) =>
      parseWire(
        await requireNapiMethod(
          b,
          b.repairNarrativeDependencyDeclarations,
          "repairNarrativeDependencyDeclarations",
        )(requireRepairNarrativeDependencyDeclarationsPayload(a)),
      ),
  },
  // post_effect pure-db 7 コマンド（Phase 3 バッチ1）。effectType / status は
  // Option<String>（文字列以外は None）、limit / offset は Option<i64>。
  // reply_to_annotation は snake_case の `args` を素通し。
  list_post_effect_runs: {
    run: async (b, a) =>
      parseWire(
        await b.listPostEffectRuns(
          requireString(a, "projectId", "list_post_effect_runs"),
          optionalString(a, "effectType", "list_post_effect_runs"),
          optionalNumber(a, "limit", "list_post_effect_runs"),
          optionalNumber(a, "offset", "list_post_effect_runs"),
        ),
      ),
  },
  list_scene_lens_for_project: {
    run: async (b, a) =>
      parseWire(
        await b.listSceneLensForProject(
          requireString(a, "projectId", "list_scene_lens_for_project"),
        ),
      ),
  },
  list_annotations_for_scene: {
    run: async (b, a) =>
      parseWire(
        await b.listAnnotationsForScene(
          requireString(a, "projectId", "list_annotations_for_scene"),
          requireString(a, "sceneId", "list_annotations_for_scene"),
          optionalString(a, "status", "list_annotations_for_scene"),
        ),
      ),
  },
  list_annotations_for_project: {
    run: async (b, a) =>
      parseWire(
        await b.listAnnotationsForProject(
          requireString(a, "projectId", "list_annotations_for_project"),
          optionalString(a, "status", "list_annotations_for_project"),
        ),
      ),
  },
  update_annotation_status: {
    run: async (b, a) =>
      parseWire(
        await b.updateAnnotationStatus(
          requireString(a, "annotationId", "update_annotation_status"),
          requireString(a, "status", "update_annotation_status"),
          requireString(a, "projectId", "update_annotation_status"),
        ),
      ),
  },
  reply_to_annotation: {
    // FE は snake_case キーを `args` にネストして送る（ReplyToAnnotationArgs は
    // rename_all 無し）。Nativeのread-back rowは本文を含むため、返り値は
    // opaqueな生成済みIDだけに絞る。
    run: async (b, a) => {
      const command = "reply_to_annotation";
      const args = requireRecord(a, "args", command);
      const parentId = requireString(args, "parent_id", command);
      const projectId = requireString(args, "project_id", command);
      const content = requireString(args, "content", command);
      if (content.trim().length === 0) {
        throw new Error(
          "invalid args `content` for command `reply_to_annotation`: expected non-blank text",
        );
      }
      return parseOpaqueReplyToAnnotation(
        await b.replyToAnnotation({
          parent_id: parentId,
          project_id: projectId,
          content,
          author_role: "user",
        }),
      );
    },
  },
  save_post_effect_annotations: {
    // unit 返り（annotations は raw snake_case 配列を素通し）
    run: async (b, a) => {
      await b.savePostEffectAnnotations(
        requireString(a, "projectId", "save_post_effect_annotations"),
        requireString(a, "sceneId", "save_post_effect_annotations"),
        requirePresent(a, "annotations", "save_post_effect_annotations"),
      );
      return null;
    },
  },
  // license（Phase 3e）。状態機械/Polar通信/license.jsonは共有Rust backendが
  // 一括して扱い、rendererへはキーを含まないDTOだけを返す。
  get_license_state: {
    run: async (b) =>
      parseWire(
        await requireNapiMethod(b, b.getLicenseState, "getLicenseState")(),
      ),
  },
  activate_license: {
    run: async (b, a, d) => {
      const state = parseWire(
        await requireNapiMethod(
          b,
          b.activateLicense,
          "activateLicense",
        )(requireString(a, "key", "activate_license")),
      );
      broadcastBestEffort(d, "license:state_changed", state);
      return state;
    },
  },
  revalidate_license: {
    run: async (b, _a, d) => {
      try {
        const state = parseWire(
          await requireNapiMethod(
            b,
            b.revalidateLicense,
            "revalidateLicense",
          )(),
        );
        broadcastBestEffort(d, "license:state_changed", state);
        return state;
      } catch (error) {
        await broadcastCurrentLicenseStateBestEffort(b, d);
        throw error;
      }
    },
  },
  deactivate_license: {
    run: async (b, _a, d) => {
      const state = parseWire(
        await requireNapiMethod(b, b.deactivateLicense, "deactivateLicense")(),
      );
      broadcastBestEffort(d, "license:state_changed", state);
      return state;
    },
  },
  // post_effect run 系（Phase 3d）。FE の `{ args: snake_case DTO }` は nested
  // object のキーを一切変換せず native へ渡す。start は run_id を即返す
  // fire-and-forgetで、進捗/終端は既存 post_effect:* event 経路が担う。
  start_post_effect_run: {
    run: async (b, a, d) => {
      const args = requireRecord(a, "args", "start_post_effect_run");
      const expectedWorkspacePath = requireNonEmptyString(
        a,
        "expectedWorkspacePath",
        "start_post_effect_run",
      );
      if (args.effect_type === "impact_review") {
        throw new Error(
          "invalid args `effect_type` for command `start_post_effect_run`: impact_review requires start_post_effect_run_multi with source_guard",
        );
      }
      if (args.source_guard !== undefined) {
        throw new Error(
          "invalid args `source_guard` for command `start_post_effect_run`: only multi consistency may use a source guard",
        );
      }
      const startPostEffectRun = requireNapiMethod(
        b,
        b.startPostEffectRun,
        "startPostEffectRun",
      );
      const { settings, apiKey, apiKeyError } =
        await resolvePostEffectAiSnapshot(b, args, d, "start_post_effect_run");
      const callerIdentity = a.callerIdentity;
      return parseWire(
        await startPostEffectRun(
          callerIdentity === undefined
            ? { ...args, expectedWorkspacePath }
            : { ...args, expectedWorkspacePath, callerIdentity },
          settings,
          apiKey,
          apiKeyError,
        ),
      );
    },
  },
  start_post_effect_run_multi: {
    run: async (b, a, d) => {
      const args = requireRecord(a, "args", "start_post_effect_run_multi");
      const expectedWorkspacePath = requireNonEmptyString(
        a,
        "expectedWorkspacePath",
        "start_post_effect_run_multi",
      );
      validateOptionalSqliteSourceGuard(args, "start_post_effect_run_multi");
      const startPostEffectRunMulti = requireNapiMethod(
        b,
        b.startPostEffectRunMulti,
        "startPostEffectRunMulti",
      );
      const { settings, apiKey, apiKeyError } =
        await resolvePostEffectAiSnapshot(
          b,
          args,
          d,
          "start_post_effect_run_multi",
        );
      const callerIdentity = a.callerIdentity;
      return parseWire(
        await startPostEffectRunMulti(
          callerIdentity === undefined
            ? { ...args, expectedWorkspacePath }
            : { ...args, expectedWorkspacePath, callerIdentity },
          settings,
          apiKey,
          apiKeyError,
        ),
      );
    },
  },
  abort_post_effect_run: {
    run: async (b, a) => {
      const runId = requireString(a, "runId", "abort_post_effect_run");
      const projectId = requireString(a, "projectId", "abort_post_effect_run");
      await requireNapiMethod(
        b,
        b.abortPostEffectRun,
        "abortPostEffectRun",
      )(runId, projectId);
      return null;
    },
  },
  retire_current_chat_input: {
    run: async (b, a) => {
      requireExactKeys(a, ["chatSessionId"], "retire_current_chat_input");
      const request = requireRetireCurrentChatInputRequest(a);
      const callerIdentity = callerIdentityWire(a);
      if (!callerIdentity) {
        throw new Error(
          "IPC_CAPTURE_CALLER_IDENTITY_REQUIRED: main-issued caller identity is missing",
        );
      }
      const raw = await requireNapiMethod(
        b,
        b.retireCurrentChatInput,
        "retireCurrentChatInput",
      )(request, callerIdentity);
      return parseRetireCurrentChatInputReceipt(parseWire(raw), request);
    },
  },
  capture_current_chat_input: {
    run: async (b, a) => {
      const allowedKeys = ["submission"];
      requireExactKeys(a, allowedKeys, "capture_current_chat_input");
      const submission = requireCaptureCurrentChatInputSubmission(a);
      const callerIdentity = callerIdentityWire(a);
      if (!callerIdentity) {
        throw new Error(
          "IPC_CAPTURE_CALLER_IDENTITY_REQUIRED: main-issued caller identity is missing",
        );
      }
      const raw = await requireNapiMethod(
        b,
        b.captureCurrentChatInput,
        "captureCurrentChatInput",
      )(submission, callerIdentity);
      return parseCaptureCurrentChatInputReceipt(parseWire(raw), submission);
    },
  },
  cancel_current_chat_input: {
    run: async (b, a) => {
      requireExactKeys(a, ["submission"], "cancel_current_chat_input");
      const submission = requireCancelCurrentChatInputSubmission(a);
      const callerIdentity = callerIdentityWire(a);
      if (!callerIdentity) {
        throw new Error(
          "IPC_CAPTURE_CALLER_IDENTITY_REQUIRED: main-issued caller identity is missing",
        );
      }
      const raw = await requireNapiMethod(
        b,
        b.cancelCurrentChatInput,
        "cancelCurrentChatInput",
      )(submission, callerIdentity);
      return parseCancelCurrentChatInputReceipt(parseWire(raw), submission);
    },
  },
  // NIR-1 local generation（DD-1b、DR-DD1B-2）。どれも Main が発行した caller
  // identity を要し、Main の gate（`nir1LocalGeneration.ts`）と D2a の
  // `nir1-restricted-only` を通った後にだけ届く。start の key の判定は Main の
  // symbol sidecar だけから取る。
  nir1_local_generation_start: {
    run: async (b, a) => {
      const intent = requireNir1LocalGenerationStartIntent(a);
      const verdict = requireNir1LocalMainKeyVerdict(a);
      const callerIdentity = requireNir1LocalCaller(
        a,
        "nir1_local_generation_start",
      );
      const raw = await requireNapiMethod(
        b,
        b.nir1LocalGenerationStart,
        "nir1LocalGenerationStart",
      )(intent, verdict, callerIdentity);
      return parseNir1LocalStartResult(raw);
    },
  },
  nir1_local_generation_continue: {
    run: async (b, a) => {
      const command = "nir1_local_generation_continue";
      const handle = requireNir1LocalHandle(a, command);
      const callerIdentity = requireNir1LocalCaller(a, command);
      const raw = await requireNapiMethod(
        b,
        b.nir1LocalGenerationContinue,
        "nir1LocalGenerationContinue",
      )({ handle }, callerIdentity);
      return parseNir1LocalContinueResult(raw);
    },
  },
  nir1_local_generation_cancel: {
    run: async (b, a) => {
      const command = "nir1_local_generation_cancel";
      const handle = requireNir1LocalHandle(a, command);
      const callerIdentity = requireNir1LocalCaller(a, command);
      const raw = await requireNapiMethod(
        b,
        b.nir1LocalGenerationCancel,
        "nir1LocalGenerationCancel",
      )({ handle }, callerIdentity);
      return parseNir1LocalCancelResult(raw);
    },
  },
  nir1_local_conversation_create: {
    run: async (b, a) => {
      const command = "nir1_local_conversation_create";
      requireExactKeys(a, ["purpose", "sceneId"], command);
      const purpose = requireNir1LocalPurpose(a, command);
      const sceneId = requireNir1LocalId(a, "sceneId", command);
      const callerIdentity = requireNir1LocalCaller(a, command);
      const raw = await requireNapiMethod(
        b,
        b.nir1LocalConversationCreate,
        "nir1LocalConversationCreate",
      )({ purpose, sceneId }, callerIdentity);
      return parseNir1LocalCreateResult(raw, purpose);
    },
  },
  nir1_local_conversation_list: {
    run: async (b, a) => {
      const command = "nir1_local_conversation_list";
      requireExactKeys(a, [], command);
      const callerIdentity = requireNir1LocalCaller(a, command);
      const raw = await requireNapiMethod(
        b,
        b.nir1LocalConversationList,
        "nir1LocalConversationList",
      )(callerIdentity);
      return parseNir1LocalListResult(raw);
    },
  },
  nir1_local_conversation_read: {
    run: async (b, a) => {
      const request = requireNir1LocalConversationReadRequest(a);
      const callerIdentity = requireNir1LocalCaller(
        a,
        "nir1_local_conversation_read",
      );
      const raw = await requireNapiMethod(
        b,
        b.nir1LocalConversationRead,
        "nir1LocalConversationRead",
      )(request, callerIdentity);
      return parseNir1LocalReadResult(raw, request);
    },
  },
  // AI チャット（Phase 3 バッチ3a）。send 系は napi に api キーを持たせない設計:
  // dispatch が getAiSettings で設定を読み、secrets(safeStorage) で実効キーを解決し、
  // 同じ settings スナップショットを第2引数、平文キーを第3引数で注入する。
  // args(camelCase 一式)は napi 側 ChatRequest が deserialize する（未知キーは無視）。
  // 返り値は Tauri と同形（ChatResponse / unit）。
  get_ai_settings: {
    run: async (b) => parseWire(await b.getAiSettings()),
  },
  send_chat_message: {
    run: async (b, a, d) => {
      optionalString(a, "expectedOllamaEndpoint", "send_chat_message");
      if (a.disableRetry429 !== undefined)
        requireBoolean(a, "disableRetry429", "send_chat_message");
      validateOptionalPositiveU32(
        a,
        "requestMaxOutputTokens",
        "send_chat_message",
      );
      requireNativeAiAuditContext(a, "send_chat_message");
      const { settings, apiKey } = await resolveRequiredAiKeyAndSettings(
        b,
        a,
        d,
        "send_chat_message",
        true,
      );
      // URL は設定との照合専用で、native へは渡さない。写すと列挙されない呼び出し元の情報が外れる。
      delete a.expectedOpenaiCompatibleBaseUrl;
      return parseWire(await b.sendChatMessage(a, settings, apiKey));
    },
  },
  send_chat_message_stream: {
    // fire-and-forget ストリーム。チャンク/完了/エラーは chat:stream-* イベント経由。
    // Tauri 同様、全ストリーム完了後に resolve（FE は SLOW_COMMANDS で 300s 許容）。
    run: async (b, a, d) => {
      optionalString(a, "expectedOllamaEndpoint", "send_chat_message_stream");
      validateOptionalPositiveU32(
        a,
        "requestMaxOutputTokens",
        "send_chat_message_stream",
      );
      requireNativeAiStreamCorrelation(a, "send_chat_message_stream");
      const { settings, apiKey } = await resolveRequiredAiKeyAndSettings(
        b,
        a,
        d,
        "send_chat_message_stream",
        true,
      );
      await b.sendChatMessageStream(a, settings, apiKey);
      return null;
    },
  },
  abort_chat_stream: {
    run: async (b, a) => {
      const streamId = requireStreamId(a, "abort_chat_stream");
      const transportTerminationObserved = await b.abortChatStream(streamId);
      return {
        abortCommandAcknowledged: true,
        transportTerminationObserved,
      };
    },
  },
  // AI Phase 3b。inline/agent/test は必須キー規則、models だけoptional lookup。
  save_ai_settings: {
    run: (b, a) =>
      saveAiSettings(
        requirePresent(a, "settings", "save_ai_settings"),
        a.before,
        () => b.getAiSettings(),
        requireNapiMethod(b, b.saveAiSettings, "saveAiSettings"),
        () => b.setAsideBrokenAiSettings?.(),
      ),
  },
  send_inline_ai_stream: {
    run: async (b, a, d) => {
      requirePresent(a, "messages", "send_inline_ai_stream");
      requireNativeAiStreamCorrelation(a, "send_inline_ai_stream");
      const sendInlineAiStream = requireNapiMethod(
        b,
        b.sendInlineAiStream,
        "sendInlineAiStream",
      );
      const { settings, apiKey } = await resolveRequiredAiKeyAndSettings(
        b,
        a,
        d,
        "send_inline_ai_stream",
        true,
      );
      await sendInlineAiStream(a, settings, apiKey);
      return null;
    },
  },
  abort_inline_ai_stream: {
    run: async (b, a) => {
      const streamId = requireStreamId(a, "abort_inline_ai_stream");
      const transportTerminationObserved = await requireNapiMethod(
        b,
        b.abortInlineAiStream,
        "abortInlineAiStream",
      )(streamId);
      return {
        abortCommandAcknowledged: true,
        transportTerminationObserved,
      };
    },
  },
  send_agent_message: {
    run: async (b, a, d) => {
      requirePresent(a, "messages", "send_agent_message");
      requirePresent(a, "tools", "send_agent_message");
      optionalString(a, "expectedOllamaEndpoint", "send_agent_message");
      validateOptionalPositiveU32(
        a,
        "requestMaxOutputTokens",
        "send_agent_message",
      );
      validateOptionalResolvedToolProtocol(
        a,
        "resolvedToolProtocol",
        "send_agent_message",
      );
      const audit = requireNativeAiAuditContext(a, "send_agent_message");
      const resumeGate = d.prepareLegacyAgentSend?.(audit);
      const sendAgentMessage = requireNapiMethod(
        b,
        b.sendAgentMessage,
        "sendAgentMessage",
      );
      const { settings, apiKey } = await resolveRequiredAiKeyAndSettings(
        b,
        a,
        d,
        "send_agent_message",
        true,
      );
      if (resumeGate?.reread) await resumeGate.reread();
      resumeGate?.assertCurrent(settings, a);
      const response = parseWire(await sendAgentMessage(a, settings, apiKey));
      let authorityArgs = a;
      if (d.recordLegacyAgentResponse) {
        // Match Native apply_provider_override using the settings captured for this send.
        const model =
          typeof a.model === "string" && a.model !== ""
            ? a.model
            : settings && typeof settings === "object" && "model" in settings
              ? settings.model
              : undefined;
        if (!(await d.recordLegacyAgentResponse(a, response, model)))
          return response;
        authorityArgs = { ...a, model };
      }
      return d.issueAgentAuthorityCapabilities
        ? d.issueAgentAuthorityCapabilities(authorityArgs, response)
        : response;
    },
  },
  list_ai_models: {
    run: async (b, a, d) => {
      requireString(a, "provider", "list_ai_models");
      optionalString(a, "selectedModelId", "list_ai_models");
      optionalString(a, "expectedOllamaEndpoint", "list_ai_models");
      const listAiModels = requireNapiMethod(b, b.listAiModels, "listAiModels");
      const { settings, apiKey } = await resolveOptionalAiKeyAndSettings(
        b,
        a,
        d,
        "list_ai_models",
      );
      return parseWire(await listAiModels(a, settings, apiKey));
    },
  },
  test_ai_connection: {
    run: async (b, a, d) => {
      requireString(a, "provider", "test_ai_connection");
      requireString(a, "model", "test_ai_connection");
      requireNativeAiAuditContext(a, "test_ai_connection");
      const testAiConnection = requireNapiMethod(
        b,
        b.testAiConnection,
        "testAiConnection",
      );
      const { settings, apiKey } = await resolveRequiredAiKeyAndSettings(
        b,
        a,
        d,
        "test_ai_connection",
        true,
      );
      return testAiConnection(a, settings, apiKey);
    },
  },
};

/**
 * Tauri `post_effect.rs` で role provider/model override を適用する effect。
 * typo / intra / meta_structure は既定 AI settings を読む従来契約なので、DTO に
 * override が混入してもキーlookupへ持ち込まない（別providerのキー誤注入防止）。
 */
const POST_EFFECT_ROLE_OVERRIDE_TYPES: ReadonlySet<string> = new Set([
  "consistency",
  "review",
  "intent_drift",
  "pseudo_comment",
  "impact_review",
  "timeline_consistency",
]);

interface PostEffectAiSnapshot {
  settings: unknown;
  apiKey: string | null;
  apiKeyError: string | null;
}

/**
 * post-effect専用のAI設定/secret snapshot。
 *
 * start command はcache hitならHTTPを行わないため、キー未登録だけでなく
 * safeStorage破損/復号失敗もここではinvoke rejectにしない。lookup例外を文字列へ
 * 固定してnativeへ渡し、cache miss時の背景taskが post_effect:error とDB failedへ
 * 着地させる。これによりFEがrun_id確定前イベントをbufferする既存契約も保てる。
 */
async function resolvePostEffectAiSnapshot(
  backend: NapiBackendLike,
  args: CommandArgs,
  deps: DispatchDeps,
  cmd: string,
): Promise<PostEffectAiSnapshot> {
  if (!deps.secrets) {
    throw new Error(`IPC_SECRETS_UNAVAILABLE: ${cmd}`);
  }
  const getApiKey = deps.secrets.getApiKeyForRequest;
  if (!getApiKey) {
    throw new Error(`IPC_SECRETS_UNAVAILABLE: ${cmd}`);
  }

  // 設定read・キーroute解決・native呼出しは同一snapshotを共有（TOCTOU防止）。
  const settings = parseWire(await backend.getAiSettings());
  const usesRoleOverride =
    typeof args.effect_type === "string" &&
    POST_EFFECT_ROLE_OVERRIDE_TYPES.has(args.effect_type);
  const provider = usesRoleOverride ? args.provider_override : undefined;
  const endpointId = usesRoleOverride ? args.endpoint_id_override : undefined;

  try {
    return {
      settings,
      apiKey:
        getApiKey.call(deps.secrets, settings, provider, endpointId) ?? null,
      apiKeyError: null,
    };
  } catch (error) {
    return {
      settings,
      apiKey: null,
      apiKeyError: toErrorString(error),
    };
  }
}

/**
 * チャット送信の設定スナップショット取得 + API キー解決。**設定は getAiSettings で
 * 1 回だけ読む**（返した `settings` を napi 送信へそのまま渡し、キー解決と送信を同一
 * スナップショットで行う — Tauri の単一 read_ai_settings と同じ原子性。2 度読みの
 * TOCTOU で「read#1 の provider のキーが read#2 の endpoint へ」流れる事故を防ぐ）。
 * secrets 不在は構成エラーとして明示。キー未設定時は resolveApiKeyForRequest が Tauri と
 * 同じ `No API key configured for <provider>` を throw する。
 *
 * MP-3b（DR-MP3-13）: Main の agent 送信も、この関数を共有する（再実装しない。
 * 設定を 1 回だけ読む規則はここにしかない）。
 */
export async function resolveRequiredAiKeyAndSettings(
  backend: NapiBackendLike,
  args: CommandArgs,
  deps: DispatchDeps,
  cmd: string,
  validateEndpointOverride = false,
): Promise<{ settings: unknown; apiKey: string }> {
  if (!deps.secrets) {
    throw new Error(`IPC_SECRETS_UNAVAILABLE: ${cmd}`);
  }
  const settings = parseWire(await backend.getAiSettings());
  if (validateEndpointOverride) {
    assertExplicitOpenaiCompatibleEndpointConfigured(settings, args, cmd);
  }
  const apiKey = deps.secrets.resolveApiKeyForRequest(
    settings,
    args.provider,
    args.endpointId,
  );
  return { settings, apiKey };
}

/**
 * The renderer seals an explicit OpenAI-compatible endpoint before begin and
 * dispatch. Re-check that identity against the same main-process settings
 * snapshot before resolving credentials or entering native code; otherwise a
 * deleted override would be silently retargeted to the active endpoint.
 * Non-compatible providers intentionally retain the legacy ignored-endpoint
 * behavior for older callers; the renderer rejects that contradiction.
 */
function assertExplicitOpenaiCompatibleEndpointConfigured(
  settings: unknown,
  args: CommandArgs,
  cmd: string,
): void {
  const requestedEndpointId = args.endpointId;
  const expectedUrl =
    cmd === "send_chat_message"
      ? optionalString(args, "expectedOpenaiCompatibleBaseUrl", cmd)
      : undefined;
  if (
    expectedUrl !== undefined &&
    (!expectedUrl.trim() ||
      args.provider !== "openai-compatible" ||
      typeof requestedEndpointId !== "string" ||
      !requestedEndpointId.trim())
  ) {
    throw new Error(
      `invalid args \`expectedOpenaiCompatibleBaseUrl\` for command \`${cmd}\``,
    );
  }
  if (
    typeof requestedEndpointId !== "string" ||
    requestedEndpointId.trim().length === 0
  ) {
    return;
  }
  const settingsRecord =
    typeof settings === "object" &&
    settings !== null &&
    !Array.isArray(settings)
      ? (settings as Record<string, unknown>)
      : {};
  const requestedProvider =
    typeof args.provider === "string" && args.provider.trim().length > 0
      ? args.provider
      : settingsRecord.provider;
  if (requestedProvider !== "openai-compatible") return;

  const configuredEndpoints = settingsRecord.openaiCompatibleEndpoints;
  let endpoint: Record<string, unknown> | undefined;
  if (Array.isArray(configuredEndpoints) && configuredEndpoints.length > 0) {
    endpoint = configuredEndpoints.find(
      (candidate) =>
        typeof candidate === "object" &&
        candidate !== null &&
        !Array.isArray(candidate) &&
        candidate.id === requestedEndpointId,
    );
  } else if (requestedEndpointId === "default") {
    const legacy = settingsRecord.openaiCompatible;
    if (
      typeof legacy === "object" &&
      legacy !== null &&
      !Array.isArray(legacy) &&
      "baseUrl" in legacy &&
      typeof legacy.baseUrl === "string" &&
      legacy.baseUrl.trim()
    ) {
      endpoint = legacy;
    }
  }
  if (
    !endpoint ||
    (expectedUrl !== undefined &&
      (typeof endpoint.baseUrl !== "string" ||
        endpoint.baseUrl.trim() !== expectedUrl))
  ) {
    throw new Error(
      `invalid args \`endpointId\` for command \`${cmd}\`: OpenAI-compatible endpoint is not configured`,
    );
  }
}

/** 旧 native binding を誤って組み合わせた場合も TypeError ではなく明示的に失敗させる。 */
function requireNapiMethod<T extends (...args: never[]) => unknown>(
  backend: NapiBackendLike,
  method: T | undefined,
  methodName: string,
): T {
  if (typeof method !== "function") {
    throw new Error(
      `${IPC_BACKEND_UNAVAILABLE_MARKER} native method ${methodName}`,
    );
  }
  return method.bind(backend) as T;
}

/** list_ai_models専用: 未登録キーだけを空文字へ畳み、破損/復号エラーは伝播。 */
async function resolveOptionalAiKeyAndSettings(
  backend: NapiBackendLike,
  args: CommandArgs,
  deps: DispatchDeps,
  cmd: string,
): Promise<{ settings: unknown; apiKey: string }> {
  if (!deps.secrets) {
    throw new Error(`IPC_SECRETS_UNAVAILABLE: ${cmd}`);
  }
  const getApiKey = deps.secrets.getApiKeyForRequest;
  if (!getApiKey) {
    throw new Error(`IPC_SECRETS_UNAVAILABLE: ${cmd}`);
  }
  const settings = parseWire(await backend.getAiSettings());
  assertExplicitOpenaiCompatibleEndpointConfigured(settings, args, cmd);
  const apiKey =
    getApiKey.call(deps.secrets, settings, args.provider, args.endpointId) ??
    "";
  return { settings, apiKey };
}

/**
 * lint_text の napi reason（LintError の {type,data} JSON 文字列）を
 * object reject へ復元する。JSON でない / 形が違う場合は元のエラーを
 * そのまま返す（引数検証エラー等は文字列ワイヤのまま）。
 */
function restoreLintWireError(e: unknown): unknown {
  const message = toErrorString(e);
  try {
    const parsed: unknown = JSON.parse(message);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "type" in parsed
    ) {
      return new WireErrorValue(parsed, message);
    }
  } catch {
    // JSON でなければ文字列ワイヤのまま
  }
  return e;
}

/**
 * main-TS 実装コマンドのハンドラ集合。実体は electron/main/shellCommands.ts
 * （窓ハンドルへの束縛が要るため ipc ルーターが invoke ごとに組み立てる）。
 */
export type ShellCommandHandlers = Readonly<
  Record<string, (args: CommandArgs) => Promise<unknown>> & {
    [AGENT_APPROVAL_BEGIN_COMMAND]?: (
      args: unknown,
    ) => Promise<AgentApprovalBeginResult>;
    [AGENT_APPROVAL_ANSWER_COMMAND]?: (
      args: unknown,
    ) => Promise<AgentApprovalAnswerResult>;
    [AGENT_APPROVAL_GET_COMMAND]?: (
      args: unknown,
    ) => Promise<AgentApprovalGetResult>;
    [AGENT_RUN_CHECKPOINT_COMMAND]?: (
      args: unknown,
    ) => Promise<AgentRunCheckpointResponse>;
    [AGENT_RUN_NOTIFY_COMMAND]?: (
      args: unknown,
    ) => Promise<AgentRunNotifyResponse>;
  } & {
    [Command in AgentRunResumeCommand]?: (
      args: unknown,
    ) => Promise<AgentRunResumeResponses[Command]>;
  }
>;

/**
 * main-TS 実装コマンド名（§4.3 の表 + Phase 3 追補の export / logs +
 * バッチ2 の external_mount）。external_mount 系は ipc ルーターが
 * ExternalMountManager から注入する（registry/watcher が invoke を跨いで
 * 持続するため per-invoke の buildShellCommandHandlers には含めない）。
 * 到達不能だった旧 external_mount_list は両ランタイムから撤去済み。
 */
export const SHELL_COMMAND_NAMES: readonly string[] = [
  "mastra_memory_consent_status",
  "mastra_memory_consent_request",
  "mastra_memory_consent_revoke",
  "export_save_text",
  "export_save_bytes",
  "open_log_dir",
  "semantic_reranker_shadow_record",
  "external_mount_register",
  "external_mount_unregister",
  "external_mount_read_file",
  "external_mount_write_file",
  "external_mount_file_mtime",
  "external_mount_scan",
  // API キー保管（Phase 3 バッチ3a — safeStorage）。ipc ルーターが keyStore
  // (SecretsBridge) から extraShellHandlers として注入する（状態が invoke を跨いで
  // 持続するため per-invoke の buildShellCommandHandlers には含めない）。has は bool、
  // save/delete は unit。平文キーは save の引数としてのみ main へ渡り renderer に返さない。
  "has_api_key",
  "save_api_key",
  "delete_api_key",
  // CLI AI（Phase 3 バッチ3c）: main の常駐 child-process manager。napi backend
  // 不在時も利用でき、send/abort は同一 manager の active process を共有する。
  "detect_cli_binary",
  "test_cli_connection",
  "list_cli_models",
  "send_cli_chat_stream",
  "abort_cli_chat_stream",
  // Codex App Server high-level commands. Raw JSON-RPC methods/params never
  // cross this boundary; the manager validates ownership and read-only policy.
  "codex_app_get_status",
  "codex_app_test_connection",
  "codex_app_list_models",
  "codex_app_start_turn",
  "codex_app_interrupt_turn",
  "codex_app_update_history_revision",
  "codex_app_respond_to_request",
  "codex_app_archive_session_thread",
  "codex_app_set_thread_name",
  // Vivliostyle（Phase 3 バッチ5）: main常駐managerがbuild/preview child、
  // output token、native保存dialogをinvoke間で共有する。
  "vivliostyle_detect",
  "vivliostyle_build",
  "vivliostyle_abort_build",
  "vivliostyle_save_output",
  "vivliostyle_preview_start",
  "vivliostyle_preview_stop",
  // MCP（Phase 3 Batch 5）: mainがstandalone sidecarを解決し、workspaceは
  // native Backendから取得する。rendererへは実行可能pathとargsだけを返す。
  "get_mcp_config",
  // Electron updater（Phase 4）: main の単一 manager が check/download/install
  // state と electron-updater listener を invoke 間で共有する。
  "updater_check",
  "updater_download",
  "updater_install",
  // Mozkey IbG: official GitHub Release selection, checksum verification,
  // and native installer launch are owned by one stateful main manager.
  "mozkey_download_and_install",
  // DA-2 (DR-DA2-9, DR-DA2-16): processed by Electron main itself before the
  // profile gate's invoke check, never forwarded to Native. Both answer
  // closed codes only.
  PROFILE_ACTIVATION_REQUEST_COMMAND,
  PROFILE_EGRESS_STATUS_COMMAND,
  // PUB-G #36 (DR-PUBG-36-1): the renderer's "has unsaved edits" flag for
  // the fatal-exit confirmation. Main-local; never reaches Native.
  REPORT_UNSAVED_EDITS_COMMAND,
  // モデル能力の registry の写し（PR-C2、Q17）: 採用済みの写し（cache、無ければ同梱）を返す読み取り
  // 専用の 1 本。main の常駐 manager が持ち、Native へは行かない。取得を始める command は無い。
  MODEL_CAPABILITY_SNAPSHOT_COMMAND,
  AGENT_RUN_NOTIFY_COMMAND,
  AGENT_RUN_CHECKPOINT_COMMAND,
  "agent_run_interrupted_status" satisfies AgentRunResumeCommand,
  "agent_run_interrupted_content" satisfies AgentRunResumeCommand,
  "agent_run_close_after_preserve" satisfies AgentRunResumeCommand,
  "agent_run_resume" satisfies AgentRunResumeCommand,
  AGENT_APPROVAL_BEGIN_COMMAND,
  AGENT_APPROVAL_ANSWER_COMMAND,
  AGENT_APPROVAL_GET_COMMAND,
  // Mastra agent turn (MP-3b, DR-MP3-4): a start that settles when the turn
  // does, and its cancel. Both are Main-owned; the route is closed in every
  // product launch (`mastraAgentTurnGate.ts`) and never reaches Native.
  MASTRA_AGENT_TURN_START_COMMAND,
  MASTRA_AGENT_TURN_CANCEL_COMMAND,
  // MP-5a: renderer answers one Main-owned UI-tool question.
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
];

// ─────────────────────────────────────────────────────────────────────────────
// invoke ディスパッチ（純関数 — ipc.ts はこれを ipcMain.handle に接続するだけ）
// ─────────────────────────────────────────────────────────────────────────────

export interface DispatchDeps {
  /** Main's optional memory participant serializes a clear with this conversation's SDK turns. */
  withObservationClear?: (
    projectId: string,
    threadId: string,
    clear: () => Promise<string>,
  ) => Promise<string>;
  /** .node ロード失敗時は null（fail-soft: 明示エラー envelope を返す）。 */
  backend: NapiBackendLike | null;
  shell: ShellCommandHandlers;
  /**
   * API キー解決の窓口（safeStorage）。AI チャットコマンドが送信直前にキーを
   * 解決するために使う。未注入時、チャットコマンドは IPC_SECRETS_UNAVAILABLE で
   * 明示 reject する（他コマンドは影響なし）。
   */
  secrets?: SecretsResolver;
  /**
   * mainから全窓へ送るイベント窓口。manual license mutationの返却DTOを
   * 呼出元以外のZustand storeにも即時反映するために使う。
   */
  broadcast?: (channel: string, payload: unknown) => void;
  prepareLegacyAgentSend?: (audit: CommandArgs) =>
    | {
        reread?: () => Promise<void>;
        assertCurrent(settings: unknown, args: CommandArgs): void;
      }
    | undefined;
  /** Only the legacy send records before Main considers issuing tool capabilities. */
  recordLegacyAgentResponse?: (
    args: CommandArgs,
    response: unknown,
    model: unknown,
  ) => Promise<boolean>;
  /** Main-owned, turn-scoped capabilities are issued only by Electron main. */
  issueAgentAuthorityCapabilities?: (
    args: CommandArgs,
    response: unknown,
  ) => Promise<unknown> | unknown;
}

/**
 * コマンド 1 件を実行して Envelope に畳む。**決して throw しない**（§5.2）。
 * 優先順位: napi コマンド表 → main-TS ハンドラ → IPC_UNIMPLEMENTED。
 * 移植済みcommandを古いshell stubが遮蔽しないよう、明示NAPI表を権威にする。
 */
export async function dispatchInvoke(
  cmd: string,
  args: CommandArgs,
  deps: DispatchDeps,
): Promise<Envelope> {
  try {
    assertNoHumanApprovalInRequest(args);
    if (Object.hasOwn(NAPI_COMMANDS, cmd)) {
      if (!deps.backend) {
        return failureEnvelope(`${IPC_BACKEND_UNAVAILABLE_MARKER} ${cmd}`);
      }
      return {
        ok: true,
        value: await NAPI_COMMANDS[cmd].run(deps.backend, args, deps),
      };
    }
    if (Object.hasOwn(deps.shell, cmd)) {
      if (cmd === "send_cli_chat_stream") {
        await assertCliAiAuditDispatchPrecondition(args, deps.backend);
      }
      return { ok: true, value: await deps.shell[cmd](args) };
    }
    return failureEnvelope(unimplementedError(cmd));
  } catch (e) {
    if (e instanceof ExternalMountWriteConflict) {
      return { ...failureEnvelope(e.message), kind: e.kind };
    }
    if (e instanceof WireErrorValue) {
      return failureEnvelope(e.message, e.value);
    }
    return failureEnvelope(toErrorString(e));
  }
}
