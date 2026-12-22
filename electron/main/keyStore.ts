/**
 * API キー保管（Electron safeStorage、Phase 3 バッチ3a）。
 *
 * Tauri 版は OS keyring にキーを保存するが、Electron 版は **main プロセスの
 * safeStorage** で暗号化し `<userData>/ai-keys.json` に暗号文を置く。命名規則
 * (service/account) と解決規則は Tauri と完全一致（aiKeyNaming.ts に純関数として
 * 移植済み）。**平文キーは renderer/IPC に出さない** — save は書くだけ、has は bool、
 * 実送信用の解決 (resolveApiKeyForRequest) は main 内で行い napi へ平文を注入する。
 *
 * safeStorage は main プロセス専用 API。テスト容易性のため `SafeStorageLike` を
 * 注入する（index.ts は electron の `safeStorage` を渡す）。暗号文の I/O は tmp+rename
 * で原子的（Tauri の ai-settings.json が非原子だった点を Electron 側で是正）。破損・
 * 読取・復号エラーは fail-closed とし、Linux の弱い basic_text backend は使用しない。
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import type {
  CommandArgs,
  NapiBackendLike,
  ShellCommandHandlers,
} from "../shared/ipcContract.js";
import { AI_KEY_DESTINATION_CHANGED } from "../shared/aiSettingsRoute.js";
import { queueAiSettingsSave } from "../shared/aiSettingsSave.js";
import {
  effectiveProviderEndpoint,
  findApiKey,
  hasApiKey as hasApiKeyRule,
  KEYRING_USER,
  keyringService,
  keyringUser,
  keyringUserCandidates,
  LEGACY_OPENAI_COMPAT_ENDPOINT_ID,
  OPENAI_COMPAT_ORIGIN_SERVICE,
  OPENAI_COMPAT_PROVIDER,
  openaiCompatibleAccount,
  openaiCompatibleAccountPrefix,
  openaiCompatibleOrigins,
  resolveApiKey as resolveApiKeyRule,
  type AiSettingsLite,
  type KeyLookup,
} from "./aiKeyNaming.js";

/** electron `safeStorage` の必要部分（テストで差し替え可能にするための最小 IF）。 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend():
    | "basic_text"
    | "gnome_libsecret"
    | "kwallet"
    | "kwallet5"
    | "kwallet6"
    | "unknown";
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/** Plaintext exists only in Electron main during the one-shot migration. */
export interface LegacyApiKeyEntry {
  provider: string;
  endpointId: string | null;
  key: string;
}

export interface LegacyApiKeyImportResult {
  imported: number;
  skippedExisting: number;
}

/** dispatchInvoke / shell ハンドラへ注入する API キーの窓口。 */
export interface SecretsBridge {
  /** キーの有無だけ返す（平文は返さない）。 */
  hasApiKey(
    provider: string,
    endpointId: string | null,
    settings?: AiSettingsLite,
  ): boolean;
  /** キーを保存（safeStorage 暗号化 → ai-keys.json）。 */
  saveApiKey(
    provider: string,
    endpointId: string | null,
    key: string,
    settings?: AiSettingsLite,
  ): void;
  /** キーを削除（legacy 候補も含めて全消し = 削除が無反応に見える非対称バグ防止）。 */
  deleteApiKey(provider: string, endpointId: string | null): void;
  /** チャット送信の実効キーを解決（napi へ注入する平文。空文字許容）。 */
  resolveApiKeyForRequest(
    settings: AiSettingsLite,
    argProvider: unknown,
    argEndpointId: unknown,
  ): string;
  /** モデル一覧用。未登録だけを null にし、復号・ストアエラーは伝播する。 */
  getApiKeyForRequest(
    settings: AiSettingsLite,
    argProvider: unknown,
    argEndpointId: unknown,
  ): string | null;
  /** Main-only atomic import. Existing safeStorage entries always win. */
  importLegacyApiKeys(
    entries: readonly LegacyApiKeyEntry[],
  ): LegacyApiKeyImportResult;
  migrateOpenaiCompatibleKeys(readSettings: ReadAiSettings): Promise<void>;
}

