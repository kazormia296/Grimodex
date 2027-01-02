import { useRef, useEffect, useState } from "react";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { announce } from "@/lib/a11y/announcer";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import { isWorkspaceSwitchingError } from "@/features/concurrency/workspaceSwitching";
import { isWorkspaceQuarantinedError } from "@/features/concurrency/workspaceQuarantined";
import { notifyWorkspaceQuarantined } from "@/features/concurrency/notifyWorkspaceQuarantined";
import type { EditorSaveAttemptResult } from "@/features/editor/document/editorSaveResult";
import {
  AlreadyNotifiedSaveError,
  DocumentMutationLeaseActiveError,
  SaveDeferredError,
} from "@/features/editor/document/saveErrors";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
  type QuiescenceProviderFlushOptions,
} from "@/lib/quiescenceProviders";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import {
  documentIdFromKey,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  cancelEditorAnalysisTask,
  scheduleEditorAnalysisTask,
} from "@/lib/editorAnalysisScheduler";
export { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";

type ReportPersisted = (result: EditorSaveAttemptResult) => void;

/** saveFn に渡す option。`background` は debounce 経由の背景の保存だけが付ける。 */
export interface AutoSaveSaveOptions extends QuiescenceProviderFlushOptions {
  /**
   * debounce の timer 経由（flush ではない）。T0 での延期（`SaveDeferredError`）と
   * 外部置換の lease への入場拒否の silent retry は、この保存でだけ許される。
   */
  background?: boolean;
  /** Recheck split-scene admission at the actual save capture point. */
  canSaveBeforeInlineAi?: () => boolean;
  reportPersisted?: ReportPersisted;
}

/**
 * 保存を延期（`SaveDeferredError`）したあと、次の試行までの間隔。
 * 伏線 mark の更新が日本語の変換中で適用できない間だけ使う短い値（EAR-7。
 * 通常の debounce より短く、変換が終われば次の試行が通る。上限は置かない）。
 */
export const SAVE_DEFER_RETRY_MS = 300;

/**
 * 背景の保存の silent defer／silent retry（lease 拒否）が、この時間続いたら診断の
 * warn を 1 回だけ出す（EAR-22）。止める上限ではない（EAR-13・EAR-15 の「上限なし」は
 * 維持する）。以前は拒否のたびに toast が出て失敗に気付けたが、今は IPC が返らない
 * 外部置換や IME の異常で背景の保存が黙って止まっても痕跡が無いため、観測だけ足す。
 */
export const SILENT_RETRY_WARN_MS = 10_000;

/**
 * 明示 flush の option。`editorStaysOpen` は、flush の後も editor が開いたまま
 * 作者が打ち続ける呼び手（手動保存 Ctrl+S）だけが付ける（EAR-25）。
 * 閉じる・切替・quiescence の flush は付けず、従来どおり回し切る。
 */
export interface AutoSaveFlushOptions extends QuiescenceProviderFlushOptions {
  editorStaysOpen?: boolean;
  canSaveBeforeInlineAi?: () => boolean;
}

type Preparation = "done" | "failed" | "deferred";

export interface AutoSave {
  /**
   * Queues a new user mutation. Returns false while a destructive lifecycle
   * lease is active; already-pending persistence remains drainable by flush().
   */
  schedule: (reason?: "keep") => boolean;
  captureReservation: () => (confirmed: () => boolean) => void;
  prepare: (
    dirty: () => boolean,
    canSave: () => boolean,
    reportPersisted?: ReportPersisted,
  ) => Preparation | Promise<Preparation>;
  cancel: () => void;
  /**
   * Stop background persistence without discarding the queued edit. Explicit
   * quiesce fails while a paused edit exists, so workspace switching cannot
   * silently abandon a conflict-staged buffer.
   */
  pause: () => void;
  resume: () => void;
  flush: (options?: AutoSaveFlushOptions) => Promise<void>;
  setDelay: (delayMs: number) => void;
  status: () => AutoSaveStatus;
}

/** 保存の途中／保存できていない文がある／どちらでもない。 */
export type AutoSaveStatus = "saving" | "unsaved" | "clean";

export interface AutoSaveLifecycle {
  /** Effect setup, including React StrictMode's post-cleanup reactivation. */
  onActivate?: () => void;
  /** Runs synchronously before the unmount flush starts. */
  onRetire?: () => void;
  /** Exact persistence target used by explicit per-document discard. */
  documentKey?: () => DocumentKey | null;
  /**
   * 外れた後も残る下書きの持ち主（`codex:<id>` など）。中央のタブがその項目を開く前に、
   * この持ち主の下書きを保存し直す。
   */
  detachedOwner?: () => string | null;
}

/**
 * 生存中の AutoSave インスタンスの registry。workspace 切替 (open_workspace)
 * の直前に、マウント中の全エディタ/パネルの未保存 debounce を強制 flush する
 * ため (quiesce)。DB コマンドの async 化 (M3) で切替と save が並行しうるため、
 * 切替前に書き込みを静止させないと旧 workspace 向けの save が新 workspace の
 * DB に落ちる。
 */
const activeAutoSaves = new Map<AutoSave, number>();
const retiringAutoSaves = new Map<AutoSave, Set<() => void>>();
const autoSaveDocumentKeyProviders = new WeakMap<
  AutoSave,
  () => DocumentKey | null
>();
const autoSavePendingWorkChecks = new WeakMap<
  AutoSave,
  (proposal?: boolean) => boolean
>();
const autoSaveDetachedOwners = new WeakMap<AutoSave, () => string | null>();
let autoSaveRegistryRevision = 0;
let draftGeneration = 0;
const MAX_REGISTRY_DRAIN_ROUNDS = 50;
/** 保存か flush の実行中、または自動の再試行の予定がある。失敗して止まった分は含めない。 */
const autoSaveWriteChecks = new WeakMap<AutoSave, () => boolean>();

/**
 * 閉じた画面がこの文書を今書いているか、これから書く予定がある。保存は起こさない。
 * 偽に変わる時は subscribeAutoSaveUnsavedState の購読に通知が届く。
 */
export function hasRetiringSave(documentKey: DocumentKey): boolean {
  const target = encodeDocumentKey(documentKey);
  return [...retiringAutoSaves.keys()].some(
    (instance) =>
      autoSaveTargetsDocument(instance, target) &&
      autoSaveWriteChecks.get(instance)?.(),
  );
}

const unsavedStateListeners = new Set<(hasUnsaved: boolean) => void>();

/**
 * Subscribe to "does any AutoSave still hold unsaved work". Fires with the
 * current value on every state change that can flip it (callers dedupe).
 * Used to tell Electron main, which reads it only before a fatal exit.
 */
export function subscribeAutoSaveUnsavedState(
  listener: (hasUnsaved: boolean) => void,
): () => void {
  unsavedStateListeners.add(listener);
  return () => {
    unsavedStateListeners.delete(listener);
  };
}

function notifyAutoSaveUnsavedState(): void {
  if (unsavedStateListeners.size === 0) return;
  const hasUnsaved = hasAnyPendingOrFailedAutoSave();
  for (const listener of [...unsavedStateListeners]) {
    try {
      listener(hasUnsaved);
    } catch {
      // A reporter failure must never break persistence.
    }
  }
}

function markAutoSaveRegistryChanged(): void {
  autoSaveRegistryRevision++;
  notifyAutoSaveUnsavedState();
}

function finalizeRetiringAutoSave(instance: AutoSave): void {
  const unregisters = retiringAutoSaves.get(instance);
  if (!unregisters) return;
  retiringAutoSaves.delete(instance);
  markAutoSaveRegistryChanged();
  for (const unregister of unregisters) unregister();
}

/** useAutoSave がマウント時に登録する。戻り値は登録解除関数。 */
export function registerAutoSaveForQuiesce(instance: AutoSave): () => void {
  activeAutoSaves.set(instance, (activeAutoSaves.get(instance) ?? 0) + 1);
  markAutoSaveRegistryChanged();
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    const remaining = (activeAutoSaves.get(instance) ?? 1) - 1;
    if (remaining > 0) activeAutoSaves.set(instance, remaining);
    else activeAutoSaves.delete(instance);
    markAutoSaveRegistryChanged();
  };
}

