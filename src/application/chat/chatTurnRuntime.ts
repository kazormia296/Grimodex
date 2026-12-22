import {
  createTurnCoordinator,
  type ResolvedChatTurnRoute,
} from "@/features/chat/turn/resolveTurnRoute";
import type { TurnCoordinator } from "@/features/chat/turn/turnCoordinator";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { debugLog, errorDetail } from "@/lib/debugLog";
import {
  createPendingCompletedTurnPersistenceRegistry,
  pendingCompletedTurnPersistence as productionPendingCompletedTurnPersistence,
  type CompletedTurnPersistenceInput,
  type PendingCompletedTurnPersistenceRegistry,
  type PendingCompletedTurnPersistenceTarget,
} from "./pendingCompletedTurnPersistence";
import { shouldAbortMastraTurn } from "./shouldAbortMastraTurn";
import { DEFAULT_MAX_USER_QUESTIONS } from "@/features/chat/agent/agentLoopDefaults";
export { shouldAbortMastraTurn } from "./shouldAbortMastraTurn";

export interface ChatTurnRuntime {
  coordinator: TurnCoordinator;
  trackTurn: <T>(turn: Promise<T>) => Promise<T>;
  persistCompletedTurn: (input: CompletedTurnPersistenceInput) => Promise<void>;
  hasPendingCompletedTurnPersistence: (
    target?: PendingCompletedTurnPersistenceTarget,
  ) => boolean;
  retryPendingCompletedTurns: (
    target?: PendingCompletedTurnPersistenceTarget,
  ) => Promise<void>;
  discardPendingCompletedTurns: (
    target?: PendingCompletedTurnPersistenceTarget,
  ) => number;
  hasPendingTurns: () => boolean;
  awaitPendingTurns: () => Promise<void>;
  scheduleInputPinnedRefresh: (refresh: () => void) => void;
  claimSendPreflight: (scopeKey: string) => string | null;
  releaseSendPreflight: (claimId: string) => void;
  isSendPreflightCurrent: (claimId: string) => boolean;
  clearSendPreflight: () => void;
  setActiveRoute: (route: ResolvedChatTurnRoute | null) => void;
  activeRoute: () => ResolvedChatTurnRoute | null;
  clearActiveRouteIf: (route: ResolvedChatTurnRoute | null) => void;
  shouldAbortMastraTurn: (input: {
    explicitlyAborted: boolean;
    isCurrentTurn: boolean;
    workspaceIsCurrent: boolean;
    projectIsCurrent: boolean;
    chatPolicyAllows: boolean;
    licenseAllows: boolean;
    quiescenceAllowsMutation: boolean;
  }) => boolean;
  tryMastraTurn: (
    input: import("./chatTurnMastraEngine").MastraTurnAdmissionInput,
  ) => Promise<import("./chatTurnMastraEngine").MastraTurnAttempt | null>;
  claimMastraTurn: (turnId: string) => boolean;
  hasActiveMastraTurn: () => boolean;
  releaseMastraTurn: (turnId: string) => void;
  setStreamCleanup: (cleanup: (() => void) | null) => void;
  clearStreamCleanupIf: (cleanup: () => void) => void;
  runStreamCleanup: () => void;
  setPendingDeltaFlusher: (flush: (() => void) | null) => void;
  clearPendingDeltaFlusherIf: (flush: () => void) => void;
  flushPendingDelta: () => void;
  setStoppedStreamFinalizer: (finalize: (() => void) | null) => void;
  clearStoppedStreamFinalizerIf: (finalize: () => void) => void;
  finalizeStoppedStream: () => void;
}

