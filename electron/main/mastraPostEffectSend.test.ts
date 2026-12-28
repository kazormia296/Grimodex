import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { postEffectSend } from "./mastraPostEffectSend.js";

it("校閲の送信は固定した宛先と鍵を Native だけに渡す", async () => {
  const args = {
    messages: [
      { role: "system", content: "review" },
      { role: "user", content: "scene" },
    ],
    callerIdentity: { senderId: 1 },
  };
  const settings = { provider: "ollama" };
  const response = { blocks: [{ type: "text", text: "ok" }] };
  const native = vi.fn(async () => JSON.stringify(response));
  const send = postEffectSend(
    { sendPostEffectRequest: native },
    "owner",
    "scene",
    settings,
    "fixture-key",
  );
  await expect(send(args)).resolves.toEqual(response);
  expect(native).toHaveBeenCalledExactlyOnceWith(
    "owner",
    "scene",
    args,
    settings,
    "fixture-key",
  );
  expect(JSON.stringify({ args, settings, response })).not.toContain(
    "fixture-key",
  );
  const source = readFileSync(
    new URL("./mastraPostEffectSend.ts", import.meta.url),
    "utf8",
  );
  expect(source).not.toMatch(/fetch|console|logger|audit/i);
});

it("Native の拒否を再試行しない", async () => {
  const native = vi.fn().mockRejectedValue(new Error("audit_rejected"));
  const send = postEffectSend(
    { sendPostEffectRequest: native },
    "owner",
    "scene",
    {},
    "",
  );
  await expect(send({})).rejects.toThrow("audit_rejected");
  expect(native).toHaveBeenCalledOnce();
});
