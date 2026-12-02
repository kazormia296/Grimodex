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
      } catch {
        warn("AGENT_RUN_SHUTDOWN_FAILED");
      }
    })();
    return shutdownResult;
  }

  function watchSender(sender: SenderLike): void {
    const { id } = sender;
    if (!recorderDeps.isEnabled() || watchedSenderIds.has(id)) return;
    watchedSenderIds.add(id);

    async function onSenderGone(): Promise<void> {
      try {
        await recorder.interruptSender(
          id,
          isQuitting?.() ? "app_shutdown" : "renderer_lost",
        );
      } catch {
        warn("AGENT_RUN_SENDER_LOST_INTERRUPT_FAILED");
      }
    }

    if (sender.isDestroyed()) {
      void onSenderGone();
      return;
    }

    function onNavigation(
      details?: NavigationDetails,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ): void {
      const mainFrame = details?.isMainFrame ?? isMainFrame;
      const sameDocument = details?.isSameDocument ?? isInPlace;
      if (mainFrame === true && sameDocument === false) void onSenderGone();
    }
    function onDestroyed(): void {
      sender.removeListener("destroyed", onDestroyed);
      sender.removeListener("render-process-gone", onSenderGone);
      sender.removeListener("did-start-navigation", onNavigation);
      void onSenderGone();
    }

    sender.on("destroyed", onDestroyed);
    sender.on("render-process-gone", onSenderGone);
    sender.on("did-start-navigation", onNavigation);
  }

  return { recorder, lifecycle, shutdown, watchSender };
}
