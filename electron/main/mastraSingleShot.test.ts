import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { singleShotBackend } from "./mastraSingleShot.js";

// 単発の 1 往復の差し込みは、main の生成時の引数だけで渡す。製品の入口・IPC・preload からは渡せない。
const HERE = import.meta.dirname;

describe("単発の 1 往復の差し込みは生成時の引数だけ", () => {
  it.each([
    "index.ts",
    "ipc.ts",
    "../preload/index.ts",
    "../shared/ipcContract.ts",
  ])("%s は singleShotRoundTrip を渡さない", (file) => {
    const text = fs.readFileSync(path.join(HERE, file), "utf8");
    if (file === "ipc.ts") {
      // ipc.ts は owner から受け取るだけ（渡す側ではない）。
      expect(text).toContain("mastraTurnOwner?.singleShotRoundTrip");
      // 受け取って渡す箇所は 1 つだけ（別の代入が増えたら落ちる）。
      expect(text.split("singleShotRoundTrip")).toHaveLength(2);
      return;
    }
    expect(text).not.toContain("singleShotRoundTrip");
  });
});

describe("単発の 1 往復は Native の引数を保つ", () => {
  it.each([
    [
      "段つき",
      { stage: "chronicle", messages: [{ role: "user", content: "段" }] },
    ],
    [
      "A/B",
      {
        messages: [{ role: "user", content: "比較" }],
        provider: "openai-compatible",
        apiVariant: "slot-variant",
        endpointId: "slot-endpoint",
      },
    ],
    ["要約", { messages: [{ role: "user", content: "要約" }], summary: true }],
  ])("%s の引数と応答を維持する", async (_family, args) => {
    const nativeResponse = JSON.stringify({ blocks: [{ text: "応答" }] });
    const settings = { provider: "fixture-provider" };
    const apiKey = "fixture-key";
    const direct = vi.fn(async () => nativeResponse);
    const wrapped = singleShotBackend(
      { sendChatMessage: direct } as unknown as NapiBackendLike,
      true,
      async (input) => input.send(input.request, { signal: input.signal }),
    );
    const result = await wrapped.sendChatMessage!(args, settings, apiKey);
    expect(direct).toHaveBeenCalledOnce();
    expect(direct).toHaveBeenCalledWith(args, settings, apiKey);
    expect(result).toBe(nativeResponse);
    expect(createHash("sha256").update(result).digest("hex")).toBe(
      createHash("sha256").update(nativeResponse).digest("hex"),
    );
  });
});
