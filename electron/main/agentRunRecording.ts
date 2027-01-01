import { parseAgentRunErrorCode } from "../shared/agentRunTypes.js";
import type { AgentRunLifecycle } from "./agentRunLifecycleRoute.js";
import { createAgentRunRecorder } from "./agentRunRecorder.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";

type SenderLossEvent = "destroyed" | "render-process-gone";
type NavigationDetails = { isMainFrame?: boolean; isSameDocument?: boolean };

export interface SenderLike {
  readonly id: number;
  isDestroyed(): boolean;
  on(event: SenderLossEvent, listener: () => void): unknown;
  on(
    event: "did-start-navigation",
    listener: (
      details?: NavigationDetails,
      url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => void,
  ): unknown;
  removeListener(
    event: SenderLossEvent | "did-start-navigation",
    listener: () => void,
  ): unknown;
}

type RecordingDeps = Parameters<typeof createAgentRunRecorder>[0] & {
  lifecycleDeps: Omit<AgentRunLifecycle, "recorder">;
  isQuitting?(): boolean;
  shutdownDeadlineMs?: number;
};

export function createAgentRunRecording({
  lifecycleDeps,
  isQuitting,
  shutdownDeadlineMs = 5_000,
  logger,
  ...recorderDeps
}: RecordingDeps) {
  function warn(code: string): void {
    try {
      logger?.warn(code);
    } catch {
      // A logger exception cannot escape a lifecycle callback.
    }
  }

  let shutdownTimedOut = false;
  const recorder = createAgentRunRecorder({
    ...recorderDeps,
    // 期限後に先行処理が終わっても Native の終了と競合する書込みを始めない。
    isEnabled: () => !shutdownTimedOut && recorderDeps.isEnabled(),
    logger: {
      warn(message) {
        // The recorder prefixes its error code with the Run ID.
        const code = parseAgentRunErrorCode(
          message.slice(message.indexOf(" ") + 1),
        );
        warn(code ?? "AGENT_RUN_RECORDER_FAILED");
      },
    },
  });
  const lifecycle: AgentRunLifecycle = {
    ...lifecycleDeps,
    // 経路の通知と記録器の中断が、同じ待ちの持ち主へ届くようにする。
    ...(recorderDeps.approvalRuns && {
      approvalRuns: recorderDeps.approvalRuns,
    }),
    recorder,
    watchSender,
  };
  const watchedSenders = new Map<number, () => () => boolean>();
  const destroyedSenders = new WeakSet<SenderLike>();
  let shutdownResult: Promise<void> | undefined;
  let profileResult: Promise<void> | undefined;

  /**
   * profile の制限の有効化（DR 5-4a）。egress の参加者の quiesce と forceStop が
   * 同じ関数を呼ぶ。記録は外へ送らないので、失敗・時間切れでも有効化を失敗させない。
   */
  function interruptForProfile(): Promise<void> {
    profileResult ??= (async () => {
      try {
        if (!recorderDeps.isEnabled()) return;
        const result = await raceDeadline(
          Promise.resolve().then(() =>
            recorder.interruptAll("profile_switched"),
          ),
          shutdownDeadlineMs,
        );
        if (result === TIMED_OUT) warn("AGENT_RUN_PROFILE_INTERRUPT_TIMEOUT");
        else if (result.length > 0)
          warn("AGENT_RUN_PROFILE_INTERRUPT_UNSETTLED");
      } catch {
        warn("AGENT_RUN_PROFILE_INTERRUPT_FAILED");
      }
    })();
    return profileResult;
  }

  function shutdown(): Promise<void> {
    shutdownResult ??= (async () => {
      try {
        if (!recorderDeps.isEnabled()) return;
        const result = await raceDeadline(
          Promise.resolve().then(() =>
            recorder.interruptForSwitch("app_shutdown"),
          ),
          shutdownDeadlineMs,
        );
        if (result === TIMED_OUT) {
          shutdownTimedOut = true;
          warn("AGENT_RUN_SHUTDOWN_TIMEOUT");
        } else if (result.length > 0) warn("AGENT_RUN_SHUTDOWN_UNSETTLED");
      } catch {
        warn("AGENT_RUN_SHUTDOWN_FAILED");
      }
    })();
    return shutdownResult;
  }

  function watchSender(sender: SenderLike): () => boolean {
    const { id } = sender;
    if (!recorderDeps.isEnabled() || destroyedSenders.has(sender))
      return () => false;
    const existing = watchedSenders.get(id);
    if (existing) return existing();
    let generation = 0;
    let lossHandled = false;
    const capture = () => {
      lossHandled = false;
      const at = generation;
      return () => generation === at && !sender.isDestroyed();
    };
    // 同じ窓が再読込されたら、次の受付で新しい世代の喪失を監視する。

    async function interruptSender(): Promise<void> {
      try {
        await recorder.interruptSender(
          id,
          isQuitting?.() ? "app_shutdown" : "renderer_lost",
        );
      } catch {
        warn("AGENT_RUN_SENDER_LOST_INTERRUPT_FAILED");
      }
    }

    function onSenderGone(): void {
      if (lossHandled) return;
      lossHandled = true;
      generation++;
      void interruptSender();
    }

    if (sender.isDestroyed()) {
      destroyedSenders.add(sender);
      onSenderGone();
      return () => false;
    }
    watchedSenders.set(id, capture);

    function onNavigation(
      details?: NavigationDetails,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ): void {
      const mainFrame = details?.isMainFrame ?? isMainFrame;
      const sameDocument = details?.isSameDocument ?? isInPlace;
      if (mainFrame === true && sameDocument === false) {
        generation++;
        void interruptSender();
      }
    }
    function onDestroyed(): void {
      sender.removeListener("destroyed", onDestroyed);
      sender.removeListener("render-process-gone", onSenderGone);
      sender.removeListener("did-start-navigation", onNavigation);
      watchedSenders.delete(id);
      destroyedSenders.add(sender);
      onSenderGone();
    }

    sender.on("destroyed", onDestroyed);
    sender.on("render-process-gone", onSenderGone);
    sender.on("did-start-navigation", onNavigation);
    return capture();
  }

  return { recorder, lifecycle, shutdown, interruptForProfile, watchSender };
}