export function createChatTurnRuntime(options?: {
  registerQuiescence?: boolean;
  pendingCompletedTurnPersistence?: PendingCompletedTurnPersistenceRegistry;
}): ChatTurnRuntime {
  const pendingTurns = new Set<Promise<unknown>>();
  const settledTurnFailures: unknown[] = [];
  const pendingCompletedTurnPersistence =
    options?.pendingCompletedTurnPersistence ??
    (options?.registerQuiescence
      ? productionPendingCompletedTurnPersistence
      : createPendingCompletedTurnPersistenceRegistry());
  let inputPinnedRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let sendPreflightClaimId: string | null = null;
  let sendPreflightClaimScopeKey: string | null = null;
  let activeTurnRoute: ResolvedChatTurnRoute | null = null;
  let activeMastraTurnId: string | null = null;
  let streamCleanup: (() => void) | null = null;
  let flushPendingDelta: (() => void) | null = null;
  let finalizeStoppedStream: (() => void) | null = null;

  const runtime: ChatTurnRuntime = {
    coordinator: createTurnCoordinator(),

    trackTurn(turn) {
      pendingTurns.add(turn);
      void turn.then(
        () => pendingTurns.delete(turn),
        (error) => {
          pendingTurns.delete(turn);
          // A lifecycle-bound persistence failure can settle after the lease
          // closes admission but before the provider stage starts. Latch it
          // until strict quiescence consumes and reports it.
          settledTurnFailures.push(error);
        },
      );
      return turn;
    },

    persistCompletedTurn(input) {
      return pendingCompletedTurnPersistence.persist(input);
    },

    hasPendingCompletedTurnPersistence(target) {
      return pendingCompletedTurnPersistence.has(target);
    },

    retryPendingCompletedTurns(target) {
      return pendingCompletedTurnPersistence.retry(target);
    },

    discardPendingCompletedTurns(target) {
      const discarded = pendingCompletedTurnPersistence.discard(target);
      if (target === undefined || target.kind === "all") {
        settledTurnFailures.length = 0;
      }
      return discarded;
    },

    hasPendingTurns() {
      return (
        pendingTurns.size > 0 ||
        settledTurnFailures.length > 0 ||
        pendingCompletedTurnPersistence.has()
      );
    },

    async awaitPendingTurns() {
      const failures: unknown[] = settledTurnFailures.splice(
        0,
        settledTurnFailures.length,
      );
      while (pendingTurns.size > 0) {
        const snapshot = [...pendingTurns];
        await Promise.allSettled(snapshot);
        failures.push(
          ...settledTurnFailures.splice(0, settledTurnFailures.length),
        );
      }
      failures.push(
        ...settledTurnFailures.splice(0, settledTurnFailures.length),
      );
      // A rejection observed from the tracked send is reported first without
      // immediately repeating the same failed write in the same lifecycle.
      // Later lifecycle attempts retry every unresolved completed turn.
      if (failures.length === 0 && pendingCompletedTurnPersistence.has()) {
        try {
          await pendingCompletedTurnPersistence.retry();
        } catch (error) {
          failures.push(error);
        }
      }
      // Retry finalization can register a title write on this runtime.
      while (pendingTurns.size > 0) {
        await Promise.allSettled([...pendingTurns]);
      }
      failures.push(
        ...settledTurnFailures.splice(0, settledTurnFailures.length),
      );
      if (failures.length > 0) {
        const message =
          failures.length === 1 && failures[0] instanceof Error
            ? failures[0].message
            : "One or more chat turns failed while reaching quiescence";
        throw new AggregateError(failures, message);
      }
    },

    scheduleInputPinnedRefresh(refresh) {
      if (inputPinnedRefreshTimer !== null) {
        clearTimeout(inputPinnedRefreshTimer);
      }
      inputPinnedRefreshTimer = setTimeout(() => {
        inputPinnedRefreshTimer = null;
        refresh();
      }, 500);
    },

    claimSendPreflight(scopeKey) {
      if (
        sendPreflightClaimId !== null &&
        sendPreflightClaimScopeKey === scopeKey
      ) {
        return null;
      }
      const claimId = crypto.randomUUID();
      sendPreflightClaimId = claimId;
      sendPreflightClaimScopeKey = scopeKey;
      return claimId;
    },

    releaseSendPreflight(claimId) {
      if (sendPreflightClaimId === claimId) {
        sendPreflightClaimId = null;
        sendPreflightClaimScopeKey = null;
      }
    },

    isSendPreflightCurrent(claimId) {
      return sendPreflightClaimId === claimId;
    },

    clearSendPreflight() {
      sendPreflightClaimId = null;
      sendPreflightClaimScopeKey = null;
    },

    setActiveRoute(route) {
      activeTurnRoute = route;
    },

    activeRoute() {
      return activeTurnRoute;
    },

    clearActiveRouteIf(route) {
      if (activeTurnRoute === route) activeTurnRoute = null;
    },

    shouldAbortMastraTurn(input) {
      return shouldAbortMastraTurn(input);
    },

    async tryMastraTurn(input) {
      try {
        const { createMastraTurnAttempt, loadMastraTurnEngineDependencies } =
          await import("./chatTurnMastraEngine");
        const dependencies = await loadMastraTurnEngineDependencies();
        return createMastraTurnAttempt(input, runtime, dependencies, {
          debugLog,
          errorDetail,
          defaultMaxUserQuestions: DEFAULT_MAX_USER_QUESTIONS,
        });
      } catch (error) {
        debugLog.warn(
          "ChatStore",
          "Mastra turn setup failed",
          errorDetail(error),
        );
        return null;
      }
    },

    claimMastraTurn(turnId) {
      if (activeMastraTurnId !== null) return false;
      activeMastraTurnId = turnId;
      return true;
    },

    hasActiveMastraTurn() {
      return activeMastraTurnId !== null;
    },

    releaseMastraTurn(turnId) {
      if (activeMastraTurnId === turnId) activeMastraTurnId = null;
    },

    setStreamCleanup(cleanup) {
      streamCleanup = cleanup;
    },

    clearStreamCleanupIf(cleanup) {
      if (streamCleanup === cleanup) streamCleanup = null;
    },

    runStreamCleanup() {
      streamCleanup?.();
      streamCleanup = null;
    },

    setPendingDeltaFlusher(flush) {
      flushPendingDelta = flush;
    },

    clearPendingDeltaFlusherIf(flush) {
      if (flushPendingDelta === flush) flushPendingDelta = null;
    },

    flushPendingDelta() {
      flushPendingDelta?.();
      flushPendingDelta = null;
    },

    setStoppedStreamFinalizer(finalize) {
      finalizeStoppedStream = finalize;
    },

    clearStoppedStreamFinalizerIf(finalize) {
      if (finalizeStoppedStream === finalize) finalizeStoppedStream = null;
    },

    finalizeStoppedStream() {
      finalizeStoppedStream?.();
    },
  };
  if (options?.registerQuiescence) {
    registerQuiescenceProvider({
      id: createQuiescenceProviderId("chat-turn-runtime"),
      stage: "scoped-mutations",
      flush: async () => {
        if (!runtime.hasPendingTurns()) return;
        // Invalidate only an asynchronous preflight. An active stream drains
        // naturally, including callback finalization and old-scope persistence.
        runtime.clearSendPreflight();
        await runtime.awaitPendingTurns();
      },
      discard: () => {
        runtime.discardPendingCompletedTurns();
      },
      generation: pendingCompletedTurnPersistence.generation,
      recovery: () => pendingCompletedTurnPersistence.recovery(),
    });
  }
  return runtime;
}
