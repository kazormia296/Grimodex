import type {
  NapiBackendLike,
  ShellCommandHandlers,
} from "../shared/ipcContract.js";
import {
  isBackgroundMemoryRole,
  type BackgroundMemoryConsentStatus,
  type BackgroundMemoryIdentity,
  type BackgroundMemoryRole,
  type BackgroundMemorySelection,
} from "../shared/mastraBackgroundConsent.js";

const unavailable = () => new Error("MASTRA_MEMORY_CONSENT_UNAVAILABLE");
const invalid = () => new Error("MASTRA_MEMORY_CONSENT_INVALID");

export async function authorizeBackgroundMemorySend(
  backend: Pick<NapiBackendLike, "mastraMemoryAuthorizeSend"> | null,
  role: BackgroundMemoryRole,
  selection: BackgroundMemorySelection,
): Promise<void> {
  if (!backend?.mastraMemoryAuthorizeSend) throw unavailable();
  await backend.mastraMemoryAuthorizeSend(role, selection);
}

function readRequest(args: Record<string, unknown>) {
  if (
    !isBackgroundMemoryRole(args.role) ||
    Object.keys(args).some((key) => key !== "role" && key !== "selection")
  )
    throw invalid();
  const selection = args.selection;
  if (!selection || typeof selection !== "object" || Array.isArray(selection))
    throw invalid();
  const keys = [
    "provider",
    "model",
    "endpointId",
    "apiVariant",
    "expectedOllamaEndpoint",
  ];
  const entries = Object.entries(selection);
  if (
    entries.some(
      ([key, value]) =>
        !keys.includes(key) ||
        (value !== null && (typeof value !== "string" || value.length > 2048)),
    )
  )
    throw invalid();
  const fields = selection as Partial<BackgroundMemorySelection>;
  return {
    role: args.role,
    selection: {
      provider: fields.provider ?? null,
      model: fields.model ?? null,
      endpointId: fields.endpointId ?? null,
      apiVariant: fields.apiVariant ?? null,
      expectedOllamaEndpoint: fields.expectedOllamaEndpoint ?? null,
    },
  };
}

function readStatus(
  raw: string,
  role: BackgroundMemoryRole,
): BackgroundMemoryConsentStatus {
  const value: unknown = JSON.parse(raw);
  if (
    !value ||
    typeof value !== "object" ||
    !("identity" in value) ||
    !("accepted" in value) ||
    typeof value.accepted !== "boolean"
  )
    throw unavailable();
  const id = value.identity;
  if (
    !id ||
    typeof id !== "object" ||
    !("policyVersion" in id) ||
    !("provider" in id) ||
    !("route" in id) ||
    !("destination" in id) ||
    id.route !== role ||
    typeof id.provider !== "string" ||
    typeof id.policyVersion !== "string" ||
    typeof id.destination !== "string"
  )
    throw unavailable();
  return {
    identity: {
      policyVersion: id.policyVersion,
      provider: id.provider,
      route: role,
      destination: id.destination,
    },
    accepted: value.accepted,
  };
}

// The confirmation presenter belongs to Main. It must show the full disclosure
// for this policy version and return true only on the author's explicit action.
export type ConfirmBackgroundMemory = (
  identity: Readonly<BackgroundMemoryIdentity>,
) => Promise<boolean>;

export function backgroundMemoryConsentHandlers(
  backend: Pick<
    NapiBackendLike,
    | "mastraMemoryConsentStatus"
    | "mastraMemoryConsentAccept"
    | "mastraMemoryConsentRevoke"
  > | null,
  isCurrent: () => boolean,
  confirm?: ConfirmBackgroundMemory,
): ShellCommandHandlers {
  const ensureCurrent = () => {
    if (!isCurrent()) throw unavailable();
  };
  async function status(
    role: BackgroundMemoryRole,
    selection: BackgroundMemorySelection,
  ) {
    ensureCurrent();
    if (!backend?.mastraMemoryConsentStatus) throw unavailable();
    const result = readStatus(
      await backend.mastraMemoryConsentStatus(role, selection),
      role,
    );
    ensureCurrent();
    return result;
  }
  return {
    mastra_memory_consent_status: async (args) => {
      const { role, selection } = readRequest(args);
      return status(role, selection);
    },
    mastra_memory_consent_request: async (args) => {
      const { role, selection } = readRequest(args);
      const current = await status(role, selection);
      if (current.accepted) return current;
      if (!confirm || !backend?.mastraMemoryConsentAccept) throw unavailable();
      if (!(await confirm(Object.freeze(current.identity)))) return current;
      ensureCurrent();
      await backend.mastraMemoryConsentAccept(
        role,
        selection,
        current.identity,
      );
      return status(role, selection);
    },
    mastra_memory_consent_revoke: async (args) => {
      if (!isBackgroundMemoryRole(args.role) || Object.keys(args).length !== 1)
        throw invalid();
      ensureCurrent();
      if (!backend?.mastraMemoryConsentRevoke) throw unavailable();
      await backend.mastraMemoryConsentRevoke(args.role);
      return null;
    },
  };
}

export function rendererClaimsBackgroundMemory(args: unknown): boolean {
  if (!args || typeof args !== "object" || !("auditContext" in args))
    return false;
  const context = args.auditContext;
  return (
    !!context &&
    typeof context === "object" &&
    "pathId" in context &&
    isBackgroundMemoryRole(context.pathId)
  );
}