/**
 * 生存中の全 AutoSave の pending save を flush して完了を待つ。
 * 通常の background save は失敗を toast で通知して未処理 reject を出さないが、
 * workspace 切替前の明示的な flush は失敗を呼び出し元へ伝播する。1 件でも
 * 永続化できなければ切替側が native swap を中断できる。
 */
async function flushMatchingAutoSaves(
  matches: (documentKey: DocumentKey | null) => boolean,
  options?: QuiescenceProviderFlushOptions,
): Promise<void> {
  const failures: unknown[] = [];
  const failedInstances = new Set<AutoSave>();

  for (let round = 0; round < MAX_REGISTRY_DRAIN_ROUNDS; round++) {
    const revisionAtStart = autoSaveRegistryRevision;
    const instances = new Set([
      ...activeAutoSaves.keys(),
      ...retiringAutoSaves.keys(),
    ]);
    const candidates = [...instances].filter((instance) => {
      if (failedInstances.has(instance)) return false;
      let documentKey: DocumentKey | null;
      try {
        documentKey = autoSaveDocumentKeyProviders.get(instance)?.() ?? null;
      } catch {
        // A detached editor whose identity getter broke may still own stale
        // manuscript content. Conservatively drain it for scoped boundaries;
        // ordinary non-editor AutoSaves return null without throwing.
        return true;
      }
      return matches(documentKey);
    });
    const results = await Promise.allSettled(
      candidates.map(async (autoSave) => {
        await autoSave.flush(options);
        finalizeRetiringAutoSave(autoSave);
      }),
    );
    results.forEach((result, index) => {
      if (result.status !== "rejected") return;
      const instance = candidates[index];
      if (instance) failedInstances.add(instance);
      failures.push(result.reason);
    });

    // Mount/StrictMode/virtualization cleanup may mutate the registry while
    // an earlier snapshot is awaiting persistence. Re-snapshot until one full
    // round observes no registration/retirement/finalization changes.
    if (autoSaveRegistryRevision !== revisionAtStart) continue;
    if (failures.length > 0) {
      const message =
        failures.length === 1 && failures[0] instanceof Error
          ? failures[0].message
          : "One or more AutoSave flushes failed";
      throw new AggregateError(failures, message);
    }
    return;
  }

  throw new Error("AutoSave registry did not reach quiescence");
}

