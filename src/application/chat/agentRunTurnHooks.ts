import type { TurnNotifier } from "./agentRunNotifier";

export type AgentRunTurnHooks = Omit<TurnNotifier, "checkpoint">;
