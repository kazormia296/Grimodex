import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAsideBrokenAiSettings } from "./aiSettingsBroken.js";

describe("setAsideBrokenAiSettings", () => {
  let dir: string;
  let warn: ReturnType<typeof vi.spyOn>;
  const file = () => path.join(dir, "ai-settings.json");
  const copy = () => path.join(dir, "ai-settings.json.broken");
  const names = () => readdirSync(dir).sort();

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "gdx-ai-broken-"));
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("leaves a missing or readable file alone", () => {
    expect(setAsideBrokenAiSettings(dir)).toBe(false);
    writeFileSync(file(), '{"provider":"ollama"}');
    expect(setAsideBrokenAiSettings(dir)).toBe(false);
    expect(names()).toEqual(["ai-settings.json"]);
  });

  it("keeps only the first broken content and logs the file name alone", () => {
    const first = '{"provider":"ollama","ollamaEndpoint":"http://first';
    writeFileSync(file(), first);
    expect(setAsideBrokenAiSettings(dir)).toBe(true);
    writeFileSync(file(), "");
    expect(setAsideBrokenAiSettings(dir)).toBe(true);
    expect(readFileSync(copy(), "utf8")).toBe(first);
    expect(names()).toEqual(["ai-settings.json", "ai-settings.json.broken"]);
    expect(warn.mock.calls).toEqual([
      ["[grimodex-electron] kept ai-settings.json.broken"],
    ]);
  });

  it.each([
    '{"apiKey":"fixture-value","provider":"openai"',
    '{"openaiCompatible":{"api_key": "fixture-value"',
    '{"headers":{"Authorization":"fixture-value"',
    '{"clientSecret":"fixture-value"',
    '{"access_token":"fixture-value"',
    '{"note":"sk-fixture-value"',
    '{"note":"use sk-fixture-value here"',
    '{"\\u0061piKey":"fixture-value"',
  ])("does not copy a file that mixes in a key: %s", (content) => {
    writeFileSync(file(), content);
    expect(setAsideBrokenAiSettings(dir)).toBe(true);
    expect(names()).toEqual(["ai-settings.json"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("copies a file that only has model names like task-…", () => {
    writeFileSync(file(), '{"model":"task-fixture-value-long","provider":"o');
    expect(setAsideBrokenAiSettings(dir)).toBe(true);
    expect(names()).toContain("ai-settings.json.broken");
  });

  it("treats invalid UTF-8 as broken, since Native reads defaults for it", () => {
    const bytes = Buffer.from([
      0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
    ]);
    writeFileSync(file(), bytes);
    expect(setAsideBrokenAiSettings(dir)).toBe(true);
    expect(readFileSync(copy())).toEqual(bytes);
  });

  it("copies a file whose sampling only names stop tokens", () => {
    writeFileSync(file(), '{"aiNovelist":{"sampling":{"stoptokens":["a"');
    expect(setAsideBrokenAiSettings(dir)).toBe(true);
    expect(names()).toContain("ai-settings.json.broken");
  });

  it("still reports a broken file when the copy cannot be made", () => {
    writeFileSync(file(), "{");
    mkdirSync(copy());
    expect(setAsideBrokenAiSettings(dir)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});