export async function flushAllAutoSaves(
  options?: QuiescenceProviderFlushOptions,
): Promise<void> {
  await flushMatchingAutoSaves(() => true, options);
}

/**
 * Retry only retired detail autosaves owned by one detail entity.
 * `after`（欄が出ている側の保存）があれば成功の後に流し、失敗した時は流さない。古い
 * 下書きを、新しい文の保存と並行に書かないため。
 */
export function flushDetachedAutoSaves(
  owner: string,
  after?: Promise<unknown> | null,
): Promise<void> | null {
  const instances = [...retiringAutoSaves.keys()].filter((instance) => {
    try {
      return autoSaveDetachedOwners.get(instance)?.() === owner;
    } catch {
      return false;
    }
  });
  if (instances.length === 0) return null;
  const retry = () =>
    Promise.allSettled(
      instances.map(async (instance) => {
        await instance.flush();
        finalizeRetiringAutoSave(instance);
      }),
    ).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(failures, "Detached AutoSave flush failed");
    });
  return after ? after.then(retry) : retry();
}

/** Drain active and retiring AutoSaves for every variant of one entity. */
export async function flushAutoSavesForEntity(
  kind: DocumentKey["kind"],
  documentId: string,
): Promise<void> {
  await flushMatchingAutoSaves(
    (key) => key?.kind === kind && documentIdFromKey(key) === documentId,
  );
}

/** Drain active and retiring AutoSaves of one document kind. */
export async function flushAutoSavesForKind(
  kind: DocumentKey["kind"],
): Promise<void> {
  await flushMatchingAutoSaves((key) => key?.kind === kind);
}

function autoSaveTargetsDocument(
  autoSave: AutoSave,
  encodedTarget: string,
): boolean {
  try {
    const current = autoSaveDocumentKeyProviders.get(autoSave)?.() ?? null;
    return !!current && encodeDocumentKey(current) === encodedTarget;
  } catch {
    // A destroyed component getter cannot prove its identity. The global
    // recovery path still retains it, but a document-scoped probe must not
    // claim that an unrelated file has a draft.
    return false;
  }
}

/** 閉じた画面の保存で、その画面が `owners` に入っている。 */
function isRetiredSaveOf(
  autoSave: AutoSave,
  owners: ReadonlySet<string>,
): boolean {
  if (!retiringAutoSaves.has(autoSave)) return false;
  const owner = autoSaveDetachedOwners.get(autoSave)?.();
  return !!owner && owners.has(owner);
}

/**
 * True only when an active or retiring AutoSave for this exact document still
 * owns queued, in-flight, or failed persistence work. A clean mounted editor
 * does not block external file import. Retired AutoSaves of the `exceptOwners`
 * are not counted.
 */
export function hasPendingOrFailedAutoSaveForDocument(
  documentKey: DocumentKey,
  proposal = false,
  exceptOwners?: ReadonlySet<string>,
): boolean {
  const target = encodeDocumentKey(documentKey);
  const instances = new Set([
    ...activeAutoSaves.keys(),
    ...retiringAutoSaves.keys(),
  ]);
  return [...instances].some(
    (autoSave) =>
      autoSaveTargetsDocument(autoSave, target) &&
      !(exceptOwners && isRetiredSaveOf(autoSave, exceptOwners)) &&
      (autoSavePendingWorkChecks.get(autoSave)?.(proposal) ?? true),
  );
}

/**
 * True when an active or retiring AutoSave for any variant of this entity still
 * owns queued, in-flight, or failed persistence work. An editor that is in the
 * middle of switching documents keeps this even after its dirty mark is gone.
 */
export function hasPendingOrFailedAutoSaveForEntity(
  kind: DocumentKey["kind"],
  documentId: string,
): boolean {
  const instances = new Set([
    ...activeAutoSaves.keys(),
    ...retiringAutoSaves.keys(),
  ]);
  return [...instances].some((autoSave) =>
    ownsUnsavedEntityWork(autoSave, kind, documentId),
  );
}

