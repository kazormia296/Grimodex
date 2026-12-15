import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import {
  canEnableNarrativeApply,
  getNarrativeRuntimePolicy,
  parseNativeNarrativeRuntimePolicy,
  setNarrativeRuntimePolicy,
  type NativeNarrativeRuntimePolicy,
} from "./narrativeRuntimePolicyApi";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

const FAIL_CLOSED = {
  runtimeMode: "review-only",
  effectiveMode: "review-only",
  maintenanceEnabled: false,
  maintenancePreviewAllowed: false,
  genericImportEnabled: false,
  backgroundAiEnabled: false,
  version: null,
};

function nativeResponse(overrides: Record<string, unknown> = {}) {
  return {
    runtimeMode: "manual-apply",
    effectiveMode: "manual-apply",
    maintenanceEnabled: true,
    maintenancePreviewAllowed: true,
    genericImportEnabled: false,
    backgroundAiEnabled: false,
    version: 3,
    ...overrides,
  };
}

function policy(
  overrides: Partial<NativeNarrativeRuntimePolicy> = {},
): NativeNarrativeRuntimePolicy {
  return {
    runtimeMode: "review-only",
    effectiveMode: "review-only",
    maintenanceEnabled: false,
    maintenancePreviewAllowed: false,
    genericImportEnabled: false,
    backgroundAiEnabled: false,
    version: 4,
    ...overrides,
  };
}

describe("narrativeRuntimePolicyApi", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it("reads the Native-owned policy", async () => {
    vi.mocked(invoke).mockResolvedValue({
      runtimeMode: "manual-apply",
      effectiveMode: "manual-apply",
      maintenanceEnabled: true,
      maintenancePreviewAllowed: true,
      genericImportEnabled: false,
      backgroundAiEnabled: false,
      version: 3,
    });

    await expect(getNarrativeRuntimePolicy()).resolves.toEqual({
      runtimeMode: "manual-apply",
      effectiveMode: "manual-apply",
      maintenanceEnabled: true,
      maintenancePreviewAllowed: true,
      genericImportEnabled: false,
      backgroundAiEnabled: false,
      version: 3,
    });
    expect(invoke).toHaveBeenCalledWith("narrative_runtime_policy_get");
  });

  it("fails closed when Native returns a malformed policy", () => {
    expect(
      parseNativeNarrativeRuntimePolicy({
        runtimeMode: "automatic",
        effectiveMode: "automatic",
        maintenanceEnabled: "true",
        maintenancePreviewAllowed: true,
        genericImportEnabled: false,
        backgroundAiEnabled: true,
      }),
    ).toEqual(FAIL_CLOSED);
  });

  it("fails closed when Native omits an effective capability field", () => {
    expect(
      parseNativeNarrativeRuntimePolicy({
        runtimeMode: "automatic",
        effectiveMode: "automatic",
        maintenanceEnabled: true,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
      }),
    ).toEqual(FAIL_CLOSED);
  });

  it.each([
    ["is missing", undefined],
    ["is null", null],
    ["is a string", "3"],
    ["is negative", -1],
    ["is fractional", 1.5],
    ["is above the safe integer range", Number.MAX_SAFE_INTEGER + 1],
  ])("fails closed when the version %s", (_label, version) => {
    expect(
      parseNativeNarrativeRuntimePolicy(nativeResponse({ version })),
    ).toEqual(FAIL_CLOSED);
  });

  it("reads version 0 as a readable version", () => {
    expect(
      parseNativeNarrativeRuntimePolicy(nativeResponse({ version: 0 })).version,
    ).toBe(0);
  });

  it("sends the CAS update in the IPC payload shape and reads the reply", async () => {
    vi.mocked(invoke).mockResolvedValue(
      nativeResponse({ runtimeMode: "manual-apply", version: 4 }),
    );

    await expect(
      setNarrativeRuntimePolicy({
        expectedVersion: 3,
        runtimeMode: "manual-apply",
        maintenanceEnabled: true,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
      }),
    ).resolves.toEqual({
      runtimeMode: "manual-apply",
      effectiveMode: "manual-apply",
      maintenanceEnabled: true,
      maintenancePreviewAllowed: true,
      genericImportEnabled: false,
      backgroundAiEnabled: false,
      version: 4,
    });
    expect(invoke).toHaveBeenCalledWith("narrative_runtime_policy_set", {
      payload: {
        expectedVersion: 3,
        runtimeMode: "manual-apply",
        maintenanceEnabled: true,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
      },
    });
  });

  it("fails closed when the set reply has no readable version", async () => {
    const { version: _version, ...withoutVersion } = nativeResponse();
    vi.mocked(invoke).mockResolvedValue(withoutVersion);

    await expect(
      setNarrativeRuntimePolicy({
        expectedVersion: 3,
        runtimeMode: "manual-apply",
        maintenanceEnabled: true,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
      }),
    ).resolves.toEqual(FAIL_CLOSED);
  });

  it.each([
    ["review-only with a readable version", policy(), true],
    ["no policy has been read", null, false],
    [
      "manual-apply",
      policy({ runtimeMode: "manual-apply", effectiveMode: "manual-apply" }),
      false,
    ],
    [
      "automatic",
      policy({ runtimeMode: "automatic", effectiveMode: "automatic" }),
      false,
    ],
    [
      "disabled",
      policy({ runtimeMode: "disabled", effectiveMode: "disabled" }),
      false,
    ],
    [
      "hard-disabled (review-only but effectively disabled)",
      policy({ runtimeMode: "review-only", effectiveMode: "disabled" }),
      false,
    ],
    ["no readable version", policy({ version: null }), false],
  ])(
    "canEnableNarrativeApply for %s",
    (_label, input: NativeNarrativeRuntimePolicy | null, expected) => {
      expect(canEnableNarrativeApply(input)).toBe(expected);
    },
  );
});
