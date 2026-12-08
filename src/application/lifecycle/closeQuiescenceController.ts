import type { WindowCloseRequestedEvent } from "@/lib/windowControls";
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
import { confirmStopActiveTurn } from "./chatStopConfirm";
import {
  StrictQuiescenceError,
  type QuiescenceFailure,
} from "./quiescenceCoordinator";

export interface CloseQuiescenceController {
  handleCloseRequest: (event: WindowCloseRequestedEvent) => void;
  retry: () => void;
  cancel: () => void;
  discardAndClose: () => void;
  allowDiscardUnload: (canUnload?: boolean) => boolean;
  commitDiscardOnPageHide: () => void;
}

interface CloseQuiescenceOptions {
  hasImmediateVeto: () => boolean;
  flush: () => Promise<void>;
  close: () => Promise<void>;
  discard?: () => void;
  onFailure: (error: unknown, closePhase: ClosePhase) => void;
  /**
   * 静止の lease を取る前の確認。true なら続け、false ならこの終了の要求を取りやめる。
   * 省略時は生成中の応答の中断の確認（confirmStopActiveTurn）。
   */
  confirmClose?: () => true | Promise<boolean>;
}

export function createCloseQuiescenceController(
  options: CloseQuiescenceOptions,
): CloseQuiescenceController {
  let approved = false;
  let inFlight: Promise<void> | null = null;
  let lease: QuiescenceLease | null = null;
  let generation = 0;
  let waitAbortController: AbortController | null = null;
  let closePhase: ClosePhase = "genesis-prelude";
  let confirming = false;
  let discardPhase: "requested" | "allowed" | "unloading" | "vetoed" | null =
    null;
  let nativeCloseRequested = false;
  let nativeVetoPassed = false;

  const ensureLease = async (
    signal?: AbortSignal,
  ): Promise<QuiescenceLease> => {
    if (lease) return lease;
    const acquired = await acquireQuiescenceLeaseAfterTimelapseGenesis(
      "window-close",
      { signal, allowDegraded: true },
    );
    if (lease) {
      acquired.release();
      return lease;
    }
    lease = acquired;
    return acquired;
  };

  const releaseLease = (
    disposition: "resume" | "renderer-teardown" = "resume",
  ): void => {
    lease?.release({ disposition });
    lease = null;
  };

  const notifyFailure = (error: unknown, phase: ClosePhase): void => {
    // Diagnostics are strictly best-effort. In particular, `instanceof` and
    // property reads can cross a rejected IPC/Proxy boundary and must never
    // prevent the existing failure dialog from opening with the original
    // error object.
    let failures: readonly QuiescenceFailure[] | undefined;
    try {
      let isStrictFailure = false;
      try {
        isStrictFailure = error instanceof StrictQuiescenceError;
      } catch {
        isStrictFailure = false;
      }
      if (isStrictFailure) {
        try {
          failures = (error as StrictQuiescenceError).failures;
        } catch {
          failures = undefined;
        }
      }
    } catch {
      failures = undefined;
    }
    try {
      publishCloseQuiescenceDiagnostics(phase, error, failures, generation);
    } catch {
      // A diagnostics failure must not change retry/cancel/discard behavior.
    }
    options.onFailure(error, phase);
  };

  const runClose = async (attempt: number, discard = false): Promise<void> => {
    if (attempt !== generation) return;
    if (discard) discardPhase = nativeVetoPassed ? "allowed" : "requested";
    approved = true;
    await options.close();
    if (!discard && attempt === generation) releaseLease("renderer-teardown");
  };

  const reportDegradedClose = (attempt: number): void => {
    const error = getTimelapseGenesisDegradation();
    if (error)
      publishCloseQuiescenceDiagnostics("genesis-prelude", error, [], attempt);
  };

  const start = (): void => {
    if (approved || inFlight || options.hasImmediateVeto()) return;
    clearQuiescenceDiagnostics();
    const attempt = ++generation;
    const abortController = new AbortController();
    const leaseReady = ensureLease(abortController.signal);
    waitAbortController = abortController;
    const runAttempt = async (): Promise<void> => {
      closePhase = "genesis-prelude";
      const activeLease = await leaseReady;
      if (attempt !== generation) {
        if (lease === activeLease) releaseLease();
        else activeLease.release();
        return;
      }
      reportDegradedClose(attempt);
      closePhase = "strict-quiescence";
      // A failed close leaves its authority barrier sealed. Re-open the
      // controlled read phase so retry can run persistence and so an existing
      // Project/Workspace lifecycle or destructive data operation can finish.
      activeLease.openTargetReadPhase();
      // Re-check synchronously after each wake-up and invoke flush in the same
      // microtask that observes idle. A lifecycle scheduled after the close
      // request but before this attempt runs is therefore included as well.
      while (attempt === generation && !isAuthorityBlockingLifecycleIdle()) {
        await waitForAuthorityBlockingLifecycleIdle(abortController.signal);
      }
      if (attempt !== generation) return;
      await options.flush();
      if (attempt !== generation) return;

      // An authority-blocking lifecycle can be scheduled while the async
      // flush is draining. Wait once more before closing so its native work
      // cannot be cut off by renderer teardown.
      while (attempt === generation && !isAuthorityBlockingLifecycleIdle()) {
        await waitForAuthorityBlockingLifecycleIdle(abortController.signal);
      }
      if (attempt !== generation) return;
      // No await may occur between the final idle observation and sealing:
      // this is the authority-commit point that prevents an old-scope read
      // from entering while the renderer is being torn down.
      lease?.sealReadsForAuthorityCommit();
      closePhase = "native-close";
      await runClose(attempt);
    };
    const run = Promise.resolve()
      .then(runAttempt)
      .catch((error: unknown) => {
        if (attempt !== generation) return;
        approved = false;
        nativeCloseRequested = false;
        // Failure UI may offer an immediate retry. Release the single-flight
        // promise before notifying React so that action cannot be ignored. The
        // shared lifecycle lease itself remains held until retry, cancel, or a
        // successful close.
        if (inFlight === run) inFlight = null;
        notifyFailure(error, closePhase);
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
        if (waitAbortController === abortController) {
          waitAbortController = null;
        }
      });
    inFlight = run;
  };

  const controller: CloseQuiescenceController = {
    handleCloseRequest(event) {
      if (approved) {
        nativeCloseRequested = true;
        if (discardPhase === "requested") discardPhase = "allowed";
        return;
      }
      // Reply to Electron/Tauri synchronously. This cancels Electron's 1.5s
      // fallback timer; persistence may then take as long as required.
      event.preventDefault();
      if (inFlight || confirming || options.hasImmediateVeto()) return;
      const decision = (
        options.confirmClose ??
        (() => confirmStopActiveTurn("close", "window_close"))
      )();
      if (decision === true) {
        start();
        return;
      }
      confirming = true;
      const asked = generation;
      void decision
        .then((ok) => {
          // 確認の間に cancel／retry が起きていれば、この要求では閉じない。
          if (ok && asked === generation) start();
        })
        .finally(() => {
          confirming = false;
        });
    },
    retry() {
      if (discardPhase) controller.cancel();
      start();
    },
    cancel() {
      // During real Electron teardown the page can unmount before the close
      // IPC promise settles. Preserve the approved-close disposition so that
      // cleanup cannot briefly restart cancelled background work.
      const disposition =
        approved && !discardPhase ? "renderer-teardown" : "resume";
      generation++;
      approved = false;
      discardPhase = null;
      nativeCloseRequested = false;
      waitAbortController?.abort();
      waitAbortController = null;
      releaseLease(disposition);
    },
    discardAndClose() {
      if (inFlight || (approved && !discardPhase) || options.hasImmediateVeto())
        return;
      approved = false;
      discardPhase = null;
      nativeCloseRequested = false;
      clearQuiescenceDiagnostics();
      const attempt = ++generation;
      const abortController = new AbortController();
      const leaseReady = ensureLease(abortController.signal);
      waitAbortController = abortController;
      const runDiscard = async (): Promise<void> => {
        closePhase = "genesis-prelude";
        const activeLease = await leaseReady;
        if (attempt !== generation) {
          if (lease === activeLease) releaseLease();
          else activeLease.release();
          return;
        }
        reportDegradedClose(attempt);
        closePhase = "authority-quiescence";
        activeLease.openTargetReadPhase();
        while (attempt === generation && !isAuthorityBlockingLifecycleIdle()) {
          await waitForAuthorityBlockingLifecycleIdle(abortController.signal);
        }
        if (attempt !== generation) return;
        lease?.sealReadsForAuthorityCommit();
        closePhase = "native-close";
        await runClose(attempt, true);
      };
      const run = Promise.resolve()
        .then(runDiscard)
        .catch((error: unknown) => {
          if (attempt !== generation) return;
          approved = false;
          discardPhase = null;
          nativeCloseRequested = false;
          if (inFlight === run) inFlight = null;
          // Keep the lease so the failure dialog can retry/cancel without an
          // edit entering between an explicit discard and the next close.
          notifyFailure(error, closePhase);
        })
        .finally(() => {
          if (inFlight === run) inFlight = null;
          if (waitAbortController === abortController) {
            waitAbortController = null;
          }
        });
      inFlight = run;
    },
    allowDiscardUnload(canUnload = true) {
      // Once the forced close reaches beforeunload, Main's veto controller
      // passes future close events through even if this unload is vetoed.
      if (nativeCloseRequested) nativeVetoPassed = true;
      nativeCloseRequested = false;
      if (
        discardPhase === "unloading" ||
        (discardPhase === "allowed" && !canUnload)
      ) {
        discardPhase = "vetoed";
      }
      if (discardPhase !== "allowed") return false;
      discardPhase = "unloading";
      return true;
    },
    commitDiscardOnPageHide() {
      if (discardPhase !== "unloading") return;
      discardPhase = null;
      try {
        options.discard?.();
      } finally {
        releaseLease("renderer-teardown");
      }
    },
  };
  return controller;
}