/** 上と同じ判定を、開いている画面だけで行う。閉じた画面に残る下書きは数えない。 */
export function hasUnsavedOpenEditorForEntity(
  kind: DocumentKey["kind"],
  documentId: string,
): boolean {
  return [...activeAutoSaves.keys()].some(
    (autoSave) =>
      !retiringAutoSaves.has(autoSave) &&
      ownsUnsavedEntityWork(autoSave, kind, documentId),
  );
}

/**
 * 閉じた画面に残るこの項目の下書きを、選ばれるまで保存しない状態で持つ。
 * 項目を消して入れ直した後に、下書きがその本文へ黙って書かれないため。
 * 走っている途中の保存は止まらないので、その終わりを返す。
 */
export function pauseClosedDraftsForEntity(
  kind: DocumentKey["kind"],
  documentId: string,
): Promise<void> {
  const drafts = [...retiringAutoSaves.keys()].filter((autoSave) =>
    autoSaveTargetsEntity(autoSave, kind, documentId),
  );
  for (const draft of drafts) draft.pause();
  return Promise.allSettled(drafts.map((draft) => draft.flush())).then(
    () => undefined,
  );
}

function autoSaveTargetsEntity(
  autoSave: AutoSave,
  kind: DocumentKey["kind"],
  documentId: string,
): boolean {
  try {
    const key = autoSaveDocumentKeyProviders.get(autoSave)?.() ?? null;
    return key?.kind === kind && documentIdFromKey(key) === documentId;
  } catch {
    return false;
  }
}

function ownsUnsavedEntityWork(
  autoSave: AutoSave,
  kind: DocumentKey["kind"],
  documentId: string,
): boolean {
  return (
    autoSaveTargetsEntity(autoSave, kind, documentId) &&
    (autoSavePendingWorkChecks.get(autoSave)?.() ?? true)
  );
}

/**
 * True when any active or retiring AutoSave still owns queued, in-flight, or
 * failed persistence work. Main asks this before it force-exits after a
 * native shutdown failure, so unsaved text is never dropped silently.
 */
export function hasAnyPendingOrFailedAutoSave(): boolean {
  const instances = new Set([
    ...activeAutoSaves.keys(),
    ...retiringAutoSaves.keys(),
  ]);
  return [...instances].some(
    (autoSave) => autoSavePendingWorkChecks.get(autoSave)?.() ?? true,
  );
}

/** Monotonic topology revision used by cross-registry scoped drains. */
export function getAutoSaveRegistryRevision(): number {
  return autoSaveRegistryRevision;
}

/** Explicit destructive lifecycle path used only after user confirmation. */
export function discardAllAutoSaves(): void {
  const instances = new Set([
    ...activeAutoSaves.keys(),
    ...retiringAutoSaves.keys(),
  ]);
  for (const autoSave of instances) {
    autoSave.cancel();
    finalizeRetiringAutoSave(autoSave);
  }
}

/**
 * 「ファイルから再読み込み」を選んだ時に、この文書の開いている画面の保存をやめる。
 * 閉じた画面のうち `keptOwners` の下書きは、次に開いた時に選ばれるまで、保存しない
 * 状態で持つ。
 */
export function discardOpenAutoSavesForDocument(
  documentKey: DocumentKey,
  keptOwners: ReadonlySet<string>,
): void {
  const target = encodeDocumentKey(documentKey);
  const instances = new Set([
    ...activeAutoSaves.keys(),
    ...retiringAutoSaves.keys(),
  ]);
  for (const autoSave of instances) {
    if (!autoSaveTargetsDocument(autoSave, target)) continue;
    if (isRetiredSaveOf(autoSave, keptOwners)) {
      autoSave.pause();
      continue;
    }
    autoSave.cancel();
    finalizeRetiringAutoSave(autoSave);
  }
}

export function resolveRetiringEditorSave(
  key: DocumentKey,
  owner: string,
  keepDraft = false,
) {
  const target = encodeDocumentKey(key);
  const save = [...retiringAutoSaves.keys()].find(
    (instance) =>
      autoSaveDetachedOwners.get(instance)?.() === owner &&
      autoSaveTargetsDocument(instance, target),
  );
  if (!save) return;
  if (keepDraft) return save.pause();
  save.cancel();
  finalizeRetiringAutoSave(save);
}

registerQuiescenceProvider({
  id: createQuiescenceProviderId("mounted-auto-saves"),
  stage: "autosave",
  flush: flushAllAutoSaves,
  discard: discardAllAutoSaves,
  generation: () => draftGeneration,
});

const MAX_DRAIN_RUNS = 20;
let nextAutoSaveSchedulerId = 0;

function normalizeDelay(delayMs: number): number {
  return Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
}

