import type { MastraTurnSender } from "./mastraTurnOwner.js";

/** The scope of a Native send in a legacy run admitted by Main. */
export interface LegacyTransportScope {
  readonly runId: string;
  readonly senderId: number;
  readonly operationId: string;
  readonly projectId: string;
  readonly executionId: string;
}

type Sender = Pick<MastraTurnSender, "isDestroyed" | "on" | "removeListener">;

export class LegacyAgentTransportTracker {
  private readonly executing = new Set<string>();
  private readonly lostBindings = new WeakSet<{ readonly runId: string }>();

  observe(
    sender: Sender,
    binding: { readonly runId: string },
    scope: LegacyTransportScope,
    bindingIsCurrent: () => boolean,
    reportLostSend: (scope: LegacyTransportScope) => void,
  ) {
    let lost = false;
    let settled = false;
    let reported = false;
    const report = () => {
      if (!reported && lost && settled) {
        reported = true;
        try {
          reportLostSend(scope);
        } catch {
          // An observer failure must not replace Native's own result or rejection.
          console.warn("Legacy agent transport terminal observer failed");
        }
      }
    };
    const onLost = () => {
      lost = true;
      this.lostBindings.add(binding);
      report();
    };
    const onNavigation = (details?: {
      isMainFrame?: boolean;
      isSameDocument?: boolean;
    }) => {
      if (details?.isMainFrame === false || details?.isSameDocument === true)
        return;
      onLost();
    };
    sender.on("destroyed", onLost);
    sender.on("render-process-gone", onLost);
    sender.on("did-start-navigation", onNavigation);
    const current = () => {
      if (sender.isDestroyed()) onLost();
      return !this.lostBindings.has(binding) && bindingIsCurrent();
    };
    return {
      current,
      send: async (startNative: () => Promise<string>) => {
        if (!current()) throw new Error("AGENT_RUN_TRANSPORT_SCOPE_LOST");
        if (this.executing.has(scope.executionId))
          throw new Error("AGENT_RUN_EXECUTION_IN_FLIGHT");
        this.executing.add(scope.executionId);
        let nativeSend: Promise<string> | undefined;
        try {
          nativeSend = startNative();
          return await nativeSend;
        } finally {
          this.executing.delete(scope.executionId);
          settled = nativeSend !== undefined;
          if (sender.isDestroyed()) onLost();
          else report();
        }
      },
      release: () => {
        sender.removeListener("destroyed", onLost);
        sender.removeListener("render-process-gone", onLost);
        sender.removeListener("did-start-navigation", onNavigation);
      },
    };
  }
}
