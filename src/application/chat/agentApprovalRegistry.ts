export interface PendingAgentApproval {
  readonly conversationId: string;
  readonly projectId: string;
  readonly interactionId: string;
}

const pendingByConversation = new Map<string, PendingAgentApproval>();
const listeners = new Set<() => void>();

export function setPendingAgentApproval(entry: PendingAgentApproval): void {
  const { conversationId, projectId, interactionId } = entry;
  const current = pendingByConversation.get(conversationId);
  if (
    current?.projectId === projectId &&
    current.interactionId === interactionId
  ) {
    return;
  }
  pendingByConversation.set(
    conversationId,
    Object.freeze({ conversationId, projectId, interactionId }),
  );
  for (const listener of listeners) listener();
}

export function clearPendingAgentApproval(
  conversationId: string,
  interactionId: string,
): void {
  if (
    pendingByConversation.get(conversationId)?.interactionId !== interactionId
  ) {
    return;
  }
  pendingByConversation.delete(conversationId);
  for (const listener of listeners) listener();
}

export function getPendingAgentApproval(
  conversationId: string,
): PendingAgentApproval | undefined {
  return pendingByConversation.get(conversationId);
}

export function subscribePendingAgentApproval(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
