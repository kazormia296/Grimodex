import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AI_SETTINGS_FIELDS } from "../shared/aiSettingsRoute.js";
import { dispatchInvoke, type NapiBackendLike } from "../shared/ipcContract.js";
import { setAsideBrokenAiSettings } from "./aiSettingsBroken.js";
import { guardAiSettingsSave } from "./keyStore.js";

const addon = path.join(
  path.resolve(__dirname, "..", ".."),
  "electron",
  "native",
  "grimodex-node",
  "grimodex-node.node",
);
const require = createRequire(import.meta.url);
const { Backend } = require(addon) as {
  Backend: new (appData: string) => NapiBackendLike;
};

describe("AI settings writeback with Native", () => {
  it("writes the screen's values over a truncated file and keeps a copy of it", async () => {
    const appData = mkdtempSync(path.join(os.tmpdir(), "gdx-ai-broken-"));
    const file = path.join(appData, "ai-settings.json");
    const backend = guardAiSettingsSave(
      new Backend(appData),
      async () => {},
      () => setAsideBrokenAiSettings(appData),
    );
    const dispatch = (cmd: string, args = {}) =>
      dispatchInvoke(cmd, args, { backend, shell: {} });
    try {
      const initial = await dispatch("get_ai_settings");
      if (!initial.ok) throw new Error(initial.error);
      const shown = {
        ...(initial.value as Record<string, unknown>),
        ollamaEndpoint: "http://localhost:12001",
      };
      writeFileSync(file, '{"provider":"ollama","ollamaEnd');
      const next = { ...shown, thinkingEnabled: false };
      expect(
        await dispatch("save_ai_settings", { settings: next, before: shown }),
      ).toEqual({ ok: true, value: null });
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        ollamaEndpoint: "http://localhost:12001",
        thinkingEnabled: false,
      });
      expect(readFileSync(`${file}.broken`, "utf8")).toBe(
        '{"provider":"ollama","ollamaEnd',
      );
    } finally {
      rmSync(appData, { recursive: true, force: true });
    }
  });

  it("serializes consecutive sparse edits against Native's normalized snapshots", async () => {
    const appData = mkdtempSync(path.join(os.tmpdir(), "gdx-ai-writeback-"));
    const backend = new Backend(appData);
    const dispatch = (cmd: string, args = {}) =>
      dispatchInvoke(cmd, args, { backend, shell: {} });
    try {
      const initial = await dispatch("get_ai_settings");
      if (!initial.ok) throw new Error(initial.error);
      const before = initial.value as Record<string, unknown>;
      expect(
        Object.keys(before).filter(
          (key) => !Object.hasOwn(AI_SETTINGS_FIELDS, key),
        ),
      ).toEqual([]);

      const first = {
        ...before,
        openaiCompatible: { baseUrl: "http://localhost:1234/v1" },
        openaiCompatibleEndpoints: [
          { id: "ep", label: "", baseUrl: "http://localhost:1234/v1" },
        ],
        activeOpenaiCompatibleEndpointId: "ep",
      };
      const second = {
        ...first,
        openaiCompatible: { baseUrl: "http://localhost:1234/v1/test" },
        openaiCompatibleEndpoints: [
          { id: "ep", label: "", baseUrl: "http://localhost:1234/v1/test" },
        ],
      };
      const third = { ...second, ollamaEndpoint: "http://localhost:1143" };
      const fourth = { ...third, ollamaEndpoint: "http://localhost:11435" };
      const fifth = {
        ...fourth,
        cli: { kind: "claude", binaryPath: "/opt/claud" },
      };
      const sixth = {
        ...fifth,
        cli: { kind: "claude", binaryPath: "/opt/claude" },
      };

      const seventh = {
        ...sixth,
        aiNovelist: { sampling: { stoptokens: ["a", ""] } },
        fusion: { enabled: true, analysisModels: ["a", "b"] },
      };
      const eighth = {
        ...seventh,
        aiNovelist: { sampling: { stoptokens: ["a"] } },
        fusion: { ...seventh.fusion, analysisModels: ["b", "a"] },
      };
      const ninth = {
        ...eighth,
        aiNovelist: { sampling: { stoptokens: [] } },
        fusion: { enabled: false, analysisModels: [] },
      };
      const edits = [
        first,
        second,
        third,
        fourth,
        fifth,
        sixth,
        seventh,
        eighth,
        ninth,
      ];
      const results = await Promise.all(
        edits.map((settings, i) =>
          dispatch("save_ai_settings", {
            settings,
            before: i === 0 ? before : edits[i - 1],
          }),
        ),
      );
      for (const [index, result] of results.entries()) {
        expect(result).toMatchObject({ ok: true, value: edits[index] });
      }
      expect(await dispatch("get_ai_settings")).toEqual(results.at(-1));
    } finally {
      await backend.shutdownWorkspaceLifecycle?.();
      rmSync(appData, { recursive: true, force: true });
    }
  });
});
