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

  const recorder = createAgentRunRecorder({
    ...recorderDeps,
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
  const lifecycle: AgentRunLifecycle = { ...lifecycleDeps, recorder };
  const watchedSenderIds = new Set<number>();
  const destroyedSenders = new WeakSet<SenderLike>();
  let shutdownResult: Promise<void> | undefined;

  function shutdown(): Promise<void> {
    shutdownResult ??= (async () => {
      try {
        if (!recorderDeps.isEnabled()) return;
        const result = await raceDeadline(
          Promise.resolve().then(() => recorder.interruptAll("app_shutdown")),
          shutdownDeadlineMs,
        );
        if (result === TIMED_OUT) warn("AGENT_RUN_SHUTDOWN_TIMEOUT");
        else if (result.length > 0) warn("AGENT_RUN_SHUTDOWN_UNSETTLED");
      } catch {
        warn("AGENT_RUN_SHUTDOWN_FAILED");
      }
    })();
    return shutdownResult;
  }

  function watchSender(sender: SenderLike): void {
    const { id } = sender;
    if (
      !recorderDeps.isEnabled() ||
      watchedSenderIds.has(id) ||
      destroyedSenders.has(sender)
    )
      return;
    // Only a lost renderer process or destruction is once-only. A main frame
    // navigation can start new Runs on the same sender, so it never latches.
    let lossHandled = false;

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
      void interruptSender();
    }

    if (sender.isDestroyed()) {
      destroyedSenders.add(sender);
      onSenderGone();
      return;
    }
    watchedSenderIds.add(id);

    function onNavigation(
      details?: NavigationDetails,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ): void {
      const mainFrame = details?.isMainFrame ?? isMainFrame;
      const sameDocument = details?.isSameDocument ?? isInPlace;
      if (mainFrame === true && sameDocument === false) void interruptSender();
    }
    function onDestroyed(): void {
      sender.removeListener("destroyed", onDestroyed);
      sender.removeListener("render-process-gone", onSenderGone);
      sender.removeListener("did-start-navigation", onNavigation);
      watchedSenderIds.delete(id);
      destroyedSenders.add(sender);
      onSenderGone();
    }

    sender.on("destroyed", onDestroyed);
    sender.on("render-process-gone", onSenderGone);
    sender.on("did-start-navigation", onNavigation);
  }

  return { recorder, lifecycle, shutdown, watchSender };
}
