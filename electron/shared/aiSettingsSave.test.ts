import { describe, expect, it, vi } from "vitest";
import { dispatchInvoke, type NapiBackendLike } from "./ipcContract.js";
import { guardAiSettingsSave } from "../main/keyStore.js";

const original = {
  provider: "openai-compatible",
  model: "model-a",
  ollamaEndpoint: "http://localhost:11434",
  thinkingEnabled: false,
  openaiCompatible: { baseUrl: "https://one.example/v1" },
  openaiCompatibleEndpoints: [
    { id: "endpoint", label: "", baseUrl: "https://one.example/v1" },
  ],
  activeOpenaiCompatibleEndpointId: "endpoint",
  openrouterProviderPin: null,
  aiNovelist: { sampling: { temperature: 0.5 }, multilingualMode: false },
  ollamaContextLengths: { old: 2048, keep: 4096 },
};

function nativeRead(settings: typeof original) {
  return {
    cli: null,
    fusion: null,
    modelApiVariant: null,
    ...settings,
    openaiCompatible: { ...settings.openaiCompatible, customMaxContext: null },
    openaiCompatibleEndpoints: settings.openaiCompatibleEndpoints.map(
      (endpoint) => ({
        ...endpoint,
        customMaxOutput: null,
        enableStructuredTasks: false,
      }),
    ),
    aiNovelist: { enableStructuredTasks: false, ...settings.aiNovelist },
  };
}

function setup() {
  let persisted = original;
  const read = vi.fn(async () => JSON.stringify(nativeRead(persisted)));
  const write = vi.fn(async (settings: typeof original) => {
    persisted = settings;
  });
  const migrate = vi.fn(async () => {});
  const backend = guardAiSettingsSave(
    {
      saveAiSettings: write,
      getAiSettings: read,
    } as unknown as NapiBackendLike,
    migrate,
  );
  const save = (settings: unknown, before?: unknown) =>
    dispatchInvoke(
      "save_ai_settings",
      { settings, before },
      { backend, shell: {} },
    );
  const before = nativeRead(original);
  return { save, before, read, write, migrate };
}

function atNewOrigin() {
  return {
    ...original,
    openaiCompatible: { baseUrl: "https://two.example/v1" },
    openaiCompatibleEndpoints: [
      { id: "endpoint", label: "", baseUrl: "https://two.example/v1" },
    ],
  };
}

describe("AI settings writeback through main dispatch", () => {
  it("serializes windows and rejects the whole conflicting mixed edit before migration", async () => {
    const { save, before, write, migrate } = setup();
    let release!: () => void;
    migrate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const first = save(atNewOrigin(), before);
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const mixed = save(
      { ...original, model: "model-b", thinkingEnabled: true },
      before,
    );
    release();

    expect(await first).toMatchObject({
      ok: true,
      value: nativeRead(atNewOrigin()),
    });
    expect(await mixed).toMatchObject({
      ok: false,
      error: "AI_SETTINGS_CONFLICT",
      errorInfo: { code: "AI_SETTINGS_CONFLICT" },
    });
    expect(write).toHaveBeenCalledOnce();
    expect(migrate).toHaveBeenCalledOnce();
  });

  it("layers independent edits onto current nested settings and keeps the newer origin", async () => {
    const { save, before } = setup();
    const newest = {
      ...atNewOrigin(),
      aiNovelist: {
        sampling: { temperature: 0.6 },
        multilingualMode: false,
        enableStructuredTasks: true,
      },
      ollamaContextLengths: { ...original.ollamaContextLengths, new: 8192 },
    };
    const staleEdit = {
      ...original,
      thinkingEnabled: true,
      aiNovelist: { ...original.aiNovelist, multilingualMode: true },
      ollamaContextLengths: { keep: 4096 },
    };
    const [first, second] = await Promise.all([
      save(newest, before),
      save(staleEdit, before),
    ]);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({
      ok: true,
      value: {
        ...nativeRead(newest),
        thinkingEnabled: true,
        aiNovelist: { ...newest.aiNovelist, multilingualMode: true },
        ollamaContextLengths: { keep: 4096, new: 8192 },
      },
    });
    expect(
      second.ok && (second.value as typeof original).ollamaContextLengths,
    ).not.toHaveProperty("old");
  });

  it("compares sparse submissions with normalized Native reads during consecutive saves", async () => {
    const { save, before } = setup();
    const first = atNewOrigin();
    const next = { ...first, model: "model-b" };
    const results = await Promise.all([save(first, before), save(next, first)]);
    expect(results).toEqual([
      { ok: true, value: nativeRead(first) },
      { ok: true, value: nativeRead(next) },
    ]);
  });

  it("keeps legacy and auto-update writes and advances the queue after a failure", async () => {
    const { save, before, read, write } = setup();
    write.mockRejectedValueOnce(new Error("save failed"));
    const results = await Promise.all([
      save(atNewOrigin(), before),
      save(original),
      save({ modelInfoAutoUpdate: false }, before),
    ]);
    expect(results).toEqual([
      { ok: false, error: "save failed" },
      { ok: true, value: null },
      { ok: true, value: null },
    ]);
    expect(read).toHaveBeenCalledOnce();
    expect(write).toHaveBeenLastCalledWith({ modelInfoAutoUpdate: false });
  });

  it.each([null, [], 123, new Date()])(
    "rejects a non-plain before before calling the backend",
    async (before) => {
      const { save, read, write, migrate } = setup();
      expect(await save(original, before)).toMatchObject({ ok: false });
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(migrate).not.toHaveBeenCalled();
    },
  );
});