export function createAutoSave(
  saveFn: (options?: AutoSaveSaveOptions) => Promise<void>,
  initialDelayMs: number,
): AutoSave {
  const schedulerKey = `autosave:${nextAutoSaveSchedulerId++}`;
  let timerArmed = false;
  let delayMs = normalizeDelay(initialDelayMs);
  let pending = false;
  // 通常予約だけに既存の受理通番を控える。保持と混ざった予約は通常保存に任せる。
  let reservation = 0;
  let confirmed: (() => boolean) | undefined;
  let lastFailed = false;
  let paused = false;
  /**
   * Latched when Core refuses a save because a C-query quarantine fences the
   * workspace. The fence is held until restart, so every further attempt would
   * fail the same way: stop timers and retries, keep the edit counted as
   * unsaved, and let the author copy the text out.
   */
  let quarantineError: unknown = null;
  let preexistingDraftPermit = false;
  /** cancel() のたびに進む。実行中の保存が cancel をまたいだかを見分ける。 */
  let cancelEpoch = 0;
  /** 次に張る timer だけが使う間隔（延期の再試行）。使ったら null に戻す。 */
  let nextTimerDelayMs: number | null = null;
  /** 連続した silent defer／retry の開始時刻と、診断を出したか（done・失敗・cancel で消す）。 */
  let silentStreak: {
    startedAt: number;
    count: number;
    warned: boolean;
  } | null = null;
  /**
   * AutoSave instance ごとの単一 drain。saveFn 自体はこの loop からしか呼ばず、
   * 実行中の schedule は pending=true へ畳み込む。これにより古い save が新しい
   * save より後に完了する並行 write と、単一 inFlight slot の上書きを防ぐ。
   */
  let inFlight: Promise<void> | null = null;

  // 自動保存は数秒おきに発火するため、成功を毎回読み上げると SR 利用者の
  // 執筆を妨げる。失敗 → 成功の回復時のみ announce する (失敗時は Sonner の
  // toast が読み上げるので announce しない: 二重読み上げ防止)。
  /** silent defer／retry を数え、閾値を超えたら診断を 1 回だけ残す（本文は出さない）。 */
  function noteSilentOutcome(operation: "save-defer" | "lease-retry"): void {
    const now = Date.now();
    const streak = (silentStreak ??= {
      startedAt: now,
      count: 0,
      warned: false,
    });
    streak.count += 1;
    const elapsedMs = now - streak.startedAt;
    if (streak.warned || elapsedMs < SILENT_RETRY_WARN_MS) return;
    streak.warned = true;
    debugLog.warn(
      "AutoSave",
      `background save has been silently retried for ${elapsedMs} ms`,
      {
        sensitivity: "safe",
        fields: { operation, count: streak.count, elapsedMs },
      },
    );
  }

  async function runSave(
    label: "save" | "flush",
    canSaveBeforeInlineAi?: () => boolean,
    reportPersisted?: ReportPersisted,
  ): Promise<"done" | "retry" | "defer"> {
    try {
      const options: AutoSaveSaveOptions = {
        ...(preexistingDraftPermit ? { preexistingDraft: true } : {}),
        ...(label === "save" ? { background: true } : {}),
        ...(canSaveBeforeInlineAi ? { canSaveBeforeInlineAi } : {}),
        ...(reportPersisted ? { reportPersisted } : {}),
      };
      if (Object.keys(options).length > 0) {
        await saveFn(options);
      } else {
        await saveFn();
      }
      silentStreak = null;
      if (lastFailed) {
        lastFailed = false;
        announce(i18next.t("autoSave.recovered"));
      }
      return "done";
    } catch (e) {
      // 背景の保存だけが受ける「失敗ではない」2 つ。toast も lastFailed も無しで、
      // dirty（pending）を維持して後で再試行する。flush は従来どおり失敗として伝える。
      // 分割ペインの AI 開始前 flush も延期できる。その場合、最終判定が再試行を決める。
      if (label === "save" || canSaveBeforeInlineAi) {
        // T0 より前に返る延期（伏線 mark の更新が変換中）。短い間隔で張り直す。
        if (e instanceof SaveDeferredError) {
          noteSilentOutcome("save-defer");
          return "defer";
        }
        // 保存中に打った分の追従保存が、外部置換の lease に当たった。
        // lease が外れるまで通常の debounce で再試行する（競合の案内が本文を守る）。
        if (label === "save" && e instanceof DocumentMutationLeaseActiveError) {
          noteSilentOutcome("lease-retry");
          return "retry";
        }
      }
      silentStreak = null;
      lastFailed = true;
      const detail = errorDetail(e);
      debugLog.error("AutoSave", `${label} failed`, detail);
      // 発生源で通知済みの失敗はトーストを重ねない (二重通知防止)。
      // workspace 切替中の明示拒否 (Rust with_db の WORKSPACE_SWITCHING) は
      // 生メッセージではなく i18n 済みの短い文言で知らせる。dirty は維持され、
      // 次の入力/スケジュールでリトライされる。
      if (isWorkspaceQuarantinedError(e)) {
        // Unlike a switch, retrying cannot clear a quarantine. The edit stays
        // pending (unsaved) but no timer or drain retry is armed again.
        const firstTime = quarantineError === null;
        quarantineError = e;
        pending = true;
        clearTimer();
        // One sticky toast shared by every mounted AutoSave instance. A
        // store-owned failure (AlreadyNotifiedSaveError carrying the cause)
        // is not "already notified" of the quarantine guidance: the store
        // only emits the same sticky toast (same id, so no duplicate) or a
        // generic failure toast, never the restart guidance this instance
        // owns. Hence no AlreadyNotifiedSaveError exemption here.
        if (firstTime) notifyWorkspaceQuarantined();
      } else if (e instanceof AlreadyNotifiedSaveError) {
        // 通知済み: toast なし (debugLog / lastFailed / 回復 announce は通常どおり)
      } else if (isWorkspaceSwitchingError(e)) {
        toast.error(i18next.t("autoSave.workspaceSwitching"));
      } else {
        toast.error(i18next.t("autoSave.failed", { reason: rootCause(e) }));
      }
      // background caller は catch して未処理 reject を防ぐ。flush caller には
      // 同じ失敗を伝播し、workspace 切替や手動保存を成功扱いさせない。
      throw e;
    }
  }

  async function drain(
    label: "save" | "flush",
    singlePass = false,
    canSaveBeforeInlineAi?: () => boolean,
    prepareDrain = false,
    reportPersisted?: ReportPersisted,
  ): Promise<void> {
    let runs = 0;
    while (pending) {
      // A conflict can arrive while the preceding write is in flight. Keep
      // the coalesced follow-up queued until the user explicitly resolves it;
      // a follow-up would otherwise overwrite the external change (a save
      // does not carry the external revision) while the conflict banner is
      // visible.
      if (paused) return;
      if (quarantineError !== null) return;
      if (runs >= MAX_DRAIN_RUNS) {
        const error = new Error("AutoSave queue did not reach quiescence");
        lastFailed = true;
        // この drain 自身が処理しきれなかった pathological rerun はここで
        // 停止する。明示 flush は lastFailed を見て再試行できるが、background
        // timer が無限に再武装されることはない。
        pending = false;
        debugLog.warn(
          "AutoSave",
          `drain reached its ${MAX_DRAIN_RUNS}-run cap; quiescence failed`,
        );
        throw error;
      }
      runs++;
      // schedule が saveFn の await 中に来れば再び true になり、成功後に最新
      // snapshot をもう 1 回保存する。失敗時は runSave が reject し、次の
      // schedule / flush まで自動再試行しない。
      pending = false;
      confirmed = undefined;
      const epochAtStart = cancelEpoch;
      const outcome = await runSave(
        label,
        canSaveBeforeInlineAi,
        reportPersisted,
      );
      if (outcome !== "done") {
        // 失敗ではなく「今は保存しない」。dirty を戻して通常の経路（startDrain の
        // finally）に timer を張らせる。drain は pending=false にしてから呼ぶので、
        // 戻さないと打った分の再保存が消える。cancel をまたいだ場合は戻さない。
        // 前倒し（prepareDrain）だけは、延期の間に打った分を通常の debounce に任せる。
        if (cancelEpoch === epochAtStart && !(prepareDrain && pending)) {
          pending = true;
          nextTimerDelayMs = outcome === "defer" ? SAVE_DEFER_RETRY_MS : null;
        }
        return;
      }
      // 保存中に入力があって pending が立ち直していても、background の drain は
      // 即再実行しない。戻れば startDrain の finally が通常の debounce
      // （delayMs）で次の timer を張るので、連続入力でも保存が背中合わせに
      // 走らず、全文 snapshot の追記と 20 回の cap への到達を避けられる。
      // 明示 flush（閉じる・切替）は従来どおり即時に反復し、窓内の入力を
      // 取りこぼさない。
      if (label === "save") return;
      // editor を閉じない flush（手動保存）は 1 回で返す。窓内の入力は startDrain の
      // finally が通常の debounce で追従させる（打ち続ける間に即時の反復が
      // MAX_DRAIN_RUNS に達して、最後の分が次の打鍵まで未保存になるのを避ける）。
      if (singlePass) return;
    }
  }

  function startDrain(
    label: "save" | "flush",
    singlePass = false,
    canSaveBeforeInlineAi?: () => boolean,
    uncommitted?: () => boolean,
    reportPersisted?: ReportPersisted,
  ): Promise<void> {
    if (inFlight) return inFlight;
    // drain の開始を microtask へ送ってから inFlight を公開する。saveFn が
    // 同期的に schedule しても「idle」と誤認して timer を作らない。
    const run = Promise.resolve()
      .then(() => {
        if (uncommitted && !uncommitted()) return;
        // uncommitted を渡すのは前倒し（prepare）の呼び出しだけ。
        return drain(
          label,
          singlePass,
          canSaveBeforeInlineAi,
          uncommitted !== undefined,
          reportPersisted,
        );
      })
      .finally(() => {
        if (inFlight !== run) return;
        inFlight = null;
        // drain の終了判定と finally の間に schedule が入る競合でも request を
        // 失わない。flush 待機中なら flush 側がこの timer を消して即時 drain
        // し、background なら通常どおり debounce する。
        if (pending && !timerArmed) armTimer();
        // 前倒しで版だけ進んだ場合は未確定のまま残し、勝手に再送しない。
        if (!pending && !lastFailed && uncommitted?.()) pending = true;
        notifyAutoSaveUnsavedState();
      });
    inFlight = run;
    return run;
  }

  function clearTimer() {
    if (!timerArmed) return;
    cancelEditorAnalysisTask(schedulerKey);
    timerArmed = false;
  }

  function armTimer() {
    clearTimer();
    if (paused || quarantineError !== null) return;
    timerArmed = true;
    const timerDelayMs = nextTimerDelayMs ?? delayMs;
    nextTimerDelayMs = null;
    scheduleEditorAnalysisTask({
      key: schedulerKey,
      kind: "save",
      delayMs: timerDelayMs,
      run: async () => {
        timerArmed = false;
        // runSave が toast / debugLog を担当済み。共有 scheduler も reject を
        // 終端するため、background debounce は Global unhandled rejection に
        // ならない。
        await startDrain("save");
      },
    });
  }

  function cancel() {
    if (pending || lastFailed || inFlight) draftGeneration++;
    clearTimer();
    cancelEpoch++;
    confirmed = undefined;
    nextTimerDelayMs = null;
    silentStreak = null;
    pending = false;
    lastFailed = false;
    quarantineError = null;
    preexistingDraftPermit = false;
    notifyAutoSaveUnsavedState();
  }

  function pause() {
    paused = true;
    clearTimer();
    notifyAutoSaveUnsavedState();
  }

  function resume() {
    if (!paused) return;
    paused = false;
    if (pending && !inFlight) armTimer();
  }

  function schedule(reason?: "keep"): boolean {
    if (!canScheduleQuiescenceMutation()) return false;
    draftGeneration++;
    if (!pending || reservation)
      reservation = reason === "keep" ? 0 : draftGeneration;
    confirmed = undefined;
    clearTimer();
    pending = true;
    // 実行中なら drain が pending を観測して直列 rerun する。別 timer を
    // 作らないため saveFn は決して並行しない。
    if (!inFlight && !paused) armTimer();
    notifyAutoSaveUnsavedState();
    return true;
  }

  function setDelay(nextDelayMs: number) {
    delayMs = normalizeDelay(nextDelayMs);
    // 設定変更時点から新しい delay で再武装する。実行中の rerun request は
    // 現在の drain が直列に処理するため timer は不要。
    if (timerArmed && pending && !inFlight) armTimer();
  }

  /** 実行中の flush の数。drain の合間に書き直すことがあるので、待つ側が数える。 */
  let flushing = 0;
  async function flush(options?: AutoSaveFlushOptions) {
    flushing++;
    const singlePass = options?.editorStaysOpen === true;
    if (options?.preexistingDraft === true) {
      // A provider flush may arrive after a background drain has started. Keep
      // the permit on the coalesced drain so any draft that was already queued
      // before the lease remains admitted through its final save attempt.
      preexistingDraftPermit = true;
    }
    try {
      clearTimer();
      for (;;) {
        const running = inFlight;
        if (running) {
          // background drain の失敗もここで reject し、quiesce callerへ伝える。
          try {
            await running;
          } catch (error) {
            // A permitted flush may have arrived after this drain selected the
            // ordinary save callback. Treat that first failure like the normal
            // explicit-flush retry path so the next drain receives the permit.
            // A non-permitted flush still propagates the in-flight failure.
            if (options?.preexistingDraft !== true || !lastFailed) {
              throw error;
            }
          }
          clearTimer();
          continue;
        }
        if (quarantineError !== null && (pending || lastFailed)) {
          // Do not hammer a fence that cannot clear; surface the original
          // quarantine error so quiesce callers keep failing closed.
          throw quarantineError;
        }
        if (paused && (pending || lastFailed)) {
          throw new AlreadyNotifiedSaveError(
            "AutoSave is paused by an unresolved external edit conflict",
          );
        }
        if (!pending && !lastFailed) return;
        // 直前の background save が失敗して未保存のままなら、明示 flush で
        // 1 回再試行する。再失敗は runSave からそのまま伝播する。
        if (!pending && lastFailed) pending = true;
        clearTimer();
        await startDrain("flush", singlePass, options?.canSaveBeforeInlineAi);
        // editor を閉じない flush は、今の snapshot を保存したらそこで返す。窓内の入力
        // （pending）は startDrain の finally が通常の debounce の timer に載せている。
        // ここで loop に戻ると先頭の clearTimer が timer を消し、即時に反復してしまう。
        // 保留（衝突・quarantine）が立った場合だけ loop に戻り、従来どおり失敗を伝える。
        if (singlePass && !paused && quarantineError === null) return;
      }
    } finally {
      // Do not let a lifecycle-only permit authorize a later ordinary save.
      if (!inFlight) preexistingDraftPermit = false;
      flushing--;
      notifyAutoSaveUnsavedState();
    }
  }

  function status(): AutoSaveStatus {
    if (inFlight) return "saving";
    return pending || lastFailed ? "unsaved" : "clean";
  }

  function captureReservation() {
    const issued = pending && reservation;
    return (check: () => boolean) => {
      if (issued && reservation === issued && pending) confirmed = check;
    };
  }

  // flush と違い、失敗を再試行せず、合流後の新しい予約も取りに行かない。
  const prepare: AutoSave["prepare"] = (dirty, canSave, reportPersisted) => {
    const epoch = cancelEpoch;
    const issued = reservation;
    const sameDraft = () => epoch === cancelEpoch && issued === reservation;
    const current = () =>
      sameDraft() &&
      activeAutoSaves.has(instance) &&
      !retiringAutoSaves.has(instance) &&
      !paused &&
      canScheduleQuiescenceMutation() &&
      canSave();
    if (lastFailed || quarantineError !== null) return "failed";
    if (!current()) return "deferred";
    if (!inFlight && pending) {
      if (!reservation || silentStreak || flushing || !timerArmed)
        return "deferred";
      if (dirty()) {
        clearTimer();
        startDrain(
          "save",
          false,
          () => dirty() && current(),
          () => sameDraft() && dirty(),
          reportPersisted,
        );
      } else {
        if (!confirmed?.()) return "deferred";
        clearTimer();
        pending = false;
        confirmed = undefined;
        notifyAutoSaveUnsavedState();
      }
    }
    const result = () =>
      current() && status() === "clean" && !dirty() ? "done" : "deferred";
    return inFlight ? inFlight.then(result, () => "failed" as const) : result();
  };

  const instance = {
    schedule,
    captureReservation,
    prepare,
    cancel,
    pause,
    resume,
    flush,
    setDelay,
    status,
  };
  autoSavePendingWorkChecks.set(
    instance,
    (proposal) =>
      lastFailed ||
      inFlight !== null ||
      ((pending || timerArmed) &&
        !(proposal && !silentStreak && confirmed?.())),
  );
  autoSaveWriteChecks.set(
    instance,
    () => flushing > 0 || inFlight !== null || (pending && timerArmed),
  );
  return instance;
}

