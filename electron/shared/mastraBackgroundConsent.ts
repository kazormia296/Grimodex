export type BackgroundMemoryRole = "memory_observer" | "memory_reflector";

export interface BackgroundMemorySelection {
  readonly provider: string | null;
  readonly model: string | null;
  readonly endpointId: string | null;
  readonly apiVariant: string | null;
  readonly expectedOllamaEndpoint?: string | null;
}

export interface BackgroundMemoryIdentity {
  readonly policyVersion: string;
  readonly route: BackgroundMemoryRole;
  readonly provider: string;
  readonly destination: string;
}

export interface BackgroundMemoryConsentStatus {
  readonly identity: BackgroundMemoryIdentity;
  readonly accepted: boolean;
}

export function isBackgroundMemoryRole(
  value: unknown,
): value is BackgroundMemoryRole {
  return value === "memory_observer" || value === "memory_reflector";
}
