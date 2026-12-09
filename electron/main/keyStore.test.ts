/**
 * keyStore（safeStorage ベースの API キー保管）の単体テスト（Phase 3 バッチ3a）。
 * node 環境。safeStorage は fake を注入して暗号化/永続化・fallback・削除の対称性を検証する。
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchInvoke, type NapiBackendLike } from "../shared/ipcContract.js";
import {
  buildKeyStoreShellHandlers,
  createKeyStore,
  guardAiSettingsSave,
  readKeyStoreAiSettings,
  type SafeStorageLike,
} from "./keyStore.js";

/** 可逆な fake safeStorage（"enc:" プレフィックスの平文格納）。available は可変。 */
function fakeStorage(
  available = true,
  backend: ReturnType<
    SafeStorageLike["getSelectedStorageBackend"]
  > = "gnome_libsecret",
): SafeStorageLike & { available: boolean; backend: string } {
  return {
    available,
    backend,
    isEncryptionAvailable() {
      return this.available;
    },
    getSelectedStorageBackend() {
      return this.backend as ReturnType<
        SafeStorageLike["getSelectedStorageBackend"]
      >;
    },
    encryptString(plain: string) {
      return Buffer.from(`enc:${plain}`, "utf8");
    },
    decryptString(buf: Buffer) {
      const s = buf.toString("utf8");
      if (!s.startsWith("enc:")) throw new Error("bad ciphertext");
      return s.slice(4);
    },
  };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "grimodex-keystore-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("createKeyStore", () => {
  it("save → has(true) → resolve でキーを解決する", () => {
    const ks = createKeyStore(dir, fakeStorage());
    expect(ks.hasApiKey("openai", null)).toBe(false);
    ks.saveApiKey("openai", null, "sk-openai");
    expect(ks.hasApiKey("openai", null)).toBe(true);
    const settings = { provider: "openai" };
    expect(ks.resolveApiKeyForRequest(settings, undefined, undefined)).toBe(
      "sk-openai",
    );
  });

  it("暗号文は ai-keys.json に nested で永続化され、別インスタンスから読める", () => {
    createKeyStore(dir, fakeStorage()).saveApiKey("anthropic", null, "sk-a");
    const file = path.join(dir, "ai-keys.json");
    expect(existsSync(file)).toBe(true);
    const stored = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      Record<string, string>
    >;
    // service / account 命名で格納（Tauri 互換）。平文ではない。
    expect(stored["grimodex-anthropic"]["grimodex-user"]).toBe(
      Buffer.from("enc:sk-a", "utf8").toString("base64"),
    );
    // 新インスタンス（ファイル正本）で読める。
    const ks2 = createKeyStore(dir, fakeStorage());
    expect(ks2.hasApiKey("anthropic", null)).toBe(true);
  });

  it("OpenAI 互換の endpoint 別キーは独立、未設定は空文字（任意）", () => {
    const ks = createKeyStore(dir, fakeStorage());
    const settings = compatibleSettings([
      { id: "ep1", baseUrl: ORIGINAL_URL },
      { id: "ep2", baseUrl: ORIGINAL_URL },
    ]);
    ks.saveApiKey(COMPAT, "ep1", "sk-ep1", settings);
    expect(ks.resolveApiKeyForRequest(settings, undefined, undefined)).toBe(
      "sk-ep1",
    );
    expect(ks.resolveApiKeyForRequest(settings, undefined, "ep2")).toBe("");
  });

  it("必須プロバイダのキー未設定は resolve が throw する", () => {
    const ks = createKeyStore(dir, fakeStorage());
    expect(() =>
      ks.resolveApiKeyForRequest(
        { provider: "anthropic" },
        undefined,
        undefined,
      ),
    ).toThrow("No API key configured for anthropic");
  });

  it("モデル一覧用optional lookupは未設定をnull、設定済みを平文で返す", () => {
    const ks = createKeyStore(dir, fakeStorage()) as ReturnType<
      typeof createKeyStore
    > & {
      getApiKeyForRequest(
        settings: { provider: string },
        provider: unknown,
        endpointId: unknown,
      ): string | null;
    };
    expect(
      ks.getApiKeyForRequest({ provider: "openai" }, "openai", null),
    ).toBeNull();
    ks.saveApiKey("openai", null, "sk-optional");
    expect(ks.getApiKeyForRequest({ provider: "openai" }, "openai", null)).toBe(
      "sk-optional",
    );
  });

  it("暗号化が利用不可なら save は明示エラー", () => {
    const ks = createKeyStore(dir, fakeStorage(false));
    expect(() => ks.saveApiKey("openai", null, "sk")).toThrow(
      /セキュアストレージが利用できない/,
    );
  });

  it("Linux の basic_text / unknown backend ではキーを保存しない", () => {
    for (const backend of ["basic_text", "unknown"] as const) {
      const ks = createKeyStore(dir, fakeStorage(true, backend), "linux");
      expect(() => ks.saveApiKey("openai", null, "sk")).toThrow(
        /安全な OS パスワードストア/,
      );
    }
  });

  it("復号失敗は伝播し、legacy キーへ無言フォールバックしない", () => {
    const storage = fakeStorage();
    const ks = createKeyStore(dir, storage);
    writeLegacyKeys({ "grimodex-user": "sk-legacy" });
    ks.saveApiKey(COMPAT, "default", "sk-primary", defaultSettings());
    storage.decryptString = () => {
      throw new Error("decrypt failed");
    };
    expect(() =>
      ks.resolveApiKeyForRequest(defaultSettings(), undefined, undefined),
    ).toThrow("保存済み API キーを復号できません");
  });

  it("破損ファイルへの save は失敗し、元ファイルを上書きしない", () => {
    const file = path.join(dir, "ai-keys.json");
    const corrupt = '{"grimodex-openai":';
    writeFileSync(file, corrupt, "utf8");
    const ks = createKeyStore(dir, fakeStorage());
    expect(() => ks.saveApiKey("anthropic", null, "sk-new")).toThrow(
      /API キーストアが破損/,
    );
    expect(readFileSync(file, "utf8")).toBe(corrupt);
  });

  it("nested schema が不正なファイルも空ストア扱いにしない", () => {
    const file = path.join(dir, "ai-keys.json");
    const malformed = JSON.stringify({ "grimodex-openai": "not-a-bucket" });
    writeFileSync(file, malformed, "utf8");
    const ks = createKeyStore(dir, fakeStorage());
    expect(() => ks.hasApiKey("openai", null)).toThrow(/形式が不正/);
    expect(readFileSync(file, "utf8")).toBe(malformed);
  });

  it("legacy keys are encrypted, verified, and persisted in one batch", () => {
    const ks = createKeyStore(dir, fakeStorage());
    expect(
      ks.importLegacyApiKeys([
        { provider: "openai", endpointId: null, key: "sk-openai" },
        {
          provider: "openai-compatible",
          endpointId: "endpoint-a",
          key: "sk-endpoint",
        },
      ]),
    ).toEqual({ imported: 2, skippedExisting: 0 });

    const stored = JSON.parse(
      readFileSync(path.join(dir, "ai-keys.json"), "utf8"),
    ) as Record<string, Record<string, string>>;
    expect(stored["grimodex-openai"]["grimodex-user"]).toBe(
      Buffer.from("enc:sk-openai").toString("base64"),
    );
    expect(stored["grimodex-openai-compatible"]["endpoint-a"]).toBe(
      Buffer.from("enc:sk-endpoint").toString("base64"),
    );
    expect(JSON.stringify(stored)).not.toContain("sk-openai");
  });

  it("existing safeStorage values win, including the default legacy fallback", async () => {
    const ks = createKeyStore(dir, fakeStorage());
    writeLegacyKeys({ "grimodex-user": "safe-legacy" });
    ks.saveApiKey("openai", null, "safe-existing");

    expect(
      ks.importLegacyApiKeys([
        { provider: "openai", endpointId: null, key: "old-openai" },
        {
          provider: "openai-compatible",
          endpointId: "default",
          key: "old-compatible",
        },
      ]),
    ).toEqual({ imported: 0, skippedExisting: 2 });
    await ks.migrateOpenaiCompatibleKeys(async () => defaultSettings());
    expect(
      ks.resolveApiKeyForRequest({ provider: "openai" }, undefined, undefined),
    ).toBe("safe-existing");
    expect(
      ks.resolveApiKeyForRequest(defaultSettings(), undefined, undefined),
    ).toBe("safe-legacy");
  });

  it("preserves a default-specific key when the same migration batch also has the legacy fallback", async () => {
    const ks = createKeyStore(dir, fakeStorage());

    expect(
      ks.importLegacyApiKeys([
        {
          provider: "openai-compatible",
          endpointId: null,
          key: "legacy-old",
        },
        {
          provider: "openai-compatible",
          endpointId: "default",
          key: "default-new",
        },
      ]),
    ).toEqual({ imported: 2, skippedExisting: 0 });
    await ks.migrateOpenaiCompatibleKeys(async () => defaultSettings());
    expect(
      ks.resolveApiKeyForRequest(defaultSettings(), undefined, undefined),
    ).toBe("default-new");
  });

  it("batch encryption failure leaves no partially migrated key file", () => {
    const storage = fakeStorage();
    let calls = 0;
    storage.encryptString = (plain) => {
      calls += 1;
      if (calls === 2) throw new Error("encryption failed");
      return Buffer.from(`enc:${plain}`);
    };
    const ks = createKeyStore(dir, storage);

    expect(() =>
      ks.importLegacyApiKeys([
        { provider: "openai", endpointId: null, key: "first" },
        { provider: "anthropic", endpointId: null, key: "second" },
      ]),
    ).toThrow("encryption failed");
    expect(existsSync(path.join(dir, "ai-keys.json"))).toBe(false);
  });

  it("verification mismatch fails closed before persistence", () => {
    const storage = fakeStorage();
    storage.decryptString = () => "wrong-key";
    const ks = createKeyStore(dir, storage);
    expect(() =>
      ks.importLegacyApiKeys([
        { provider: "openai", endpointId: null, key: "expected" },
      ]),
    ).toThrow(/verification mismatch/);
    expect(existsSync(path.join(dir, "ai-keys.json"))).toBe(false);
  });
});

