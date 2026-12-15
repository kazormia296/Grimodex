import { describe, it, expect } from "vitest";
import {
  createBaselineSlot,
  createVariantSlot,
  normalizeAbConfig,
  slotDiffersFromBaseline,
  isComparisonMeaningful,
  isSlotComplete,
  canRunComparison,
  providersForRuntime,
  resolveSlotApiVariant,
} from "./abConfig";

describe("providersForRuntime", () => {
  it("exposes every HTTP provider in the Web Editor", () => {
    expect(providersForRuntime(true)).toEqual([
      "openrouter",
      "openai",
      "anthropic",
      "ollama",
      "openai-compatible",
      "sakana",
      "ai-novelist",
    ]);
    expect(providersForRuntime(true)).not.toContain("cli");
  });

  it("preserves the desktop provider catalog", () => {
    expect(providersForRuntime(false)).toContain("openrouter");
    expect(providersForRuntime(false)).toContain("openai-compatible");
  });
});

describe("createBaselineSlot", () => {
  it("is the empty default config with a stable id", () => {
    const s = createBaselineSlot();
    expect(s).toEqual({ id: "baseline", config: {}, baseline: true });
  });
});

describe("createVariantSlot", () => {
  it("seeds config and gets a non-baseline unique id", () => {
    const a = createVariantSlot({ model: "m" });
    const b = createVariantSlot();
    expect(a.baseline).toBe(false);
    expect(a.config).toEqual({ model: "m" });
    expect(b.config).toEqual({});
    expect(a.id).not.toBe("baseline");
    expect(a.id).not.toBe(b.id);
  });
});

describe("normalizeAbConfig", () => {
  it("trims and drops blank fields", () => {
    expect(
      normalizeAbConfig(
        { provider: "  openai ", model: "  gpt-x ", promptVariant: "  hi " },
        true,
      ),
    ).toEqual({ provider: "openai", model: "gpt-x", promptVariant: "hi" });
  });

  it("collapses blank-only to empty config", () => {
    expect(
      normalizeAbConfig(
        { provider: "  ", model: "", promptVariant: " " },
        true,
      ),
    ).toEqual({});
  });

  it("drops provider when allowProvider=false (inline)", () => {
    expect(
      normalizeAbConfig({ provider: "sakana", model: "fugu" }, false),
    ).toEqual({ model: "fugu" });
  });

  it("drops provider when model is empty (provider requires a model)", () => {
    expect(normalizeAbConfig({ provider: "sakana" }, true)).toEqual({});
    expect(
      normalizeAbConfig({ provider: "sakana", model: "  " }, true),
    ).toEqual({});
    // promptVariant survives even though provider is dropped.
    expect(
      normalizeAbConfig({ provider: "sakana", promptVariant: "x" }, true),
    ).toEqual({ promptVariant: "x" });
  });
});

describe("normalizeAbConfig の接続先 (endpointId)", () => {
  it("提供元を指定しない枠も、既定の提供元が互換なら選んだ接続先を運ぶ", () => {
    expect(
      normalizeAbConfig(
        { model: "model-b", endpointId: " endpoint-b " },
        true,
        "openai-compatible",
      ),
    ).toEqual({ model: "model-b", endpointId: "endpoint-b" });
  });

  it("既定の提供元が互換でない時は、提供元を指定しない枠の接続先を運ばない", () => {
    expect(
      normalizeAbConfig(
        { model: "model-b", endpointId: "endpoint-b" },
        true,
        "openai",
      ),
    ).toEqual({ model: "model-b" });
    expect(
      normalizeAbConfig({ model: "model-b", endpointId: "endpoint-b" }, true),
    ).toEqual({ model: "model-b" });
  });

  it("提供元を互換と明示した枠は、既定の提供元が別でも選んだ接続先を運ぶ", () => {
    expect(
      normalizeAbConfig(
        { provider: "openai-compatible", model: "m", endpointId: "endpoint-b" },
        true,
        "openai",
      ),
    ).toEqual({
      provider: "openai-compatible",
      model: "m",
      endpointId: "endpoint-b",
    });
  });

  it("互換以外を明示した枠は、既定の提供元が互換でも接続先を運ばない", () => {
    expect(
      normalizeAbConfig(
        { provider: "openrouter", model: "x/y", endpointId: "endpoint-b" },
        true,
        "openai-compatible",
      ),
    ).toEqual({ provider: "openrouter", model: "x/y" });
  });

  it("inline は既定の提供元が互換でも接続先を運ばない", () => {
    expect(
      normalizeAbConfig(
        { model: "m", endpointId: "endpoint-b" },
        false,
        "openai-compatible",
      ),
    ).toEqual({ model: "m" });
  });

  it("空白だけの接続先は運ばない", () => {
    expect(
      normalizeAbConfig(
        { model: "m", endpointId: "  " },
        true,
        "openai-compatible",
      ),
    ).toEqual({ model: "m" });
  });
});

