import type { WindowCloseRequestedEvent } from "@/lib/windowControls";
import type { CloseControl } from "@/types/grimodex-bridge.d.ts";
import { prepareDiscard } from "@/lib/closePreparation";
import { captureChatSwitchGuard } from "@/lib/activeTurnStopRegistry";
import {
  isAuthorityBlockingLifecycleIdle,
  waitForAuthorityBlockingLifecycleIdle,
  type QuiescenceLease,
} from "./quiescenceLease";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import { getTimelapseGenesisDegradation } from "@/features/timelapse/genesisBarrier";
import {
  clearQuiescenceDiagnostics,
  publishCloseQuiescenceDiagnostics,
  type ClosePhase,
} from "./quiescenceDiagnostics";
import {
  confirmStopActiveTurn,
  useChatStopConfirmStore,
} from "./chatStopConfirm";
import {
  StrictQuiescenceError,
  type QuiescenceFailure,
} from "./quiescenceCoordinator";

export interface CloseQuiescenceController {
  handleCloseRequest: (event: WindowCloseRequestedEvent) => void;
  retry: () => void;
  cancel: () => void;
  discardAndClose: () => void;
  isDiscarding: () => boolean;
  allowDiscardUnload: (canUnload?: boolean) => boolean;
  commitDiscardOnPageHide: () => void;
}

interface CloseQuiescenceOptions {
  hasImmediateVeto: () => boolean;
  flush: (
    dependencies: undefined,
    options: { signal: AbortSignal },
  ) => Promise<void>;
  close: (control?: CloseControl) => Promise<void>;
  discard?: () => void;
  capture?: (discard: boolean) => () => boolean;
  onSelectionEnd?: () => void;
  onFailure: (error: unknown, closePhase: ClosePhase) => void;
  confirmClose?: () => true | Promise<boolean>;
}