describe("buildKeyStoreShellHandlers", () => {
  it("has/save/delete を keyStore へ委譲する", async () => {
    const ks = createKeyStore(dir, fakeStorage());
    const handlers = buildKeyStoreShellHandlers(ks, async () => ({}));
    expect(await handlers.save_api_key({ provider: "openai", key: "sk" })).toBe(
      null,
    );
    expect(await handlers.has_api_key({ provider: "openai" })).toBe(true);
    expect(await handlers.delete_api_key({ provider: "openai" })).toBe(null);
    expect(await handlers.has_api_key({ provider: "openai" })).toBe(false);
  });

  it("必須文字列と endpointId の型違いを空文字/null に丸めず reject する", async () => {
    const handlers = buildKeyStoreShellHandlers(
      createKeyStore(dir, fakeStorage()),
      async () => ({}),
    );
    await expect(
      handlers.save_api_key({ provider: "openai", key: 123 }),
    ).rejects.toThrow(/`key`.*expected a string/);
    await expect(
      handlers.delete_api_key({ provider: "openai", endpointId: 42 }),
    ).rejects.toThrow(/`endpointId`.*expected a string or null/);
    await expect(handlers.has_api_key({})).rejects.toThrow(
      /`provider`.*expected a string/,
    );
  });
});

