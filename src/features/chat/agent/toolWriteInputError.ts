import { isAgentEventSecretInputSupported } from "@/../electron/shared/agentEventSecretWritePolicy";
import { isAgentForeshadowSecretInputSupported } from "@/../electron/shared/agentForeshadowSecretWritePolicy";
import { TOOL_MAP } from "./toolDefinitions";

export const UNSUPPORTED_EVENT_SECRET_ERROR =
  "secret is no longer supported: events cannot be hidden from the AI. Omit it.";
export const UNSUPPORTED_FORESHADOW_SECRET_ERROR =
  "secret is no longer supported: foreshadows cannot be hidden from the AI. Omit it.";

export function unsupportedWriteToolInput(
  name: string,
  params: unknown,
): string | null {
  if (params === null || typeof params !== "object" || Array.isArray(params))
    return "The tool input must be an object. Send a JSON object with fields from the tool schema.";
  if (!isAgentEventSecretInputSupported(name, params))
    return UNSUPPORTED_EVENT_SECRET_ERROR;
  if (!isAgentForeshadowSecretInputSupported(name, params))
    return UNSUPPORTED_FORESHADOW_SECRET_ERROR;

  // update_event advertises precision, but the current main grant does not
  // accept it. Explain that refusal without changing the tool or grant schema.
  if (name === "update_event" && Object.hasOwn(params, "precision"))
    return "Omit precision when updating an event and try again.";

  const properties = TOOL_MAP.get(name)?.inputSchema.properties;
  if (!properties) return null;
  // These older calls can carry secret=false even though current schemas omit it.
  const legacySecret =
    name === "create_event" ||
    name === "update_event" ||
    name === "create_foreshadow";
  return Object.keys(params).some(
    (key) =>
      !Object.hasOwn(properties, key) && !(legacySecret && key === "secret"),
  )
    ? "The tool input contains unsupported fields. Remove fields not listed in the tool schema and try again."
    : null;
}