export function createCloseQuiescenceController(
  options: CloseQuiescenceOptions,
): CloseQuiescenceController {
  let lease: QuiescenceLease | null = null;
  let generation = 0;
  let waiting: AbortController | undefined;
  let confirming = false;
  let failed = false;
  let lastId = 0;
  let ticket:
    | {
        requestId: number;
        phase: "request" | "saving" | "final" | "answered";
        discard?: boolean;
        check?: () => boolean;
      }
    | undefined;

  // 番号のない従来のシェルだけが再 close と pagehide を使う。
  let approved = false;
  let discardPhase: "requested" | "allowed" | "unloading" | "vetoed" | null =
    null;
  let nativeCloseRequested = false;
  let nativeVetoPassed = false;

  function releaseLease(
    disposition: "resume" | "renderer-teardown" = "resume",
  ) {
    lease?.release({ disposition });
    lease = null;
  }

  function reset() {
    const electron = !!ticket;
    ticket = undefined;
    generation++;
    waiting?.abort();
    waiting = undefined;
    if (electron && confirming) {
      const question = useChatStopConfirmStore.getState().request;
      if (question?.kind === "close") question.answer(false);
    }
    confirming = failed = false;
    releaseLease(approved && !discardPhase ? "renderer-teardown" : "resume");
    approved = nativeCloseRequested = false;
    discardPhase = null;
    if (electron) options.onSelectionEnd?.();
  }

  function cancel() {
    if (ticket?.phase === "answered") return;
    const requestId = ticket?.requestId;
    reset();
    if (requestId)
      void options.close({ requestId, phase: "cancel" }).catch(() => {});
  }

  function notifyFailure(error: unknown, phase: ClosePhase) {
    // Diagnostics are best-effort: a rejected IPC/Proxy value can throw even
    // on instanceof or property reads. Preserve the original dialog error.
    let failures: readonly QuiescenceFailure[] | undefined;
    try {
      if (error instanceof StrictQuiescenceError) failures = error.failures;
    } catch {
      /* diagnostics only */
    }
    try {
      publishCloseQuiescenceDiagnostics(phase, error, failures, generation);
    } catch {
      /* diagnostics only */
    }
    options.onFailure(error, phase);
  }

  function start(discard = false) {
    if (waiting || approved) return;
    if (options.hasImmediateVeto()) {
      if (ticket) cancel();
      return;
    }
    clearQuiescenceDiagnostics();
    const attempt = ++generation;
    const abort = new AbortController();
    waiting = abort;
    if (ticket) ticket.discard = discard;
    failed = false;
    let phase: ClosePhase = "genesis-prelude";
    async function run() {
      const selected = ticket && discard ? options.capture?.(true) : undefined;
      if (!lease) {
        const acquired = await acquireQuiescenceLeaseAfterTimelapseGenesis(
          "window-close",
          { signal: abort.signal, allowDegraded: true },
        );
        if (attempt !== generation) return acquired.release();
        lease = acquired;
      }
      const degradation = getTimelapseGenesisDegradation();
      if (degradation)
        publishCloseQuiescenceDiagnostics(phase, degradation, [], attempt);
      phase = discard ? "authority-quiescence" : "strict-quiescence";
      // A retry may need reads that the previous attempt sealed.
      lease.openTargetReadPhase();
      while (attempt === generation && !isAuthorityBlockingLifecycleIdle()) {
        await waitForAuthorityBlockingLifecycleIdle(abort.signal);
      }
      if (attempt !== generation) return;
      if (!discard) await options.flush(undefined, { signal: abort.signal });
      if (attempt !== generation) return;
      const prepared =
        ticket && discard ? await prepareDiscard(abort.signal) : undefined;
      // No await between observing idle and sealing the read barrier.
      while (attempt === generation && !isAuthorityBlockingLifecycleIdle()) {
        await waitForAuthorityBlockingLifecycleIdle(abort.signal);
      }
      if (attempt !== generation) return;
      lease.sealReadsForAuthorityCommit();
      phase = "native-close";
      if (ticket) {
        const sameDrafts = selected ?? options.capture?.(false);
        ticket.check = () =>
          !!lease &&
          isAuthorityBlockingLifecycleIdle() &&
          !options.hasImmediateVeto() &&
          !!sameDrafts?.() &&
          (!prepared || prepared());
        ticket.phase = "final";
        await options.close({
          requestId: ticket.requestId,
          phase: "continue",
          discard,
        });
        // The invoke receipt is not a close receipt. Keep admission sealed.
        return;
      }
      if (discard) discardPhase = nativeVetoPassed ? "allowed" : "requested";
      approved = true;
      await options.close();
      if (!discard && attempt === generation) releaseLease("renderer-teardown");
    }
    void run()
      .catch((error: unknown) => {
        if (attempt !== generation) return;
        if (
          ticket &&
          (discard || ticket.phase === "final" || ticket.phase === "answered")
        )
          return cancel();
        approved = nativeCloseRequested = false;
        discardPhase = null;
        // Release single-flight before showing the retry dialog; keep the lease.
        waiting = undefined;
        failed = true;
        notifyFailure(error, phase);
      })
      .finally(() => {
        if (!ticket && waiting === abort) waiting = undefined;
      });
  }

  function confirm() {
    const canClose = captureChatSwitchGuard();
    const decision = (
      options.confirmClose ??
      (() => confirmStopActiveTurn("close", "window_close"))
    )();
    if (decision === true) return start();
    confirming = true;
    const asked = generation;
    void decision
      .catch(() => false)
      .then((ok) => {
        if (asked !== generation) return;
        confirming = false;
        if (ok && canClose() && !options.hasImmediateVeto()) start();
        else if (ticket) cancel();
      });
  }

  return {
    handleCloseRequest(event) {
      const message = event.request;
      if (message) {
        const { requestId, phase } = message;
        if (phase === "cancel") {
          lastId = Math.max(lastId, requestId);
          if (ticket?.requestId === requestId) reset();
          return;
        }
        if (phase === "request" && requestId > lastId) {
          lastId = requestId;
          if (ticket) reset();
          if (options.hasImmediateVeto()) return event.preventDefault();
          ticket = { requestId, phase };
          return;
        }
        if (requestId !== ticket?.requestId) return event.preventDefault();
        if (
          phase === "continue" &&
          ticket.phase === "request" &&
          !options.hasImmediateVeto()
        ) {
          ticket.phase = "saving";
          return confirm();
        }
        if (
          message.phase === "final" &&
          ticket.phase === "final" &&
          ticket.discard === message.discard
        ) {
          const owner = ticket;
          if (ticket.check?.() && owner === ticket) {
            ticket.phase = "answered";
            options.onSelectionEnd?.();
            return;
          }
        }
        return event.preventDefault();
      }
      if (approved) {
        nativeCloseRequested = true;
        if (discardPhase === "requested") discardPhase = "allowed";
        return;
      }
      event.preventDefault();
      if (!lastId && !waiting && !confirming && !options.hasImmediateVeto())
        confirm();
    },
    retry() {
      if (lastId && !failed) return;
      if (discardPhase) cancel();
      start();
    },
    cancel,
    discardAndClose() {
      if (lastId && !failed) return;
      if (discardPhase) {
        approved = nativeCloseRequested = false;
        discardPhase = null;
      }
      start(true);
    },
    isDiscarding: () => ticket?.discard === true,
    allowDiscardUnload(canUnload = true) {
      if (lastId) return false;
      if (nativeCloseRequested) nativeVetoPassed = true;
      nativeCloseRequested = false;
      if (
        discardPhase === "unloading" ||
        (discardPhase === "allowed" && !canUnload)
      )
        discardPhase = "vetoed";
      if (discardPhase !== "allowed") return false;
      discardPhase = "unloading";
      return true;
    },
    commitDiscardOnPageHide() {
      if (lastId || discardPhase !== "unloading") return;
      discardPhase = null;
      try {
        options.discard?.();
      } finally {
        releaseLease("renderer-teardown");
      }
    },
  };
}
