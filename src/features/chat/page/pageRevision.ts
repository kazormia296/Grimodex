import { create } from "zustand";
import { getProjectRevision } from "@/application/project/currentProjectAuthority";
import type { ChatMessage } from "../chatTypes";

interface Selection {
  message: ChatMessage;
  index: number;
  title: string;
  revision: number;
}

export const usePageRevision = create<Selection | null>(() => null);

export function preparePageRevision(sessionId: string | null) {
  const selected = usePageRevision.getState();
  if (!selected) return;
  const { message, index, revision } = selected;
  if (sessionId !== message.sessionId || revision !== getProjectRevision())
    return;
  return {
    pageRevision: (row: ChatMessage) =>
      row === message && revision === getProjectRevision() ? index : undefined,
    onAccepted() {
      if (usePageRevision.getState() === selected)
        usePageRevision.setState(null, true);
    },
  };
}
