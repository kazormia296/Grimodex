import {
  createTurnCoordinator,
  type ResolvedChatTurnRoute,
} from "@/features/chat/turn/resolveTurnRoute";
import type {
  TurnControl,
  TurnCoordinator,
} from "@/features/chat/turn/turnCoordinator";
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

interface StreamFinalizers {
  streamCleanup: (() => void) | null;
  flushPendingDelta: (() => void) | null;
  finalizeStoppedStream: (() => void) | null;
}

export interface ChatTurnRuntime {
  coordinator: TurnCoordinator;
  stopSessionTurn?: (
    sessionId: string | null,
    cause?: TurnControl["stopCause"],
  ) => void;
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
  claimSendPreflight: (
    scopeKey: string,
    sessionId: string | null,
  ) => string | null;
  releaseSendPreflight: (claimId: string) => void;
  isSendPreflightCurrent: (claimId: string) => boolean;
  clearSendPreflight: (sessionId: string | null) => void;
  setActiveRoute: (
    route: ResolvedChatTurnRoute | null,
    control: TurnControl,
  ) => void;
  activeRoute: (control: TurnControl) => ResolvedChatTurnRoute | null;
  clearActiveRouteIf: (
    route: ResolvedChatTurnRoute | null,
    control: TurnControl,
  ) => void;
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
  claimMastraTurn: (turnId: string, sessionId: string) => boolean;
  hasActiveMastraTurn: (sessionId: string | null) => boolean;
  releaseMastraTurn: (turnId: string) => void;
  finalizersFor: (
    control: TurnControl,
  ) => Readonly<StreamFinalizers> | undefined;
  setStreamCleanup: (
    cleanup: (() => void) | null,
    control: TurnControl,
  ) => void;
  clearStreamCleanupIf: (cleanup: () => void, control: TurnControl) => void;
  runStreamCleanup: (control: TurnControl) => void;
  setPendingDeltaFlusher: (
    flush: (() => void) | null,
    control: TurnControl,
  ) => void;
  clearPendingDeltaFlusherIf: (flush: () => void, control: TurnControl) => void;
  flushPendingDelta: (control: TurnControl) => void;
  setStoppedStreamFinalizer: (
    finalize: (() => void) | null,
    control: TurnControl,
  ) => void;
  clearStoppedStreamFinalizerIf: (
    finalize: () => void,
    control: TurnControl,
  ) => void;
  finalizeStoppedStream: (control: TurnControl) => void;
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
  const preflights = new Map<string | null, { id: string; scopeKey: string }>();
  const routes = new WeakMap<TurnControl, ResolvedChatTurnRoute | null>();
  const sessionByMastraTurn = new Map<string, string>();
  const finalizers = new WeakMap<TurnControl, StreamFinalizers>();
  const finalizersFor = (control: TurnControl) => finalizers.get(control);

  function setFinalizer(
    key: keyof StreamFinalizers,
    value: (() => void) | null,
    control: TurnControl,
  ) {
    let entry = finalizersFor(control);
    if (!entry) {
      entry = {
        streamCleanup: null,
        flushPendingDelta: null,
        finalizeStoppedStream: null,
      };
      finalizers.set(control, entry);
    }
    entry[key] = value;
  }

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

    claimSendPreflight(scopeKey, sessionId) {
      const previous = preflights.get(sessionId);
      if (previous && (sessionId === null || previous.scopeKey === scopeKey))
        return null;
      const id = crypto.randomUUID();
      preflights.set(sessionId, { id, scopeKey });
      return id;
    },

    releaseSendPreflight(claimId) {
      for (const [sessionId, claim] of preflights) {
        if (claim.id === claimId) preflights.delete(sessionId);
      }
    },

    isSendPreflightCurrent(claimId) {
      for (const claim of preflights.values()) {
        if (claim.id === claimId) return true;
      }
      return false;
    },

    clearSendPreflight(sessionId) {
      preflights.delete(sessionId);
    },

    setActiveRoute(route, control) {
      routes.set(control, route);
    },

    activeRoute(control) {
      return routes.get(control) ?? null;
    },

    clearActiveRouteIf(route, control) {
      if (routes.get(control) === route) routes.delete(control);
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

    claimMastraTurn(turnId, sessionId) {
      if (
        sessionByMastraTurn.has(turnId) ||
        runtime.hasActiveMastraTurn(sessionId)
      )
        return false;
      sessionByMastraTurn.set(turnId, sessionId);
      return true;
    },

    hasActiveMastraTurn(sessionId) {
      for (const id of sessionByMastraTurn.values()) {
        if (id === sessionId) return true;
      }
      return false;
    },

    releaseMastraTurn(turnId) {
      sessionByMastraTurn.delete(turnId);
    },

    finalizersFor,

    setStreamCleanup(cleanup, control) {
      setFinalizer("streamCleanup", cleanup, control);
    },

    clearStreamCleanupIf(cleanup, control) {
      const entry = finalizersFor(control);
      if (entry?.streamCleanup === cleanup) entry.streamCleanup = null;
    },

    runStreamCleanup(control) {
      const entry = finalizersFor(control);
      if (!entry) return;
      const cleanup = entry.streamCleanup;
      entry.streamCleanup = null;
      cleanup?.();
    },

    setPendingDeltaFlusher(flush, control) {
      setFinalizer("flushPendingDelta", flush, control);
    },

    clearPendingDeltaFlusherIf(flush, control) {
      const entry = finalizersFor(control);
      if (entry?.flushPendingDelta === flush) entry.flushPendingDelta = null;
    },

    flushPendingDelta(control) {
      const entry = finalizersFor(control);
      if (!entry) return;
      const flush = entry.flushPendingDelta;
      entry.flushPendingDelta = null;
      flush?.();
    },

    setStoppedStreamFinalizer(finalize, control) {
      setFinalizer("finalizeStoppedStream", finalize, control);
    },

    clearStoppedStreamFinalizerIf(finalize, control) {
      const entry = finalizersFor(control);
      if (entry?.finalizeStoppedStream === finalize)
        entry.finalizeStoppedStream = null;
    },

    finalizeStoppedStream(control) {
      const entry = finalizersFor(control);
      if (!entry) return;
      const finalize = entry.finalizeStoppedStream;
      entry.finalizeStoppedStream = null;
      finalize?.();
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
        preflights.clear();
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