const COMPAT = "openai-compatible";
const ORIGINAL_URL = "https://trusted.example/v1";
const CHANGED_URL = "https://changed.example/v1";
const LEGACY_SERVICE = "grimodex-openai-compatible";
const MIGRATION_SERVICE = "grimodex-openai-compatible:origin-migration";

function compatibleSettings(
  openaiCompatibleEndpoints: { id: string; baseUrl: string }[],
) {
  return {
    provider: COMPAT,
    openaiCompatibleEndpoints,
    activeOpenaiCompatibleEndpointId: openaiCompatibleEndpoints[0]?.id,
  };
}

function defaultSettings(baseUrl = ORIGINAL_URL) {
  return compatibleSettings([{ id: "default", baseUrl }]);
}

function readKeyFile(): Record<string, Record<string, string>> {
  return JSON.parse(readFileSync(path.join(dir, "ai-keys.json"), "utf8"));
}

function writeLegacyKeys(keys: Record<string, string>) {
  const file = path.join(dir, "ai-keys.json");
  const existing = existsSync(file) ? readKeyFile() : {};
  writeFileSync(
    file,
    JSON.stringify({
      ...existing,
      [LEGACY_SERVICE]: Object.fromEntries(
        Object.entries(keys).map(([account, key]) => [
          account,
          fakeStorage().encryptString(key).toString("base64"),
        ]),
      ),
    }),
  );
}

