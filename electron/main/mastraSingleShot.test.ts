import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  streamShotBackend,
  type SingleShotRoundTrip,
} from "./mastraSingleShot.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import { mainRoundTripStreamTap } from "./roundTripStreamTap.js";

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
      expect(text).toContain("mastraTurnOwner?.singleShotRoundTrip");
      expect(text.split("singleShotRoundTrip")).toHaveLength(3);
      expect(text).toContain("streamShotBackend(");
      return;
    }
    expect(text).not.toContain("singleShotRoundTrip");
  });
});

describe("会話の逐次切替", () => {
  const request = {
    streamId: "stream-1",
    messages: [{ role: "user", content: "質問" }],
  };

  it.each([false, true])("門 %s で Native の引数を保つ", async (open) => {
    const native = vi.fn(
      async (_args: unknown, _settings: unknown, _apiKey: string) => undefined,
    );
    const abort = vi.fn(async () => true);
    const backend = {
      sendChatMessageStream: native,
      abortChatStream: abort,
    } as unknown as NapiBackendLike;
    const run = vi.fn(async (input: Parameters<SingleShotRoundTrip>[0]) => {
      expect(input.mode).toBe("stream");
      const response = await input.send(input.request, {
        signal: input.signal,
      });
      expect(response).toEqual({ blocks: [], stopReason: "end_turn" });
    });
    const routed = streamShotBackend(backend, open, run as never);

    await routed.sendChatMessageStream(request, { provider: "ollama" }, "key");
    expect(native).toHaveBeenCalledTimes(1);
    expect(native.mock.calls[0]?.[0]).toBe(request);
    expect(await routed.abortChatStream("stream-1")).toBe(true);
    expect(abort).toHaveBeenCalledExactlyOnceWith("stream-1");
    expect(run).toHaveBeenCalledTimes(open ? 1 : 0);
    expect(mainRoundTripStreamTap.size()).toBe(0);
  });

  it("逐次本文の余分な key を Native と逐次経路へ渡さない", async () => {
    const native = vi.fn(async () => undefined);
    const run = vi.fn();
    const routed = streamShotBackend(
      { sendChatMessageStream: native } as unknown as NapiBackendLike,
      true,
      run as never,
    );

    await expect(
      routed.sendChatMessageStream(
        {
          streamId: "stream-1",
          messages: [{ role: "user", content: "質問", parts: [] }],
        },
        {},
        "key",
      ),
    ).rejects.toThrow("invalid messages for send_chat_message_stream");
    expect(run).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  });
});
