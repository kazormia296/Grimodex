import { notifyAgentRun } from "@/lib/agentRunNotifyApi";
import { AGENT_RUN_NOTIFY_ENABLED } from "./agentRunNotifyAvailability";
import { createAgentRunNotifier } from "./agentRunNotifier";
import type { AgentRunTurnHooks } from "./agentRunTurnHooks";

export { terminalWordForAgentLoop } from "./agentRunTerminalWord";

type NotifierTurn = Parameters<
  ReturnType<typeof createAgentRunNotifier>["forTurn"]
>[0];
type Overrides = Pick<NotifierTurn, "provider" | "model" | "endpointId">;
type ResolvedOverrides = {
  provider: string;
  resolvedEndpointId: string | null;
};
type Turn = Omit<NotifierTurn, keyof Overrides | "chatSessionId"> & {
  agentPath: boolean;
  chatSessionId: string | null;
  workspacePath?: string;
  overrides?: Overrides;
};
type TurnAgentRun = Omit<AgentRunTurnHooks, "start"> & {
  enabled: boolean;
  start(overrides?: Overrides, route?: ResolvedOverrides | null): Promise<void>;
};

const noop = async () => {};
const disabledTurn: TurnAgentRun = {
  enabled: false,
  start: noop,
  recorded: () => false,
  finalizing: noop,
  finalized: noop,
  closed: noop,
};

export function createTurnAgentRunFactory(
  enabled: boolean,
  notify: typeof notifyAgentRun,
) {
  let startingWorkspacePath = "";
  const notifier = createAgentRunNotifier({
    enabled,
    notify,
    workspacePath: () => startingWorkspacePath,
  });
  return ({
    agentPath,
    chatSessionId,
    workspacePath,
    overrides,
    ...identity
  }: Turn): TurnAgentRun => {
    if (!enabled || !agentPath || !chatSessionId || !workspacePath) {
      return disabledTurn;
    }
    let hooks: AgentRunTurnHooks | undefined;
    return {
      enabled: true,
      start(startOverrides = overrides, route) {
        hooks ??= notifier.forTurn({
          ...identity,
          chatSessionId,
          ...startOverrides,
          provider: route?.provider ?? startOverrides?.provider,
          endpointId: route?.resolvedEndpointId ?? startOverrides?.endpointId,
        });
        // start() captures the workspace synchronously before joining the queue.
        startingWorkspacePath = workspacePath;
        try {
          return hooks.start();
        } finally {
          startingWorkspacePath = "";
        }
      },
      recorded: () => hooks?.recorded() ?? false,
      finalizing: (word) => hooks?.finalizing(word) ?? noop(),
      finalized: () => hooks?.finalized() ?? noop(),
      closed: (word) => hooks?.closed(word) ?? noop(),
    };
  };
}

let forProductionTurn: ReturnType<typeof createTurnAgentRunFactory> | undefined;

export function createTurnAgentRun(turn: Turn): TurnAgentRun {
  if (!AGENT_RUN_NOTIFY_ENABLED) return disabledTurn;
  forProductionTurn ??= createTurnAgentRunFactory(
    AGENT_RUN_NOTIFY_ENABLED,
    notifyAgentRun,
  );
  return forProductionTurn(turn);
}
