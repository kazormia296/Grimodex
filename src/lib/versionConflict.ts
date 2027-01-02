import { isVersionConflictMessage } from "@/../electron/shared/agentEventReads";
import { rootCause } from "@/lib/debugLog";

/** True when a write/undo CAS failed because the entity version drifted. */
export function isVersionConflictError(err: unknown): boolean {
  return isVersionConflictMessage(rootCause(err));
}
