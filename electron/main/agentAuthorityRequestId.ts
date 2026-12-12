import { createHash } from "node:crypto";
import {
  agentToolRequestIdInput,
  type AgentToolRequestIdInput,
} from "../shared/agentToolRequestId.js";

export function agentAuthorityRequestId(
  input: AgentToolRequestIdInput,
): string {
  const digest = createHash("sha256")
    .update(agentToolRequestIdInput(input))
    .digest("hex");
  return `agent-tool:${digest}`;
}