describe("slotDiffersFromBaseline", () => {
  it("true when any field is set", () => {
    expect(slotDiffersFromBaseline({ model: "m" })).toBe(true);
    expect(slotDiffersFromBaseline({ provider: "sakana" })).toBe(true);
    expect(slotDiffersFromBaseline({ promptVariant: "x" })).toBe(true);
  });
  it("false for empty / blank-only", () => {
    expect(slotDiffersFromBaseline({})).toBe(false);
    expect(slotDiffersFromBaseline({ model: "  ", promptVariant: "" })).toBe(
      false,
    );
  });
  it("true when only an endpoint is chosen", () => {
    expect(slotDiffersFromBaseline({ endpointId: "endpoint-b" })).toBe(true);
  });
  it("false when the endpoint is blank-only", () => {
    expect(slotDiffersFromBaseline({ endpointId: "  " })).toBe(false);
  });
});

describe("isComparisonMeaningful", () => {
  it("requires at least one non-baseline slot that differs", () => {
    const baseline = createBaselineSlot();
    expect(isComparisonMeaningful([baseline])).toBe(false);
    expect(isComparisonMeaningful([baseline, createVariantSlot({})])).toBe(
      false,
    );
    expect(
      isComparisonMeaningful([baseline, createVariantSlot({ model: "m" })]),
    ).toBe(true);
  });

  it("ignores the baseline even if (impossibly) it had a config", () => {
    const fakeBaseline = {
      id: "baseline",
      config: { model: "m" },
      baseline: true,
    };
    expect(isComparisonMeaningful([fakeBaseline])).toBe(false);
  });
});

describe("isSlotComplete", () => {
  it("requires a model when a provider override is set", () => {
    expect(isSlotComplete({ provider: "sakana" })).toBe(false);
    expect(isSlotComplete({ provider: "sakana", model: "fugu" })).toBe(true);
  });
  it("is complete without provider regardless of model", () => {
    expect(isSlotComplete({})).toBe(true);
    expect(isSlotComplete({ model: "m" })).toBe(true);
    expect(isSlotComplete({ promptVariant: "x" })).toBe(true);
  });
  it("requires a model when only an endpoint is chosen", () => {
    expect(isSlotComplete({ endpointId: "endpoint-b" })).toBe(false);
    expect(isSlotComplete({ endpointId: "endpoint-b", model: "model-b" })).toBe(
      true,
    );
  });
  it("treats a blank-only endpoint as not chosen", () => {
    expect(isSlotComplete({ endpointId: "  " })).toBe(true);
  });
});

describe("canRunComparison", () => {
  const baseline = createBaselineSlot();
  it("false when no meaningful variant", () => {
    expect(canRunComparison([baseline, createVariantSlot({})])).toBe(false);
  });
  it("false when a variant has provider but no model", () => {
    expect(
      canRunComparison([baseline, createVariantSlot({ provider: "sakana" })]),
    ).toBe(false);
  });
  it("false when the only variant changes just the endpoint and has no model", () => {
    expect(
      canRunComparison([
        baseline,
        createVariantSlot({ endpointId: "endpoint-b" }),
      ]),
    ).toBe(false);
  });
  it("false when a variant changes only the endpoint and has no model", () => {
    expect(
      canRunComparison([
        baseline,
        createVariantSlot({ promptVariant: "x" }),
        createVariantSlot({ endpointId: "endpoint-b" }),
      ]),
    ).toBe(false);
  });
  it("true when the endpoint-only variant has a model", () => {
    expect(
      canRunComparison([
        baseline,
        createVariantSlot({ endpointId: "endpoint-b", model: "model-b" }),
      ]),
    ).toBe(true);
    expect(
      canRunComparison([
        baseline,
        createVariantSlot({ promptVariant: "x" }),
        createVariantSlot({ endpointId: "endpoint-b", model: "model-b" }),
      ]),
    ).toBe(true);
  });
  it("true when at least one complete, meaningful variant exists", () => {
    expect(
      canRunComparison([baseline, createVariantSlot({ model: "m" })]),
    ).toBe(true);
    expect(
      canRunComparison([
        baseline,
        createVariantSlot({ provider: "sakana", model: "fugu" }),
      ]),
    ).toBe(true);
  });
});

describe("resolveSlotApiVariant", () => {
  it("forces responses for sakana", () => {
    expect(resolveSlotApiVariant({ provider: "sakana" })).toBe("responses");
    expect(resolveSlotApiVariant({ provider: " sakana " })).toBe("responses");
  });
  it("leaves other providers to backend default (undefined)", () => {
    expect(resolveSlotApiVariant({ provider: "openai" })).toBeUndefined();
    expect(resolveSlotApiVariant({})).toBeUndefined();
  });
});
