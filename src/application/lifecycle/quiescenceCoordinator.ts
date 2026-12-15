import i18next from "@/lib/i18n";
import { IPC_TIMEOUT_MS } from "@/../electron/shared/ipcCallerTimeouts";
import {
  awaitPendingEditorWrites,
  hasUnresolvedEditorChanges,
} from "@/lib/editorQuiescence";
import { flushQuiescenceParticipants } from "./quiescenceParticipants";
import {
  flushQuiescenceProviderStage,
  QuiescenceProviderStageError,
  type QuiescenceProviderFailure,
  type QuiescenceProviderId,
} from "@/lib/quiescenceProviders";
import {
  activateLifecycleTransition,
  type LifecycleTransitionTrace,
} from "./lifecycleTrace";

export type QuiescenceStage =
  | "ai-executions"
  | "autosave"
  | "participants"
  | "external-write-back"
  | "editor-writes"
  | "scoped-mutations"
  | "scene-writes"
  | "unresolved-editor"
  | "timelapse"
  | "ipc-actual-tasks";

export interface QuiescenceFailure {
  stage: QuiescenceStage;
  error: unknown;
  /** Compatibility alias retained for recovery/export consumers. */
  originalError: unknown;
  providerId?: QuiescenceProviderId;
  providerStage?: import("@/lib/quiescenceProviders").QuiescenceProviderStage;
}

const GENERIC_QUIESCENCE_ERROR_MESSAGE =
  "Document lifecycle did not reach quiescence";

function hasErrorPrototype(value: unknown): value is Error {
  try {
    if (value instanceof Error) return true;
  } catch {
    // A revoked Proxy can throw while checking its prototype chain.
  }
  if (value === null || typeof value !== "object") return false;
  let current: object | null = value;
  for (let depth = 0; depth < 8 && current !== null; depth += 1) {
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      return false;
    }
    if (current === Error.prototype) return true;
  }
  return false;
}

function singleQuiescenceFailureMessage(
  failures: readonly QuiescenceFailure[],
): string | null {
  try {
    if (failures.length !== 1) return null;
    const originalError = failures[0]?.originalError;
    if (!hasErrorPrototype(originalError)) return null;
    const message = originalError.message;
    return typeof message === "string" && message.length > 0 ? message : null;
  } catch {
    // Error/prototype/message getters are untrusted at this boundary.
    return null;
  }
}

export class StrictQuiescenceError extends Error {
  readonly failures: readonly QuiescenceFailure[];
  readonly providerFailures: readonly QuiescenceProviderFailure[];

  constructor(failures: readonly QuiescenceFailure[]) {
    super(
      singleQuiescenceFailureMessage(failures) ??
        GENERIC_QUIESCENCE_ERROR_MESSAGE,
    );
    this.name = "StrictQuiescenceError";
    this.failures = failures;
    const providerFailures: QuiescenceProviderFailure[] = [];
    try {
      for (let index = 0; index < failures.length; index += 1) {
        const failure = failures[index];
        if (
          !failure ||
          failure.providerId === undefined ||
          failure.providerStage === undefined
        ) {
          continue;
        }
        providerFailures.push({
          stage: failure.providerStage,
          providerId: failure.providerId,
          originalError: failure.originalError,
        });
      }
    } catch {
      // A hostile failure record is not allowed to veto the lifecycle error.
    }
    this.providerFailures = providerFailures;
  }
}

export interface QuiescenceDependencies {
  awaitAiExecutions: () => Promise<void>;
  flushAutoSaves: () => Promise<void>;
  flushParticipants: () => Promise<void>;
  flushExternalWriteBacks: () => Promise<void>;
  awaitEditorWrites: () => Promise<void>;
  awaitScopedMutations: () => Promise<void>;
  awaitSceneWrites: () => Promise<void>;
  hasUnresolvedEditorChanges: () => boolean;
  flushTimelapse: () => Promise<void>;
  awaitIpcActualTasks: () => Promise<void>;
}

const defaultDependencies: QuiescenceDependencies = {
  awaitAiExecutions: () => flushQuiescenceProviderStage("ai-executions"),
  flushAutoSaves: () =>
    flushQuiescenceProviderStage("autosave", { preexistingDraft: true }),
  flushParticipants: flushQuiescenceParticipants,
  flushExternalWriteBacks: () =>
    flushQuiescenceProviderStage("external-write-back"),
  awaitEditorWrites: awaitPendingEditorWrites,
  awaitScopedMutations: () =>
    flushQuiescenceProviderStage("scoped-mutations", {
      preexistingDraft: true,
    }),
  awaitSceneWrites: () => flushQuiescenceProviderStage("scene-writes"),
  hasUnresolvedEditorChanges,
  flushTimelapse: () => flushQuiescenceProviderStage("timelapse"),
  awaitIpcActualTasks: () => flushQuiescenceProviderStage("ipc-actual-tasks"),
};

