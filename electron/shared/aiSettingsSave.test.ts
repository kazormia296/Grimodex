import { describe, expect, it, vi } from "vitest";
import { dispatchInvoke, type NapiBackendLike } from "./ipcContract.js";
import { guardAiSettingsSave } from "../main/keyStore.js";
import { sameAiSettingsValue } from "./aiSettingsRoute.js";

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
    thinkingEnabled: settings.thinkingEnabled ?? true,
    openaiCompatible: { customMaxContext: null, ...settings.openaiCompatible },
    openaiCompatibleEndpoints: settings.openaiCompatibleEndpoints.map(
      (endpoint) => ({
        customMaxOutput: null,
        enableStructuredTasks: false,
        ...endpoint,
      }),
    ),
    aiNovelist: { enableStructuredTasks: false, ...settings.aiNovelist },
  };
}

function setup(setAsideBroken?: () => boolean) {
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
    setAsideBroken,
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
  const endpoint = original.openaiCompatibleEndpoints[0];
  const other = { ...endpoint, id: "other" };
  const fusion = { enabled: true, analysisModels: ["a", "b"], judgeModel: "j" };
  const cli = {
    kind: "codex",
    binaryPath: "/bin/codex",
    model: "m",
    codexTransport: "app-server",
    codexAllowApprovals: true,
  };
  const edits: Array<[string, string, unknown, unknown]> = [
    [
      "adds legacy endpoint fields",
      "openaiCompatible",
      { baseUrl: "" },
      { baseUrl: "", customMaxContext: 4096, customMaxOutput: 200 },
    ],
    [
      "clears legacy endpoint fields",
      "openaiCompatible",
      {
        baseUrl: "https://one.example",
        customMaxContext: 4096,
        customMaxOutput: 200,
        enableStructuredTasks: true,
      },
      { baseUrl: "", customMaxContext: null, enableStructuredTasks: false },
    ],
    [
      "adds an endpoint",
      "openaiCompatibleEndpoints",
      [endpoint],
      [endpoint, other],
    ],
    [
      "deletes an endpoint",
      "openaiCompatibleEndpoints",
      [endpoint, other],
      [endpoint],
    ],
    [
      "reorders endpoints",
      "openaiCompatibleEndpoints",
      [endpoint, other],
      [other, endpoint],
    ],
    [
      "clears endpoint fields",
      "openaiCompatibleEndpoints",
      [
        {
          ...endpoint,
          label: "Label",
          apiVariant: "responses",
          customMaxContext: 4096,
          customMaxOutput: 200,
          enableStructuredTasks: true,
        },
      ],
      [
        {
          ...endpoint,
          baseUrl: "",
          apiVariant: null,
          customMaxContext: null,
          customMaxOutput: null,
          enableStructuredTasks: false,
        },
      ],
    ],
    ["clears the endpoint list", "openaiCompatibleEndpoints", [endpoint], []],
    ["adds CLI settings", "cli", null, cli],
    [
      "clears CLI fields",
      "cli",
      cli,
      {
        kind: "codex",
        binaryPath: "",
        model: "",
        codexTransport: null,
        codexAllowApprovals: false,
      },
    ],
    ["removes CLI settings", "cli", cli, null],
    [
      "adds a Fusion model",
      "fusion",
      fusion,
      { ...fusion, analysisModels: ["a", "b", "c"] },
    ],
    [
      "deletes a Fusion model",
      "fusion",
      fusion,
      { ...fusion, analysisModels: ["b"] },
    ],
    [
      "reorders Fusion models",
      "fusion",
      fusion,
      { ...fusion, analysisModels: ["b", "a"] },
    ],
    [
      "preserves an empty Fusion array element",
      "fusion",
      fusion,
      { ...fusion, analysisModels: ["a", "", "b"] },
    ],
    [
      "clears Fusion fields",
      "fusion",
      fusion,
      { enabled: false, analysisModels: [], judgeModel: "" },
    ],
    [
      "changes Novelist flags to false",
      "aiNovelist",
      { enableStructuredTasks: true, multilingualMode: true },
      { enableStructuredTasks: false, multilingualMode: false },
    ],
    [
      "adds an Ollama context length",
      "ollamaContextLengths",
      { a: 2048 },
      { a: 2048, b: 4096 },
    ],
    [
      "updates and removes Ollama context lengths",
      "ollamaContextLengths",
      { a: 2048, b: 4096 },
      { a: 8192 },
    ],
    [
      "clears all Ollama context lengths",
      "ollamaContextLengths",
      { a: 2048 },
      {},
    ],
    ["disables thinking from true", "thinkingEnabled", true, false],
    [
      "disables thinking from the Native default",
      "thinkingEnabled",
      undefined,
      false,
    ],
  ];
  it.each(edits)("%s", async (_label, field, previous, next) => {
    const { save, write } = setup();
    const before = { ...original, [field]: previous };
    expect((await save(before)).ok).toBe(true);
    const result = await save({ ...before, [field]: next }, before);
    expect(result.ok).toBe(true);
    expect(write.mock.lastCall?.[0]).toHaveProperty([field], next);
  });

  it.each([
    [undefined, []],
    [undefined, ""],
    [undefined, false],
    [undefined, {}],
    [{ stoptokens: ["a"] }, { stoptokens: ["a", ""] }],
    [{ stoptokens: ["a", ""] }, { stoptokens: ["a"] }],
    [{ stoptokens: ["a", "b"] }, { stoptokens: ["b", "a"] }],
    [{ nested: { value: false } }, { nested: { value: "" } }],
    [
      [null, "", false, [], {}],
      [null, "", false, {}, []],
    ],
  ])("persists a sampling change from %j to %j", async (previous, next) => {
    const { save, write } = setup();
    const before = { ...original, aiNovelist: { sampling: previous } };
    await save(before);
    const result = await save(
      { ...before, aiNovelist: { sampling: next } },
      before,
    );
    expect(result.ok).toBe(true);
    expect(write.mock.lastCall?.[0]).toHaveProperty(
      "aiNovelist.sampling",
      next,
    );
  });

  // 壊れた file は既定値として読まれる。重ね合わせると、画面が持つ値を失う。
  it("writes the screen's values as they are while the saved file is broken", async () => {
    const setAsideBroken = vi.fn(() => true);
    const { save, read, write } = setup(setAsideBroken);
    const before = { ...original, model: "shown-before" };
    const next = { ...before, ollamaEndpoint: "http://localhost:12000" };
    expect(await save(next, before)).toEqual({ ok: true, value: null });
    expect(setAsideBroken).toHaveBeenCalledOnce();
    expect(write.mock.lastCall?.[0]).toEqual(next);
    expect(read).not.toHaveBeenCalled();
  });

  it("does not look at the saved file for a toggle that never writes it", async () => {
    const setAsideBroken = vi.fn(() => true);
    const { save } = setup(setAsideBroken);
    await save({ modelInfoAutoUpdate: false }, original);
    expect(setAsideBroken).not.toHaveBeenCalled();
  });

  // Native は読み直しで、無い sampling を null で補う。中身の null は利用者の値。
  it("treats only a filled-in null sampling as missing", () => {
    expect(
      sameAiSettingsValue(
        { aiNovelist: { enableStructuredTasks: true } },
        { aiNovelist: { enableStructuredTasks: true, sampling: null } },
      ),
    ).toBe(true);
    expect(
      sameAiSettingsValue(
        { aiNovelist: { sampling: { a: null } } },
        { aiNovelist: { sampling: {} } },
      ),
    ).toBe(false);
  });

  it("preserves concurrent sampling when the submitted JSON only reorders keys", async () => {
    const { save, write } = setup();
    const before = {
      ...original,
      aiNovelist: { sampling: { a: false, b: "" } },
    };
    const current = { ...original, aiNovelist: { sampling: { a: true } } };
    await save(current);
    expect(
      (
        await save(
          { ...before, aiNovelist: { sampling: { b: "", a: false } } },
          before,
        )
      ).ok,
    ).toBe(true);
    expect(write.mock.lastCall?.[0]).toHaveProperty(
      "aiNovelist.sampling",
      current.aiNovelist.sampling,
    );
  });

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
