import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mastraStartSystemWire } from "./mastraStartSystemWire";

/**
 * 提供元ごとの送る中身の golden（electron/main/mastra/__fixtures__/reference-row-system）。
 * ここでは、現行の行（current）から Mastra の経路（adapter）を作った結果が golden と同じことを確かめる。
 * Rust の試験（mastra_wire_parity_tests.rs）は、同じ file から、送信直前の body の system の文字を比べる。
 */
const goldenDir = new URL(
  "../../../electron/main/mastra/__fixtures__/reference-row-system/",
  import.meta.url,
);

describe("前の会話の行の送り方（golden）", () => {
  const files = readdirSync(goldenDir).filter((name) => name.endsWith(".json"));
  it("golden が 1 つ以上ある", () => {
    expect(files.length).toBeGreaterThan(0);
  });
  for (const file of files) {
    it(file, () => {
      const doc = JSON.parse(readFileSync(new URL(file, goldenDir), "utf8"));
      const wire = mastraStartSystemWire({
        route: {
          provider: doc.provider,
          model: doc.model,
          apiVariant: doc.apiVariant,
        },
        messages: doc.current.messages,
        systemCacheSegments: doc.current.systemCacheSegments,
        systemVolatileTail: doc.current.systemVolatileTail,
        fallbackSystem: "",
      });
      expect(wire.messages).toEqual(doc.adapter.messages);
      expect(wire.systemVolatileTail).toEqual(doc.adapter.systemVolatileTail);
    });
  }
});