function markQuiescence(name: string): void {
  if (typeof performance === "undefined") return;
  performance.mark(`grimodex.quiescence.${name}`);
}

/**
 * Attempts every persistence surface even when an earlier one fails, then
 * rejects with stage-attributed failures. Destructive callers must not change
 * Project/Workspace/window authority unless this resolves.
 */
export async function flushStrictQuiescence(
  dependencies: QuiescenceDependencies = defaultDependencies,
  options?: {
    transition?: LifecycleTransitionTrace | null;
    signal?: AbortSignal;
  },
): Promise<void> {
  const signal = options?.signal;
  const transition = options?.transition ?? null;
  const deactivateTransition = transition
    ? activateLifecycleTransition(transition)
    : null;
  const failures: QuiescenceFailure[] = [];
  markQuiescence("start");
  transition?.advance("quiescence-started");
  const run = async (
    stage: QuiescenceStage,
    operation: () => Promise<void>,
  ): Promise<void> => {
    // 開始済みの段だけは決着を待つ。取消後に登録された欄は次段に渡さない。
    signal?.throwIfAborted();
    markQuiescence(`${stage}.start`);
    try {
      await operation();
      markQuiescence(`${stage}.complete`);
    } catch (error) {
      signal?.throwIfAborted();
      markQuiescence(`${stage}.failed`);
      let providerFailures: readonly QuiescenceProviderFailure[] | undefined;
      try {
        if (error instanceof QuiescenceProviderStageError) {
          providerFailures = error.providerFailures;
        }
      } catch {
        providerFailures = undefined;
      }
      if (providerFailures !== undefined) {
        try {
          failures.push(
            ...providerFailures.map((failure) => ({
              stage,
              error: failure.originalError,
              originalError: failure.originalError,
              providerId: failure.providerId,
              providerStage: failure.stage,
            })),
          );
        } catch {
          failures.push({ stage, error, originalError: error });
        }
      } else {
        failures.push({ stage, error, originalError: error });
      }
    }
  };

  try {
    // AI streams can keep recording observations after their UI cleanup has
    // returned. Drain their durable terminal before persistence producers so
    // any resulting editor/chat writes are included by the stages below.
    await run("ai-executions", dependencies.awaitAiExecutions);
    await run("autosave", dependencies.flushAutoSaves);
    await run("participants", dependencies.flushParticipants);
    await run("external-write-back", dependencies.flushExternalWriteBacks);
    await run("editor-writes", dependencies.awaitEditorWrites);
    await run("scoped-mutations", dependencies.awaitScopedMutations);
    await run("scene-writes", dependencies.awaitSceneWrites);
    signal?.throwIfAborted();
    if (dependencies.hasUnresolvedEditorChanges()) {
      markQuiescence("unresolved-editor.failed");
      const unresolvedEditorError = new Error(
        i18next.t("autoSave.unresolvedChanges"),
      );
      failures.push({
        stage: "unresolved-editor",
        error: unresolvedEditorError,
        originalError: unresolvedEditorError,
      });
    } else {
      markQuiescence("unresolved-editor.complete");
    }

    // Persistence producers may finish their native mutation while strict
    // quiescence is waiting. Their renderer-facing continuation can enqueue a
    // Timelapse event only after that mutation resolves, so drain actual IPC
    // work before flushing the recorder. The final IPC drain closes over the
    // recorder's own append command (and any other mutation it synchronously
    // produces), giving the destructive lifecycle a producer -> IPC ->
    // Timelapse -> IPC fixed point.
    await run("ipc-actual-tasks", dependencies.awaitIpcActualTasks);
    await run("timelapse", dependencies.flushTimelapse);
    await run("ipc-actual-tasks", dependencies.awaitIpcActualTasks);
    signal?.throwIfAborted();

    if (failures.length > 0) {
      markQuiescence("failed");
      throw new StrictQuiescenceError(failures);
    }
    markQuiescence("complete");
  } finally {
    deactivateTransition?.();
  }
}