function nativeSettings(initialSettings = defaultSettings()) {
  let settings: unknown = initialSettings;
  const native = {
    getAiSettings: vi.fn(async () => JSON.stringify(settings)),
    saveAiSettings: vi.fn(async (next: unknown) => {
      settings = next;
    }),
    sendChatMessage: vi.fn(async () => "[]"),
    sendChatMessageStream: vi.fn(async () => undefined),
    sendInlineAiStream: vi.fn(async () => undefined),
    sendAgentMessage: vi.fn(async () => "[]"),
    listAiModels: vi.fn(async () => "[]"),
    testAiConnection: vi.fn(async () => true),
  };
  const backend = native as unknown as NapiBackendLike;
  const readSettings = readKeyStoreAiSettings(backend);
  const secrets = createKeyStore(dir, fakeStorage());
  const migrate = () => secrets.migrateOpenaiCompatibleKeys(readSettings);
  const shell = buildKeyStoreShellHandlers(secrets, readSettings);
  const guarded = guardAiSettingsSave(backend, migrate);
  const deps = { backend: guarded, shell, secrets };
  const saveSettings = (next: unknown) =>
    dispatchInvoke("save_ai_settings", { settings: next }, deps);
  return { native, secrets, shell, deps, migrate, saveSettings };
}

