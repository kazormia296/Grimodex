export interface AgentToolRequestIdInput {
  readonly toolName: string;
  readonly projectId: string;
  readonly executionId: string;
  readonly toolCallId: string;
}

export function agentToolRequestIdInput({
  toolName,
  projectId,
  executionId,
  toolCallId,
}: AgentToolRequestIdInput): string {
  return `${toolName}\0${projectId}\0${executionId}\0${toolCallId}`;
}
