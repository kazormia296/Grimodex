import { defaultMaxTokens } from "../chronicle-prompt-cache-diag/anthropicPayload.ts";
import { readModelPricing, usdOf } from "../identity-review-load/ledger.mjs";

export function checkModel(model) {
  if (
    typeof model !== "string" ||
    !/^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(model) ||
    model.length > 96 ||
    /^claude-sonnet-4-5(?:-|$)/u.test(model)
  )
    throw new Error("MODEL_UNAVAILABLE");
  return model;
}

function tokens(value, positive = false) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0))
    throw new Error("MISSING_TOKEN_COUNT");
  return value;
}

function pricingFor(model) {
  try {
    return readModelPricing(model);
  } catch {
    throw new Error("MODEL_PRICE_UNAVAILABLE");
  }
}

// The local launcher injects the Rust libtest driver. Tests inject synthetic Native responses.
export function anthropicTransport(key, invoke) {
  return {
    async resolve(name) {
      checkModel(name);
      pricingFor(name);
      const { models } = await invoke({ op: "models", model: name, key });
      const info = models.find((entry) => entry.id === name);
      if (!info) throw new Error("MODEL_UNAVAILABLE");
      // Native fallback models have no limits. Only a provider-reported upper bound is admissible.
      return {
        model: name,
        maxInput: tokens(info.contextLength, true),
        maxOutput: Math.min(
          tokens(info.maxCompletionTokens, true),
          defaultMaxTokens(name),
        ),
      };
    },
    async generate(model, payload, role) {
      const pricing = pricingFor(model);
      const { response, providerMs } = await invoke({
        op: "sample",
        key,
        model,
        role,
        ...payload,
      });
      const input =
        tokens(response.inputTokens) +
        tokens(response.cacheWriteTokens) +
        tokens(response.cacheReadTokens);
      const output = tokens(response.outputTokens);
      if (!Number.isSafeInteger(input)) throw new Error("MISSING_TOKEN_COUNT");
      const parts =
        response.stopReason === "end_turn" && Array.isArray(response.blocks)
          ? response.blocks.filter((part) => part?.type === "text")
          : [];
      const text = parts.every((part) => typeof part.content === "string")
        ? parts.map((part) => part.content).join("")
        : "";
      // Use the same per-model base rates as the product. The budget itself is in input tokens.
      const estimatedUsd = usdOf(pricing, {
        input_tokens: input,
        output_tokens: output,
      });
      return {
        text,
        input,
        output,
        providerMs: tokens(providerMs),
        estimatedUsd,
      };
    },
  };
}