describe("OpenAI 互換キーの origin 結び付け", () => {
  it("保存時の接続先を同じ列で照合し、古い画面・省略・削除済みを拒む", async () => {
    const h = nativeSettings();
    const args = { provider: COMPAT, endpointId: "default" };
    const saveKey = (expectedOrigin?: string, key = "fake-stored-key") =>
      dispatchInvoke("save_api_key", { ...args, expectedOrigin, key }, h.deps);
    expect((await saveKey(ORIGINAL_URL)).ok).toBe(true);
    expect((await h.saveSettings(defaultSettings(CHANGED_URL))).ok).toBe(true);
    expect((await saveKey(CHANGED_URL)).ok).toBe(true);
    const saved = readKeyFile();
    const refusal = {
      ok: false,
      error: "AI_KEY_DESTINATION_CHANGED",
      errorInfo: { code: "AI_KEY_DESTINATION_CHANGED" },
    };
    expect(await saveKey(ORIGINAL_URL, "fake-rejected-key")).toMatchObject(
      refusal,
    );
    expect(await saveKey()).toMatchObject(refusal);
    expect(await saveKey("file:///fake")).toMatchObject(refusal);
    expect(JSON.stringify(readKeyFile()) === JSON.stringify(saved)).toBe(true);
    expect((await saveKey(CHANGED_URL)).ok).toBe(true);
    const deletion = h.saveSettings(compatibleSettings([]));
    const staleKey = saveKey(CHANGED_URL);
    expect((await deletion).ok).toBe(true);
    expect(await staleKey).toMatchObject(refusal);
  });

  it.each([
    ["host", CHANGED_URL],
    ["scheme", "http://trusted.example/v1"],
    ["port", "https://trusted.example:8443/v1"],
  ])("%s が変わるとキーを引けず、元に戻すと引ける", async (_part, url) => {
    const h = nativeSettings();
    const args = { provider: COMPAT, endpointId: "default" };
    await h.shell.save_api_key({
      ...args,
      expectedOrigin: ORIGINAL_URL,
      key: "fake-origin-key",
    });
    expect(await h.saveSettings(defaultSettings(url))).toEqual({
      ok: true,
      value: null,
    });
    expect(
      h.secrets.resolveApiKeyForRequest(
        defaultSettings(url),
        COMPAT,
        "default",
      ),
    ).toBe("");
    expect(
      h.secrets.getApiKeyForRequest(defaultSettings(url), COMPAT, "default"),
    ).toBeNull();
    expect(await h.shell.has_api_key(args)).toBe(false);
    await h.saveSettings(defaultSettings());
    expect(
      h.secrets.getApiKeyForRequest(defaultSettings(), COMPAT, "default"),
    ).toBe("fake-origin-key");
    expect(await h.shell.has_api_key(args)).toBe(true);
  });

  it("path、host の大文字、既定ポートの表記が変わっても同じ origin で引ける", async () => {
    const h = nativeSettings();
    const args = { provider: COMPAT, endpointId: "default" };
    await h.shell.save_api_key({
      ...args,
      expectedOrigin: ORIGINAL_URL,
      key: "fake-same-origin",
    });
    const changedPath = defaultSettings(
      "HTTPS://TRUSTED.EXAMPLE:443/other/path",
    );
    await h.saveSettings(changedPath);
    expect(
      h.secrets.resolveApiKeyForRequest(changedPath, COMPAT, "default"),
    ).toBe("fake-same-origin");
    expect(await h.shell.has_api_key(args)).toBe(true);
  });

  it("IPC の追加引数を無視し、保存・照会とも Native の設定を使う", async () => {
    const h = nativeSettings();
    const args = { provider: COMPAT, endpointId: "default" };
    await h.shell.save_api_key({
      ...args,
      expectedOrigin: ORIGINAL_URL,
      key: "fake-snapshot-key",
      origin: CHANGED_URL,
      baseUrl: CHANGED_URL,
      url: CHANGED_URL,
    });
    expect(await h.shell.has_api_key(args)).toBe(true);
    await h.saveSettings(defaultSettings(CHANGED_URL));
    expect(
      await h.shell.has_api_key({
        ...args,
        origin: ORIGINAL_URL,
        baseUrl: ORIGINAL_URL,
        url: ORIGINAL_URL,
      }),
    ).toBe(false);
    await h.shell.delete_api_key({
      ...args,
      origin: CHANGED_URL,
      baseUrl: CHANGED_URL,
      url: CHANGED_URL,
    });
    await h.saveSettings(defaultSettings());
    expect(await h.shell.has_api_key(args)).toBe(false);
  });

  it("区切り文字、引用符、__proto__ を含む ID と origin の組を区別する", async () => {
    const firstId = 'a|https://trusted.example,"__proto__"';
    const secondId = "__proto__";
    const settings = compatibleSettings([
      { id: firstId, baseUrl: ORIGINAL_URL },
      { id: secondId, baseUrl: CHANGED_URL },
    ]);
    const h = nativeSettings(settings);
    await h.shell.save_api_key({
      provider: COMPAT,
      endpointId: firstId,
      expectedOrigin: ORIGINAL_URL,
      key: "fake-a",
    });
    expect(
      h.secrets.getApiKeyForRequest(settings, COMPAT, secondId),
    ).toBeNull();
    await h.shell.save_api_key({
      provider: COMPAT,
      endpointId: secondId,
      expectedOrigin: CHANGED_URL,
      key: "fake-b",
    });
    expect(h.secrets.getApiKeyForRequest(settings, COMPAT, firstId)).toBe(
      "fake-a",
    );
    expect(h.secrets.getApiKeyForRequest(settings, COMPAT, secondId)).toBe(
      "fake-b",
    );
    const swapped = compatibleSettings([
      { id: firstId, baseUrl: CHANGED_URL },
      { id: secondId, baseUrl: ORIGINAL_URL },
    ]);
    expect(h.secrets.getApiKeyForRequest(swapped, COMPAT, firstId)).toBeNull();
    expect(h.secrets.getApiKeyForRequest(swapped, COMPAT, secondId)).toBeNull();
  });

  it.each(["", "not-a-url", "ftp://trusted.example", "missing"])(
    "origin が得られない設定で保存を拒否する (%s)",
    async (baseUrl) => {
      const settings =
        baseUrl === "missing"
          ? compatibleSettings([])
          : defaultSettings(baseUrl);
      const h = nativeSettings(settings);
      const args = { provider: COMPAT, endpointId: "default" };
      await expect(
        h.shell.save_api_key({
          ...args,
          expectedOrigin: ORIGINAL_URL,
          key: "fake-invalid",
        }),
      ).rejects.toThrow("AI_KEY_DESTINATION_CHANGED");
      expect(await h.shell.has_api_key(args)).toBe(false);
      expect(
        h.secrets.resolveApiKeyForRequest(settings, COMPAT, "default"),
      ).toBe("");
      expect(
        h.secrets.getApiKeyForRequest(settings, COMPAT, "default"),
      ).toBeNull();
    },
  );

  it("削除は選んだ ID の全 origin と旧 account に適用される", async () => {
    const settings = (baseUrl: string) =>
      compatibleSettings([
        { id: "default", baseUrl },
        { id: "other", baseUrl: ORIGINAL_URL },
      ]);
    const h = nativeSettings(settings(ORIGINAL_URL));
    const args = { provider: COMPAT, endpointId: "default" };
    await h.shell.save_api_key({
      ...args,
      expectedOrigin: ORIGINAL_URL,
      key: "fake-first",
    });
    await h.shell.save_api_key({
      ...args,
      endpointId: "other",
      expectedOrigin: ORIGINAL_URL,
      key: "fake-other",
    });
    await h.saveSettings(settings(CHANGED_URL));
    await h.shell.save_api_key({
      ...args,
      expectedOrigin: CHANGED_URL,
      key: "fake-second",
    });
    writeLegacyKeys({
      default: "fake-old",
      "grimodex-user": "fake-older",
      other: "fake-other-old",
    });
    await h.shell.delete_api_key(args);
    expect(
      h.secrets.getApiKeyForRequest(settings(ORIGINAL_URL), COMPAT, "default"),
    ).toBeNull();
    expect(
      h.secrets.getApiKeyForRequest(settings(CHANGED_URL), COMPAT, "default"),
    ).toBeNull();
    expect(
      h.secrets.getApiKeyForRequest(settings(ORIGINAL_URL), COMPAT, "other"),
    ).toBe("fake-other");
    expect(Object.keys(readKeyFile()[LEGACY_SERVICE])).toEqual(["other"]);
  });

  it.each([
    ["send_chat_message", "sendChatMessage"],
    ["send_chat_message_stream", "sendChatMessageStream"],
    ["send_inline_ai_stream", "sendInlineAiStream"],
    ["send_agent_message", "sendAgentMessage"],
    ["list_ai_models", "listAiModels"],
    ["test_ai_connection", "testAiConnection"],
  ] as const)(
    "%s は origin 変更後に空のキーを Native に渡す",
    async (cmd, method) => {
      const h = nativeSettings();
      const args = { provider: COMPAT, endpointId: "default" };
      const request = {
        ...args,
        model: "fake-model",
        messages: [],
        tools: [],
        streamId: "execution-1",
        auditContext: {
          expectedWorkspacePath: dir,
          projectId: null,
          operationId: "operation-1",
          executionId: "execution-1",
          parentExecutionId: null,
          pathId: "test",
        },
        origin: ORIGINAL_URL,
        baseUrl: ORIGINAL_URL,
        url: ORIGINAL_URL,
      };
      await h.shell.save_api_key({
        ...args,
        expectedOrigin: ORIGINAL_URL,
        key: "fake-for-native",
      });
      expect(await dispatchInvoke(cmd, request, h.deps)).toMatchObject({
        ok: true,
      });
      expect(h.native[method]).toHaveBeenLastCalledWith(
        request,
        defaultSettings(),
        "fake-for-native",
      );
      const changed = defaultSettings(CHANGED_URL);
      await h.saveSettings(changed);
      h.native.getAiSettings.mockClear();
      expect(await dispatchInvoke(cmd, request, h.deps)).toMatchObject({
        ok: true,
      });
      expect(h.native[method]).toHaveBeenLastCalledWith(request, changed, "");
      expect(h.native.getAiSettings).toHaveBeenCalledOnce();
    },
  );
});

