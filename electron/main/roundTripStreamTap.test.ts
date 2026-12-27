import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { createRoundTripStreamTap } from "./roundTripStreamTap.js";

const root = path.resolve(import.meta.dirname, "../..");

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

  it("does not reference the module from product files", () => {
    const references: string[] = [];
    const moduleName = "roundTripStreamTap";
    function referencesTap(source: string): boolean {
      return (
        source.includes(moduleName) &&
        ts
          .preProcessFile(source, true, true)
          .importedFiles.some(({ fileName }) => fileName.includes(moduleName))
      );
    }
    function scan(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules" && entry.name !== "target")
            scan(file);
        } else if (
          /\.(?:ts|tsx|mts|cts)$/.test(file) &&
          !/\.(?:test|spec|stories)\.tsx?$|\.d\.ts$/.test(file) &&
          referencesTap(fs.readFileSync(file, "utf8"))
        ) {
          references.push(path.relative(root, file));
        }
      }
    }
    for (const dir of [
      "electron/main",
      "electron/shared",
      "electron/preload",
      "src",
    ])
      scan(path.join(root, dir));
    expect(references).toEqual([]);
  });
});
