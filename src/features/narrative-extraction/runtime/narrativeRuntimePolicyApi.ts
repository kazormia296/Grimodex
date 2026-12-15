import { invoke } from "@/lib/tauri";
import {
  DEFAULT_NARRATIVE_RUNTIME_POLICY,
  NARRATIVE_RUNTIME_POLICY_COMMANDS,
  type NarrativeRuntimeMode,
  type NarrativeRuntimePolicy,
} from "./narrativeRuntimePolicy";

const RUNTIME_MODES = new Set<NarrativeRuntimeMode>([
  "disabled",
  "review-only",
  "manual-apply",
  "automatic",
]);

/** Native-computed policy view used for renderer capability gating. */
export interface NativeNarrativeRuntimePolicy extends NarrativeRuntimePolicy {
  readonly effectiveMode: NarrativeRuntimeMode;
  readonly maintenancePreviewAllowed: boolean;
  /** Native CAS version. null when the response has no readable version. */
  readonly version: number | null;
}

/** The set payload: the version that was read, plus the full runtime policy to write. */
export interface NarrativeRuntimePolicyUpdate extends NarrativeRuntimePolicy {
  readonly expectedVersion: number;
}

function failClosedNativePolicy(): NativeNarrativeRuntimePolicy {
  return {
    ...DEFAULT_NARRATIVE_RUNTIME_POLICY,
    effectiveMode: DEFAULT_NARRATIVE_RUNTIME_POLICY.runtimeMode,
    maintenancePreviewAllowed: false,
    version: null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A CAS version is a non-negative safe integer; anything else is unreadable. */
function isPolicyVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Parse the Native policy response without enabling a flag on malformed data. */
export function parseNativeNarrativeRuntimePolicy(
  value: unknown,
): NativeNarrativeRuntimePolicy {
  if (!isRecord(value)) return failClosedNativePolicy();

  const runtimeMode = value.runtimeMode;
  const effectiveMode = value.effectiveMode;
  const maintenanceEnabled = value.maintenanceEnabled;
  const maintenancePreviewAllowed = value.maintenancePreviewAllowed;
  const genericImportEnabled = value.genericImportEnabled;
  const backgroundAiEnabled = value.backgroundAiEnabled;
  const version = value.version;
  if (
    typeof runtimeMode !== "string" ||
    !RUNTIME_MODES.has(runtimeMode as NarrativeRuntimeMode) ||
    typeof effectiveMode !== "string" ||
    !RUNTIME_MODES.has(effectiveMode as NarrativeRuntimeMode) ||
    typeof maintenanceEnabled !== "boolean" ||
    typeof maintenancePreviewAllowed !== "boolean" ||
    typeof genericImportEnabled !== "boolean" ||
    typeof backgroundAiEnabled !== "boolean" ||
    !isPolicyVersion(version)
  ) {
    return failClosedNativePolicy();
  }

  return {
    runtimeMode: runtimeMode as NarrativeRuntimeMode,
    effectiveMode: effectiveMode as NarrativeRuntimeMode,
    maintenanceEnabled,
    maintenancePreviewAllowed,
    genericImportEnabled,
    backgroundAiEnabled,
    version,
  };
}

export async function getNarrativeRuntimePolicy(): Promise<NativeNarrativeRuntimePolicy> {
  const value = await invoke<unknown>(NARRATIVE_RUNTIME_POLICY_COMMANDS.get);
  return parseNativeNarrativeRuntimePolicy(value);
}

/** CAS update of the Native-owned runtime policy; the reply is parsed the same way as get. */
export async function setNarrativeRuntimePolicy(
  update: NarrativeRuntimePolicyUpdate,
): Promise<NativeNarrativeRuntimePolicy> {
  const value = await invoke<unknown>(NARRATIVE_RUNTIME_POLICY_COMMANDS.set, {
    payload: {
      expectedVersion: update.expectedVersion,
      runtimeMode: update.runtimeMode,
      maintenanceEnabled: update.maintenanceEnabled,
      genericImportEnabled: update.genericImportEnabled,
      backgroundAiEnabled: update.backgroundAiEnabled,
    },
  });
  return parseNativeNarrativeRuntimePolicy(value);
}

/**
 * Whether the "turn on adding to the timeline" affordance may be shown: only while
 * the workspace is review-only and effectively review-only (not hard-disabled), and
 * the version was read.
 */
export function canEnableNarrativeApply(
  policy: NativeNarrativeRuntimePolicy | null,
): policy is NativeNarrativeRuntimePolicy & { readonly version: number } {
  return (
    policy !== null &&
    isPolicyVersion(policy.version) &&
    policy.runtimeMode === "review-only" &&
    policy.effectiveMode === "review-only"
  );
}