/** 暗号文ストア形: `{ [service]: { [account]: base64(safeStorage ciphertext) } }`。 */
type KeyFile = Record<string, Record<string, string>>;

type ReadAiSettings = () => Promise<AiSettingsLite>;

const LEGACY_COMPAT_SERVICE = keyringService(OPENAI_COMPAT_PROVIDER);
const ORIGIN_MIGRATION_SERVICE = "grimodex-openai-compatible:origin-migration";

function newBucket(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

function originMigration(store: KeyFile): Record<string, string> | undefined {
  const bucket = store[ORIGIN_MIGRATION_SERVICE];
  return bucket?.version === "1" ? bucket : undefined;
}

function migratedEndpointId(
  account: string,
  hasEndpoint: (id: string) => boolean,
): string {
  return account === KEYRING_USER && !hasEndpoint(account)
    ? LEGACY_OPENAI_COMPAT_ENDPOINT_ID
    : account;
}

function requestOrigin(
  settings: AiSettingsLite,
  endpointId: string | null,
): string | null {
  return endpointId
    ? (openaiCompatibleOrigins(settings).get(endpointId) ?? null)
    : null;
}

function emptyKeyFile(): KeyFile {
  // OpenAI-compatible endpoint id はユーザー入力であり、"__proto__" 等も文字列として
  // 扱う必要がある。null prototype の辞書にして prototype setter を踏ませない。
  return Object.create(null) as KeyFile;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON を nested string map へ検証しながら写す（破損時は fail-closed）。 */
function parseKeyFile(raw: string): KeyFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new Error("API キーストアが破損しています（JSON を解析できません）", {
      cause,
    });
  }
  if (!isRecord(parsed)) {
    throw new Error("API キーストアが破損しています（形式が不正です）");
  }

  const store = emptyKeyFile();
  for (const [service, rawBucket] of Object.entries(parsed)) {
    if (!isRecord(rawBucket)) {
      throw new Error("API キーストアが破損しています（形式が不正です）");
    }
    const bucket = Object.create(null) as Record<string, string>;
    for (const [account, cipher] of Object.entries(rawBucket)) {
      if (typeof cipher !== "string") {
        throw new Error("API キーストアが破損しています（形式が不正です）");
      }
      bucket[account] = cipher;
    }
    store[service] = bucket;
  }
  return store;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * safeStorage ベースの API キーストアを作る。
 * @param userDataDir 暗号文ファイル `ai-keys.json` を置くディレクトリ（app.getPath("userData")）
 * @param storage electron の `safeStorage`（テストは fake を注入）
 */
export function createKeyStore(
  userDataDir: string,
  storage: SafeStorageLike,
  platform: NodeJS.Platform = process.platform,
): SecretsBridge {
  const filePath = path.join(userDataDir, "ai-keys.json");
  let migration: Promise<void> | undefined;

  function load(): KeyFile {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (cause) {
      if (isNodeError(cause) && cause.code === "ENOENT") return emptyKeyFile();
      // 一時的な権限エラー等を「空」と誤認して次回 save で全キーを消さない。
      throw new Error("API キーストアを読み込めません", { cause });
    }
    return parseKeyFile(raw);
  }

  function persist(store: KeyFile): void {
    mkdirSync(userDataDir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    let descriptor: number | null = null;
    try {
      descriptor = openSync(tmp, "wx", 0o600);
      writeFileSync(descriptor, JSON.stringify(store, null, 2), "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      renameSync(tmp, filePath);
    } finally {
      if (descriptor !== null) closeSync(descriptor);
      rmSync(tmp, { force: true });
    }
  }

  function requireSecureStorage(): void {
    if (!storage.isEncryptionAvailable()) {
      throw new Error(
        "OS のセキュアストレージが利用できないため API キーを使用できません" +
          "（Electron safeStorage unavailable）",
      );
    }
    if (platform === "linux") {
      const backend = storage.getSelectedStorageBackend();
      if (backend === "basic_text" || backend === "unknown") {
        throw new Error(
          "安全な OS パスワードストアが利用できないため API キーを使用できません" +
            `（Electron safeStorage backend: ${backend}）`,
        );
      }
    }
  }

  // (service, account) → 平文 or null。null は「エントリ無し」だけを表す。
  // 復号失敗は必ず伝播させ、default endpoint の古い legacy キーへ無言で落とさない。
  const getKey: KeyLookup = (service, account) => {
    const b64 = load()[service]?.[account];
    if (typeof b64 !== "string") return null;
    requireSecureStorage();
    try {
      return storage.decryptString(Buffer.from(b64, "base64"));
    } catch (cause) {
      throw new Error("保存済み API キーを復号できません", { cause });
    }
  };

  async function migrate(readSettings: ReadAiSettings): Promise<void> {
    if (originMigration(load())) return;
    const origins = openaiCompatibleOrigins(await readSettings());
    const store = load();
    if (originMigration(store)) return;
    const marker = newBucket();
    marker.version = "1";
    for (const [id, origin] of origins)
      marker[JSON.stringify(id)] = origin ?? "";

    const legacy = store[LEGACY_COMPAT_SERVICE];
    if (legacy) {
      for (const [account, cipher] of Object.entries(legacy)) {
        const id = migratedEndpointId(account, (candidate) =>
          origins.has(candidate),
        );
        const origin = origins.get(id);
        if (!origin) continue;
        if (id !== account && Object.hasOwn(legacy, id)) continue;
        const bound = (store[OPENAI_COMPAT_ORIGIN_SERVICE] ??= newBucket());
        bound[openaiCompatibleAccount(id, origin)] ??= cipher;
      }
      delete store[LEGACY_COMPAT_SERVICE];
    }
    store[ORIGIN_MIGRATION_SERVICE] = marker;
    persist(store);
  }

  return {
    migrateOpenaiCompatibleKeys(readSettings) {
      migration ??= migrate(readSettings).finally(() => {
        migration = undefined;
      });
      return migration;
    },

    hasApiKey(provider, endpointId, settings) {
      if (provider !== OPENAI_COMPAT_PROVIDER) {
        return hasApiKeyRule(provider, endpointId, getKey);
      }
      if (settings)
        return hasApiKeyRule(
          provider,
          endpointId,
          getKey,
          requestOrigin(settings, endpointId),
        );
      // The NIR-1 presence-only guard must still refuse an endpoint that has a
      // stored credential. This branch reads account names only.
      const store = load();
      if (!originMigration(store))
        throw new Error("API キーの移行が完了していません");
      if (!endpointId) return false;
      const prefix = openaiCompatibleAccountPrefix(endpointId);
      return Object.keys(store[OPENAI_COMPAT_ORIGIN_SERVICE] ?? {}).some(
        (account) => account.startsWith(prefix),
      );
    },

    saveApiKey(provider, endpointId, key, settings) {
      let service = keyringService(provider);
      let account = keyringUser(provider, endpointId);
      if (provider === OPENAI_COMPAT_PROVIDER) {
        const origin = settings ? requestOrigin(settings, endpointId) : null;
        if (!endpointId || !origin)
          throw new Error(
            "OpenAI 互換エンドポイントの origin を取得できません",
          );
        service = OPENAI_COMPAT_ORIGIN_SERVICE;
        account = openaiCompatibleAccount(endpointId, origin);
      }
      requireSecureStorage();
      const cipher = storage.encryptString(key).toString("base64");
      const store = load();
      (store[service] ??= Object.create(null) as Record<string, string>)[
        account
      ] = cipher;
      persist(store);
    },

    deleteApiKey(provider, endpointId) {
      const service = keyringService(provider);
      const store = load();
      const bucket = store[service];
      const marker =
        provider === OPENAI_COMPAT_PROVIDER
          ? originMigration(store)
          : undefined;
      let changed = false;
      if (bucket) {
        for (const account of keyringUserCandidates(provider, endpointId)) {
          if (
            account === KEYRING_USER &&
            endpointId === LEGACY_OPENAI_COMPAT_ENDPOINT_ID &&
            marker &&
            Object.hasOwn(marker, JSON.stringify(KEYRING_USER))
          )
            continue;
          if (Object.hasOwn(bucket, account)) {
            delete bucket[account];
            changed = true;
          }
        }
        if (Object.keys(bucket).length === 0) delete store[service];
      }
      if (provider === OPENAI_COMPAT_PROVIDER && endpointId) {
        const prefix = openaiCompatibleAccountPrefix(endpointId);
        const bound = store[OPENAI_COMPAT_ORIGIN_SERVICE];
        if (bound) {
          for (const account of Object.keys(bound)) {
            if (account.startsWith(prefix)) {
              delete bound[account];
              changed = true;
            }
          }
          if (Object.keys(bound).length === 0)
            delete store[OPENAI_COMPAT_ORIGIN_SERVICE];
        }
        const idAccount = JSON.stringify(endpointId);
        if (marker?.[idAccount]) {
          // A retry of the OS keyring import must not restore a deleted key.
          marker[idAccount] = "";
          changed = true;
        }
      }
      if (changed) persist(store);
    },

    importLegacyApiKeys(entries) {
      if (entries.length > 512) {
        throw new Error("Legacy API key export exceeds the migration limit");
      }
      requireSecureStorage();
      const store = load();
      const marker = originMigration(store);
      const existingAccounts = new Map(
        Object.entries(store).map(([service, bucket]) => [
          service,
          new Set(Object.keys(bucket)),
        ]),
      );
      let imported = 0;
      let skippedExisting = 0;

      // Build the complete encrypted next state in memory. Nothing is written
      // until every encryption and verification succeeds, so a single bad
      // key/backend response cannot leave a partially migrated key file.
      for (const entry of entries) {
        if (
          typeof entry.provider !== "string" ||
          (entry.endpointId !== null && typeof entry.endpointId !== "string") ||
          typeof entry.key !== "string"
        ) {
          throw new Error("Legacy API key export has an invalid shape");
        }
        if (entry.key.length > 64 * 1024) {
          throw new Error("Legacy API key exceeds the migration size limit");
        }

        const endpointId = entry.endpointId || null;
        let service = keyringService(entry.provider);
        let account = keyringUser(entry.provider, endpointId);
        let candidates = keyringUserCandidates(entry.provider, endpointId);
        if (entry.provider === OPENAI_COMPAT_PROVIDER && marker) {
          const id = migratedEndpointId(account, (candidate) =>
            Object.hasOwn(marker, JSON.stringify(candidate)),
          );
          const origin = marker[JSON.stringify(id)];
          if (!origin) continue;
          service = OPENAI_COMPAT_ORIGIN_SERVICE;
          account = openaiCompatibleAccount(id, origin);
          candidates = [account];
        }
        const existingBucket = existingAccounts.get(service);
        if (
          existingBucket &&
          candidates.some((candidate) => existingBucket.has(candidate))
        ) {
          skippedExisting += 1;
          continue;
        }

        const encrypted = storage.encryptString(entry.key);
        let verified: string;
        try {
          verified = storage.decryptString(encrypted);
        } catch (cause) {
          throw new Error("Legacy API key encryption verification failed", {
            cause,
          });
        }
        if (verified !== entry.key) {
          throw new Error("Legacy API key encryption verification mismatch");
        }

        (store[service] ??= Object.create(null) as Record<string, string>)[
          account
        ] = encrypted.toString("base64");
        imported += 1;
      }

      if (imported > 0) persist(store);
      return { imported, skippedExisting };
    },

    resolveApiKeyForRequest(settings, argProvider, argEndpointId) {
      const { provider, endpointId } = effectiveProviderEndpoint(
        settings,
        argProvider,
        argEndpointId,
      );
      const origin =
        provider === OPENAI_COMPAT_PROVIDER
          ? requestOrigin(settings, endpointId)
          : null;
      return resolveApiKeyRule(provider, endpointId, getKey, origin);
    },

    getApiKeyForRequest(settings, argProvider, argEndpointId) {
      const { provider, endpointId } = effectiveProviderEndpoint(
        settings,
        argProvider,
        argEndpointId,
      );
      const origin =
        provider === OPENAI_COMPAT_PROVIDER
          ? requestOrigin(settings, endpointId)
          : null;
      return findApiKey(provider, endpointId, getKey, origin);
    },
  };
}

/** FE 引数の endpointId（未指定/空文字は null = 単一キー）を検証・正規化する。 */
function argEndpointId(args: CommandArgs, cmd: string): string | null {
  const value = args.endpointId;
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new Error(
      `invalid args \`endpointId\` for command \`${cmd}\`: expected a string or null`,
    );
  }
  return value;
}

/** Tauri の command deserializer と同じく、必須文字列の欠落・型違いを reject する。 */
function argString(args: CommandArgs, key: string, cmd: string): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new Error(
      `invalid args \`${key}\` for command \`${cmd}\`: expected a string`,
    );
  }
  return value;
}