/**
 * 閉じる前に流す scoped-mutations の口。打った内容や設定を書くものだけを挙げる。
 * 処理を取り消す口（索引・会話の準備）と、作品の読み込みの終わりを待ち得る走査
 * （本文の言及）は、ここでは呼ばない。
 */
const SCOPED_WRITERS_DRAINED_BEFORE_SEAL: ReadonlySet<string> = new Set([
  "project-metadata-writes",
  "map-project-db-writes",
  "inline-synopsis-saves",
  "settings",
  "global-history-replays",
  "trash-bin-pending-captures",
]);

const flushesBeforeReadSeal: readonly (() => Promise<void>)[] = [
  defaultDependencies.flushAutoSaves,
  defaultDependencies.flushParticipants,
  defaultDependencies.flushExternalWriteBacks,
  defaultDependencies.awaitEditorWrites,
  () =>
    flushQuiescenceProviderStage(
      "scoped-mutations",
      { preexistingDraft: true },
      SCOPED_WRITERS_DRAINED_BEFORE_SEAL,
    ),
];

/**
 * 作品のスナップショット復元の前の流し。切替と違い、後で判定する場所が無いので、
 * 1 つでも失敗したら投げる（ほかの口は流しきる）。待ちの上限は呼び出し側が持つ。
 */
export async function flushWritersBeforeRestore(
  shouldStop?: () => boolean,
): Promise<void> {
  const failures: unknown[] = [];
  for (const flush of flushesBeforeReadSeal) {
    if (shouldStop?.()) return;
    await flush().catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw failures[0];
}

let drainingBeforeReadSeal: Promise<void> | null = null;
let drainStoppers: Array<() => boolean> = [];

/** 切替を、枠を取らずに止める時の失敗。 */
export function switchRefusedError(
  stage: QuiescenceStage = "autosave",
  cause: unknown = new Error(i18next.t("autoSave.unresolvedChanges")),
): StrictQuiescenceError {
  return new StrictQuiescenceError([
    { stage, error: cause, originalError: cause },
  ]);
}

/**
 * 作品や作業場の切替は、IPC の読み取りを閉じてから残りの保存を確かめる。書く前に
 * 読む保存（断片・資料の本文、作品の設定など）は、そこでは拒まれる。そのため、
 * 閉じる前にここで流す。
 *
 * 予約も読み取りも開いたままなので、流している間の入力は通常どおり予約される。
 * 下書きが残る保存の失敗は、閉じた後の strict quiescence が判定する。1 回きりの
 * 書込みの失敗は後で判定できないので、ここで切替を止める。上限までに終わらない
 * 時も、枠を取らずに止める。
 */
export function drainWritersBeforeReadSeal(
  shouldStop: () => boolean,
  flushes: readonly (() => Promise<void>)[] = flushesBeforeReadSeal,
): Promise<void> {
  // 重なった要求は同じ流しを待ち、呼んだ順に先へ進む。途中でやめるのは、待っている
  // 全員がやめる時だけ（1 つの要求の都合で、ほかの要求の保存を残さない）。
  if (drainingBeforeReadSeal) {
    drainStoppers.push(shouldStop);
    return drainingBeforeReadSeal;
  }
  drainStoppers = [shouldStop];
  drainingBeforeReadSeal = drainWithin(
    () => drainStoppers.every((stop) => stop()),
    flushes,
  ).finally(() => {
    drainingBeforeReadSeal = null;
  });
  return drainingBeforeReadSeal;
}

async function drainWithin(
  shouldStop: () => boolean,
  flushes: readonly (() => Promise<void>)[],
): Promise<void> {
  let expired = false;
  let lostWrite: { error: unknown } | null = null;
  const drain = async (): Promise<void> => {
    let failed = false;
    // 2 巡目は、1 巡目の途中で打たれた分。失敗がある時は、同じ保存を繰り返さない。
    for (let round = 0; round < 2 && !failed; round += 1) {
      for (const flush of flushes) {
        if (expired || shouldStop()) return;
        await flush().catch((error: unknown) => {
          failed = true;
          if (flush === defaultDependencies.awaitEditorWrites) {
            lostWrite = { error };
          }
        });
      }
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, IPC_TIMEOUT_MS);
  });
  try {
    await Promise.race([drain(), timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (expired) throw switchRefusedError();
  const lost = lostWrite as { error: unknown } | null;
  if (lost) throw switchRefusedError("editor-writes", lost.error);
}
