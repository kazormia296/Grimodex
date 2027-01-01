import { create } from "zustand";
import type { AgentRunEntry } from "./agentRunInterruptionEntry";

export interface AgentRunDiscardConfirmRequest {
  entry: AgentRunEntry;
  unfinished?: boolean;
  savingStoppedTurn: boolean;
  savesRequest: boolean;
  keepsReply: boolean;
  losesResume: boolean;
  losesRequest?: boolean;
  answer: (accepted: boolean) => void;
}

let store: ReturnType<typeof createConfirmStore> | undefined;

function createConfirmStore() {
  return create<{ request: AgentRunDiscardConfirmRequest | null }>(() => ({
    request: null,
  }));
}

export function getAgentRunDiscardConfirmStore() {
  return (store ??= createConfirmStore());
}

export function confirmAgentRunDiscard(
  input: Omit<AgentRunDiscardConfirmRequest, "answer">,
): Promise<boolean> {
  const store = getAgentRunDiscardConfirmStore();
  return new Promise((resolve) => {
    const request: AgentRunDiscardConfirmRequest = {
      ...input,
      answer(accepted) {
        if (store.getState().request !== request) return;
        store.setState({ request: null });
        resolve(accepted);
      },
    };
    store.setState({ request });
  });
}