export function useAutoSave(
  saveFn: (options?: AutoSaveSaveOptions) => Promise<void>,
  delayMs = 2000,
  lifecycle?: AutoSaveLifecycle,
): AutoSave {
  const latestSaveFnRef = useRef(saveFn);
  const lifecycleRef = useRef(lifecycle);
  latestSaveFnRef.current = saveFn;
  lifecycleRef.current = lifecycle;

  // 予約の捕捉も前倒しも登録した同じ instance に閉じる。保存先だけは毎回最新を読む。
  const [instance] = useState(() =>
    createAutoSave((options) => latestSaveFnRef.current(options), delayMs),
  );
  autoSaveDocumentKeyProviders.set(
    instance,
    () => lifecycleRef.current?.documentKey?.() ?? null,
  );
  autoSaveDetachedOwners.set(
    instance,
    () => lifecycleRef.current?.detachedOwner?.() ?? null,
  );

  useEffect(() => {
    instance.setDelay(delayMs);
  }, [delayMs, instance]);

  useEffect(() => {
    lifecycleRef.current?.onActivate?.();
    const unregister = registerAutoSaveForQuiesce(instance);
    return () => {
      // A retiring document save session must freeze its freshness boundary
      // before flush() can invoke the detached editor closure.
      lifecycleRef.current?.onRetire?.();
      // unmount cleanup は background lifecycle。失敗通知は runSave の toast
      // 契約に任せ、reject は終端して未処理 Promise にしない。flush が完了
      // するまでは registry に残し、直後の workspace 切替がこの書き込みを
      // 待てるようにする。
      const existingUnregisters = retiringAutoSaves.get(instance);
      const unregisters = existingUnregisters ?? new Set();
      const previousSize = unregisters.size;
      unregisters.add(unregister);
      retiringAutoSaves.set(instance, unregisters);
      if (!existingUnregisters || unregisters.size !== previousSize) {
        markAutoSaveRegistryChanged();
      }
      void instance
        .flush()
        .then(() => finalizeRetiringAutoSave(instance))
        .catch(() => {
          // Keep the detached instance registered after a failed flush. It
          // retains the editor snapshot and `lastFailed`, so a later workspace
          // quiesce can retry instead of losing an edit whose component has
          // already unmounted.
        });
    };
  }, [instance]);

  return { ...instance };
}
