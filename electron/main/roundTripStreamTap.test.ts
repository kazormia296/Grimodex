import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  singleShotAgentBackend,
  streamShotBackend,
  type SingleShotRoundTrip,
} from "./mastraSingleShot.js";
import {
  createRoundTripStreamTap,
  mainRoundTripStreamTap,
  observeMainBackendEvent,
} from "./roundTripStreamTap.js";

const { windows } = vi.hoisted(() => ({
  windows: [] as {
    webContents: { send: ReturnType<typeof vi.fn> };
    isDestroyed: () => boolean;
  }[],
}));
vi.mock("electron", () => ({
  ipcMain: { on: vi.fn() },
  BrowserWindow: { getAllWindows: () => windows },
}));
const { registerEventBus } = await import("./events.js");

beforeEach(() => {
  windows.length = 0;
  mainRoundTripStreamTap.clear();
});

describe("round trip stream tap", () => {
  it("dispatches matching stream events in arrival order and keeps streams separate", () => {
    const tap = createRoundTripStreamTap();
    const first: string[] = [];
    const second: string[] = [];
    tap.register("first", ({ channel }) => first.push(channel));
    tap.register("second", ({ channel }) => second.push(channel));

    tap.handleBackendEvent("chat:stream-chunk", {
      streamId: "first",
      delta: "a",
    });
    tap.handleBackendEvent("inline-ai:stream-chunk", {
      streamId: "second",
      delta: "b",
    });
    tap.handleBackendEvent("chat:stream-chunk", {
      streamId: "first",
      delta: "c",
    });

    expect(first).toEqual(["chat:stream-chunk", "chat:stream-chunk"]);
    expect(second).toEqual(["inline-ai:stream-chunk"]);
    expect(tap.size()).toBe(2);
  });

  it.each(["chat", "inline-ai"] as const)(
    "cleans up %s on done and ignores later events",
    (kind) => {
      const tap = createRoundTripStreamTap();
      const received: string[] = [];
      tap.register("stream", ({ channel }) => received.push(channel));

      tap.handleBackendEvent(`${kind}:stream-chunk`, { streamId: "stream" });
      tap.handleBackendEvent(`${kind}:stream-done`, { streamId: "stream" });
      tap.handleBackendEvent(`${kind}:stream-chunk`, { streamId: "stream" });

      expect(received).toEqual([`${kind}:stream-chunk`, `${kind}:stream-done`]);
      expect(tap.size()).toBe(0);
    },
  );

  it.each(["chat", "inline-ai"] as const)("cleans up %s on error", (kind) => {
    const tap = createRoundTripStreamTap();
    tap.register("stream", () => undefined);
    tap.handleBackendEvent(`${kind}:stream-error`, { streamId: "stream" });
    expect(tap.size()).toBe(0);
  });

  it("cleans up a cancelled stream and ignores its events", () => {
    const tap = createRoundTripStreamTap();
    const received: unknown[] = [];
    tap.register("stream", (event) => received.push(event));
    tap.cancel("stream");
    tap.handleBackendEvent("chat:stream-chunk", { streamId: "stream" });
    expect(received).toEqual([]);
    expect(tap.size()).toBe(0);
  });

  it("clears all streams on workspace change", () => {
    const tap = createRoundTripStreamTap();
    const received: unknown[] = [];
    tap.register("first", (event) => received.push(event));
    tap.register("second", (event) => received.push(event));
    tap.clear();
    tap.handleBackendEvent("inline-ai:stream-chunk", { streamId: "first" });
    tap.handleBackendEvent("chat:stream-chunk", { streamId: "second" });
    expect(received).toEqual([]);
    expect(tap.size()).toBe(0);
  });

  it("returns an idempotent disposer and rejects duplicate active IDs", () => {
    const tap = createRoundTripStreamTap();
    const dispose = tap.register("stream", () => undefined);
    expect(() => tap.register("stream", () => undefined)).toThrow();
    dispose();
    dispose();
    expect(tap.size()).toBe(0);
  });

  it.each([false, true])(
    "門 %s で inline の事象を同じ順で窓に届け、開いた時だけ tap を使う",
    async (open) => {
      const send = vi.fn();
      windows.push({ isDestroyed: () => false, webContents: { send } });
      const streamId = "inline-1";
      const events = [
        ["inline-ai:stream-chunk", { streamId, delta: "a" }],
        ["inline-ai:stream-chunk", { streamId, delta: "b" }],
        ["inline-ai:stream-done", { streamId }],
      ] as const;
      let emit: (channel: string, payload: unknown) => void;
      const backend = {
        onEvent: (observer: typeof emit) => {
          emit = observer;
        },
        sendInlineAiStream: async () => {
          for (const [channel, payload] of events) {
            expect(mainRoundTripStreamTap.size()).toBe(open ? 1 : 0);
            emit(channel, payload);
          }
          expect(mainRoundTripStreamTap.size()).toBe(0);
        },
      } as unknown as NapiBackendLike;
      registerEventBus(backend, observeMainBackendEvent);
      const run = vi.fn<SingleShotRoundTrip>(({ request, send }) =>
        send(request, {}),
      );
      const routed = singleShotAgentBackend(backend, open, run);
      await routed.sendInlineAiStream!(
        { streamId, messages: [{ role: "user", content: "本文" }] },
        {},
        "fixture",
      );
      expect(run).toHaveBeenCalledTimes(open ? 1 : 0);
      expect(send.mock.calls.map((call) => call.slice(1, 3))).toEqual(events);
    },
  );

  it("Native の事象が observer を通って窓と tap に届く", async () => {
    const indexSource = fs.readFileSync(
      path.join(import.meta.dirname, "index.ts"),
      "utf8",
    );
    expect(indexSource).toMatch(
      /^\s*observeMainBackendEvent\(channel, payload\);$/m,
    );

    const window = {
      isDestroyed: () => false,
      webContents: { send: vi.fn() },
    };
    windows.push(window);
    let nativeObserver:
      | ((channel: string, payload: unknown) => void)
      | undefined;
    const native = vi.fn(async () => {
      nativeObserver?.("chat:stream-chunk", {
        streamId: "stream-1",
        delta: "a",
      });
      nativeObserver?.("chat:stream-done", { streamId: "stream-1" });
      nativeObserver?.("chat:stream-error", {
        streamId: "stream-1",
        message: "e",
      });
    });
    const backend = {
      sendChatMessageStream: native,
      onEvent: (observer: typeof nativeObserver) => {
        nativeObserver = observer;
      },
    } as unknown as NapiBackendLike;
    registerEventBus(backend, observeMainBackendEvent);

    const run = vi.fn(
      async (
        input: Parameters<
          NonNullable<Parameters<typeof streamShotBackend>[2]>
        >[0],
      ) => {
        await input.send(input.request, { signal: input.signal });
      },
    );
    const route = (open: boolean) => streamShotBackend(backend, open, run);
    const request = {
      streamId: "stream-1",
      messages: [{ role: "user", content: "hello" }],
    };
    const tapObserver = vi.spyOn(mainRoundTripStreamTap, "handleBackendEvent");

    await route(false).sendChatMessageStream(request, {}, "key");
    expect(native).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    expect(tapObserver.mock.calls).toEqual([
      ["chat:stream-chunk", { streamId: "stream-1", delta: "a" }],
      ["chat:stream-done", { streamId: "stream-1" }],
      ["chat:stream-error", { streamId: "stream-1", message: "e" }],
    ]);
    expect(
      window.webContents.send.mock.calls.map((call) => [call[1], call[2]]),
    ).toEqual([
      ["chat:stream-chunk", { streamId: "stream-1", delta: "a" }],
      ["chat:stream-done", { streamId: "stream-1" }],
      ["chat:stream-error", { streamId: "stream-1", message: "e" }],
    ]);
    window.webContents.send.mockClear();
    native.mockClear();
    tapObserver.mockClear();

    await route(true).sendChatMessageStream(request, {}, "key");
    expect(native).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(tapObserver.mock.calls).toEqual([
      ["chat:stream-chunk", { streamId: "stream-1", delta: "a" }],
      ["chat:stream-done", { streamId: "stream-1" }],
      ["chat:stream-error", { streamId: "stream-1", message: "e" }],
    ]);
    expect(
      window.webContents.send.mock.calls.map((call) => [call[1], call[2]]),
    ).toEqual([
      ["chat:stream-chunk", { streamId: "stream-1", delta: "a" }],
      ["chat:stream-done", { streamId: "stream-1" }],
      ["chat:stream-error", { streamId: "stream-1", message: "e" }],
    ]);
    expect(mainRoundTripStreamTap.size()).toBe(0);
  });
});
