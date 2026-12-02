import {
  resolveReadInputMode,
  type ReadInputMode,
} from "@/../electron/shared/readDomain/core/readInputs";

export function readAiPhaseModeValue(state: {
  resolutionMode: unknown;
  projectResolutionModeMissing?: boolean;
}): unknown {
  return state.projectResolutionModeMissing ? null : state.resolutionMode;
}

export function resolveAiPhaseMode(mode: unknown): ReadInputMode {
  return resolveReadInputMode({ phaseResolutionMode: mode ?? "" });
}