/**
 * has/save/delete_api_key の shell コマンドハンドラを keyStore から組み立てる
 * （ipc ルーターへ extraShellHandlers として注入する）。external_mount と同じく
 * 状態（safeStorage + ai-keys.json）が invoke を跨いで持続するため per-invoke の
 * buildShellCommandHandlers ではなくここで単一インスタンスから作る。
 */
export function buildKeyStoreShellHandlers(
  secrets: SecretsBridge,
  readSettings: ReadAiSettings,
): ShellCommandHandlers {
  return {
    has_api_key: async (args) => {
      const provider = argString(args, "provider", "has_api_key");
      const endpointId = argEndpointId(args, "has_api_key");
      const settings =
        provider === OPENAI_COMPAT_PROVIDER ? await readSettings() : undefined;
      return secrets.hasApiKey(provider, endpointId, settings);
    },
    save_api_key: async (args) => {
      const provider = argString(args, "provider", "save_api_key");
      const endpointId = argEndpointId(args, "save_api_key");
      const key = argString(args, "key", "save_api_key");
      if (provider === OPENAI_COMPAT_PROVIDER) {
        return queueAiSettingsSave(async () => {
          const expected =
            typeof args.expectedOrigin === "string"
              ? URL.parse(args.expectedOrigin)
              : null;
          const settings =
            expected?.protocol === "http:" || expected?.protocol === "https:"
              ? await readSettings()
              : null;
          if (
            !settings ||
            requestOrigin(settings, endpointId) !== expected?.origin
          ) {
            throw new Error(AI_KEY_DESTINATION_CHANGED);
          }
          await secrets.migrateOpenaiCompatibleKeys(async () => settings);
          secrets.saveApiKey(provider, endpointId, key, settings);
          return null;
        });
      }
      secrets.saveApiKey(provider, endpointId, key);
      return null;
    },
    delete_api_key: async (args) => {
      secrets.deleteApiKey(
        argString(args, "provider", "delete_api_key"),
        argEndpointId(args, "delete_api_key"),
      );
      return null;
    },
  };
}

export function readKeyStoreAiSettings(
  backend: NapiBackendLike | null,
): ReadAiSettings {
  return async () => {
    if (!backend) throw new Error("Native の AI 設定を読み込めません");
    const settings: unknown = JSON.parse(await backend.getAiSettings());
    return isRecord(settings) ? settings : {};
  };
}

export function guardAiSettingsSave(
  backend: NapiBackendLike | null,
  migrate: () => Promise<void>,
  setAsideBroken?: () => boolean,
): NapiBackendLike | null {
  if (!backend?.saveAiSettings) return backend;
  const save = backend.saveAiSettings.bind(backend);
  return new Proxy(backend, {
    get(target, property) {
      if (property === "setAsideBrokenAiSettings") return setAsideBroken;
      if (property === "saveAiSettings") {
        return async (settings: unknown) => {
          await migrate();
          await save(settings);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