describe("OpenAI 互換の旧キー移行", () => {
  it("保存済みの有効 origin に一度だけ移し、存在しない ID と無効な origin の旧キーを消す", async () => {
    const initial = compatibleSettings([
      { id: "__proto__", baseUrl: ORIGINAL_URL },
      { id: "invalid", baseUrl: "file:///tmp/example" },
    ]);
    const h = nativeSettings(initial);
    writeLegacyKeys(
      Object.fromEntries([
        ["__proto__", "fake-legacy"],
        ["missing", "fake-missing"],
        ["invalid", "fake-invalid"],
      ]),
    );
    expect(
      h.secrets.getApiKeyForRequest(initial, COMPAT, "__proto__"),
    ).toBeNull();
    await h.migrate();
    expect(h.secrets.getApiKeyForRequest(initial, COMPAT, "__proto__")).toBe(
      "fake-legacy",
    );
    expect(readKeyFile()[LEGACY_SERVICE]).toBeUndefined();
    expect(readKeyFile()[MIGRATION_SERVICE].version).toBe("1");
    const changed = compatibleSettings([
      { id: "__proto__", baseUrl: CHANGED_URL },
    ]);
    await h.saveSettings(changed);
    writeLegacyKeys(Object.fromEntries([["__proto__", "fake-after-marker"]]));
    const reopened = createKeyStore(dir, fakeStorage());
    const reread = vi.fn(async () => changed);
    await reopened.migrateOpenaiCompatibleKeys(reread);
    expect(reread).not.toHaveBeenCalled();
    expect(
      reopened.getApiKeyForRequest(changed, COMPAT, "__proto__"),
    ).toBeNull();
    expect(reopened.getApiKeyForRequest(initial, COMPAT, "__proto__")).toBe(
      "fake-legacy",
    );
  });

  it("Native が既定値を返すと互換の旧キーだけをすべて削除し、印を保存する", async () => {
    const h = nativeSettings(compatibleSettings([]));
    h.native.getAiSettings.mockResolvedValue(
      JSON.stringify({
        provider: "openrouter",
        openaiCompatibleEndpoints: [],
        activeOpenaiCompatibleEndpointId: null,
      }),
    );
    writeLegacyKeys({
      default: "fake-default",
      "grimodex-user": "fake-legacy",
      other: "fake-other",
    });
    for (const provider of ["openai", "anthropic", "openrouter"]) {
      h.secrets.saveApiKey(provider, null, `fake-${provider}`);
    }
    await h.migrate();
    expect(readKeyFile()[LEGACY_SERVICE]).toBeUndefined();
    expect(readKeyFile()[MIGRATION_SERVICE]).toEqual({ version: "1" });
    const reopened = createKeyStore(dir, fakeStorage());
    for (const provider of ["openai", "anthropic", "openrouter"]) {
      expect(
        reopened.resolveApiKeyForRequest({ provider }, undefined, undefined),
      ).toBe(`fake-${provider}`);
    }
  });

  it.each(["default", "grimodex-user"])(
    "getAiSettings の例外中は設定保存を拒否し、旧 account %s は使わない",
    async (account) => {
      const h = nativeSettings();
      writeLegacyKeys({ [account]: "fake-old" });
      h.native.getAiSettings.mockRejectedValue(
        new Error("fake native read failure"),
      );
      await expect(h.migrate()).rejects.toThrow("fake native read failure");
      expect(readKeyFile()[MIGRATION_SERVICE]).toBeUndefined();
      expect(
        h.secrets.getApiKeyForRequest(defaultSettings(), COMPAT, "default"),
      ).toBeNull();
      expect(await h.saveSettings(defaultSettings(CHANGED_URL))).toMatchObject({
        ok: false,
        error: "fake native read failure",
      });
      expect(h.native.saveAiSettings).not.toHaveBeenCalled();
      h.native.getAiSettings.mockResolvedValue(
        JSON.stringify(defaultSettings()),
      );
      expect(await h.saveSettings(defaultSettings(CHANGED_URL))).toEqual({
        ok: true,
        value: null,
      });
      expect(
        h.secrets.getApiKeyForRequest(defaultSettings(), COMPAT, "default"),
      ).toBe("fake-old");
      expect(
        h.secrets.getApiKeyForRequest(
          defaultSettings(CHANGED_URL),
          COMPAT,
          "default",
        ),
      ).toBeNull();
    },
  );

  it("キーのファイルを読み取れない間は設定保存を拒否する", async () => {
    const h = nativeSettings();
    const file = path.join(dir, "ai-keys.json");
    writeFileSync(file, "{");
    await expect(h.migrate()).rejects.toThrow(/破損/);
    expect(await h.saveSettings(defaultSettings(CHANGED_URL))).toMatchObject({
      ok: false,
    });
    expect(h.native.saveAiSettings).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe("{");
  });
});
