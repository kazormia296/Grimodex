import { d2aFailureText } from "@/lib/d2aFailureText";
import {
  Suspense,
  lazy,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import { Check, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import {
  hasApiKey,
  saveApiKey,
  deleteApiKey,
  testAiConnection,
  listAiModels,
} from "@/features/chat/api";
import {
  handleAiKeyDestinationChanged,
  showAiSettingsConflict,
} from "@/features/chat/aiSettingsWriteback";
import type { OpenaiCompatibleEndpoint } from "@/features/chat/types";
import {
  makeNewEndpoint,
  addEndpoint,
  updateEndpoint,
  removeEndpoint,
  endpointOrigin,
} from "./openaiCompatibleEndpointsHelpers";
import { useRuntimeCapabilities } from "@/runtime/runtimeCapabilitiesContext";
import { NIR1_LOCAL_GENERATION_UI_ENABLED } from "@/features/chat/nir1/nir1LocalGenerationAvailability";

const PROVIDER = "openai-compatible" as const;
const webKeyDestination = (baseUrl: string) => baseUrl;

interface ManagerProps {
  endpoints: OpenaiCompatibleEndpoint[];
  /** 入力中の URL と区別してキーを照会するための保存済み一覧。 */
  savedEndpoints?: OpenaiCompatibleEndpoint[];
  keyCheck?: number;
  keyReset?: number;
  activeId: string | null;
  /** list / activeId が変わったら呼ぶ（呼び出し側が persist する）。 */
  onChange: (
    list: OpenaiCompatibleEndpoint[],
    activeId: string | null,
  ) => Promise<boolean>;
  reloadSettings?: () => Promise<unknown>;
  /**
   * onChange で頼んだ保存が main に届くまで待つ。main は API キーを保存済みの
   * URL の接続先に結び付けるので、キーの保存・照会の前に待つ。
   */
  whenSettingsSaved?: () => Promise<void>;
}

interface EndpointTestState {
  testing: boolean;
  result: { success: boolean; message: string } | null;
}

/**
 * 複数 OpenAI 互換エンドポイントの管理 UI。SettingRow の値列ではなく、全幅の
 * ブロックセクションとして描画する（値列に full-width block を入れると説明列が
 * 0 幅まで潰れて縦書き化するため）。各エンドポイントはカード 1 枚で、ラベル /
 * baseUrl / コンテキスト窓 / 最大出力 / 構造化タスク許可 / API 経路 / 既定化 /
 * 削除、そして per-endpoint の API キー保存・削除・接続テストを持つ。
 */

// DD-1c (DR-DD1C-2): the local generation disclosure is a lazy chunk requested
// only while the constant is on; while it is false the bundler drops the
// branch, this lazy import and the chunk from the startup graph. A chunk that
// fails to load draws nothing.
const Nir1LocalDisclosure = /* @__PURE__ */ lazy(() =>
  import("@/features/chat/nir1/Nir1LocalDisclosure").catch(() => ({
    default: () => null,
  })),
);

export function OpenaiCompatibleEndpointsManager({
  endpoints,
  savedEndpoints = endpoints,
  keyCheck,
  keyReset,
  activeId,
  onChange,
  whenSettingsSaved,
  reloadSettings,
}: ManagerProps) {
  const { t } = useTranslation();
  const { browserDirectAi } = useRuntimeCapabilities();
  // endpoint.id -> キー設定済みの origin / キー入力欄 / テスト状態。
  const [keyOrigin, setKeyOrigin] = useState<
    Record<string, string | undefined>
  >({});
  const [keyInput, setKeyInput] = useState<
    Record<string, { baseUrl: string; value: string } | undefined>
  >({});
  // Electron のキー入力・照会は main と同じ origin 単位。削除と Web は URL 一致を保つ。
  const keyDestination = browserDirectAi ? webKeyDestination : endpointOrigin;
  const savedUrls = new Map(savedEndpoints.map((e) => [e.id, e.baseUrl]));
  const urls = new Map<string, string>();
  const destinations = new Map<string, string>();
  for (const { id, baseUrl } of endpoints) {
    const saved = savedUrls.get(id);
    if (saved === undefined) continue;
    if (saved === baseUrl) urls.set(id, baseUrl);
    const destination = keyDestination(baseUrl);
    if (
      (browserDirectAi || destination) &&
      destination === keyDestination(saved)
    )
      destinations.set(id, destination);
  }
  const destinationsKey = JSON.stringify([...destinations]);
  const latest = useRef({ urls, destinations, keyInput, whenSettingsSaved });
  useLayoutEffect(() => {
    latest.current = { urls, destinations, keyInput, whenSettingsSaved };
    return () => {
      latest.current = {
        urls: new Map(),
        destinations: new Map(),
        keyInput: {},
        whenSettingsSaved,
      };
    };
  });
  useEffect(() => {
    setKeyInput({});
  }, [keyReset]);
  useEffect(() => {
    const current = latest.current.destinations;
    setKeyInput((inputs) =>
      Object.fromEntries(
        Object.entries(inputs).filter(
          ([id, input]) =>
            input && current.get(id) === keyDestination(input.baseUrl),
        ),
      ),
    );
  }, [destinationsKey, keyCheck, keyDestination]);
  const [testState, setTestState] = useState<Record<string, EndpointTestState>>(
    {},
  );
  // endpoint.id -> 直近のキー操作（保存/削除/エンドポイント削除）の失敗メッセージ。
  // 失敗を握りつぶすと「ボタンが無反応」に見えるため、ユーザーへ明示する。
  const [actionError, setActionError] = useState<Record<string, string>>({});

  const setError = (id: string, message: string | null): void => {
    setActionError((s) => {
      if (message === null) {
        if (!(id in s)) return s;
        const { [id]: _omit, ...rest } = s;
        return rest;
      }
      return { ...s, [id]: message };
    });
  };

  const errMessage = (e: unknown): string =>
    e instanceof Error ? e.message : String(e);

  // キー有無は、未取得の id と、接続先（URL の scheme・host・port）が変わった id
  // だけ IPC で問い合わせる。main はキーを接続先ごとに持つので、接続先を変えると
  // 同じ id でも有無が変わる。endpoints は label 入力などの per-keystroke で参照が
  // 変わるため、id と接続先の組を安定キー化して effect の再発火を抑える。
  // 保存/削除の成功時はローカルで直接 keyOrigin を更新する。
  const fetchedOriginsRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const fetched = fetchedOriginsRef.current;
    const targets = [...latest.current.destinations].filter(
      ([id, url]) => fetched.get(id) !== endpointOrigin(url),
    );
    if (targets.length === 0) return;
    let cancelled = false;
    void (async () => {
      // 接続先の変更が main に保存されてから問い合わせる（保存前だと前の接続先の
      // 有無が返る）。
      await latest.current.whenSettingsSaved?.();
      if (cancelled) return;
      await Promise.all(
        targets.map(async ([id, url]) => {
          const present = await hasApiKey(PROVIDER, id);
          if (cancelled || latest.current.destinations.get(id) !== url) return;
          const origin = endpointOrigin(url);
          fetched.set(id, origin);
          setKeyOrigin((s) => ({ ...s, [id]: present ? origin : undefined }));
        }),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [destinationsKey]);

  const clearKeyInput = (id: string) => {
    setKeyInput((s) =>
      s[id] === keyInput[id] ? { ...s, [id]: undefined } : s,
    );
  };

  const patch = (id: string, p: Partial<OpenaiCompatibleEndpoint>) => {
    if (
      p.baseUrl !== undefined &&
      keyInput[id] &&
      (!destinations.has(id) ||
        keyDestination(p.baseUrl) !== keyDestination(keyInput[id].baseUrl))
    )
      clearKeyInput(id);
    return onChange(updateEndpoint(endpoints, id, p), activeId);
  };

  const handleAdd = (): void => {
    const created = makeNewEndpoint();
    const next = addEndpoint(endpoints, created);
    // 最初の 1 件は自動で既定にする。
    onChange(next, activeId ?? created.id);
  };

  const handleDelete = async (id: string): Promise<void> => {
    setError(id, null);
    try {
      const { list, activeId: nextActive } = removeEndpoint(
        endpoints,
        activeId,
        id,
      );
      if (!(await onChange(list, nextActive))) return;
      await deleteApiKey(PROVIDER, id).catch((e: unknown) =>
        toast.error(errMessage(e)),
      );
      // 消えた endpoint のローカル状態を掃除（次に同 id が来ることはないが、
      // keyOrigin を現存 endpoint のみに保つ）。
      fetchedOriginsRef.current.delete(id);
      setKeyOrigin((s) => {
        if (!(id in s)) return s;
        const { [id]: _omit, ...rest } = s;
        return rest;
      });
    } catch (e) {
      setError(id, errMessage(e));
    }
  };

  const keyDestinationMatches = (
    id: string,
    baseUrl: string,
    action: "save" | "delete",
  ) => {
    if (latest.current.keyInput[id] !== keyInput[id]) return false;
    if (
      action === "save"
        ? latest.current.destinations.get(id) === keyDestination(baseUrl)
        : latest.current.urls.get(id) === baseUrl &&
          (!keyInput[id] || keyInput[id].baseUrl === baseUrl)
    )
      return true;
    clearKeyInput(id);
    showAiSettingsConflict();
    return false;
  };

  const handleSaveKey = async (id: string): Promise<void> => {
    const input = keyInput[id];
    const key = input?.value.trim();
    if (!input || !key) return;
    setError(id, null);
    const origin = endpointOrigin(input.baseUrl);
    if (!origin) {
      clearKeyInput(id);
      // キーは URL の接続先に結び付けて保存するので、URL が先に要る。
      setError(id, t("settings.ai.apiKeyNeedsEndpointUrl"));
      return;
    }
    try {
      await whenSettingsSaved?.();
      if (!keyDestinationMatches(id, input.baseUrl, "save")) return;
      await saveApiKey(PROVIDER, key, id, input.baseUrl);
      clearKeyInput(id);
      // 保存成功＝キー有りが確定しているので、全件 hasApiKey を撃ち直さない。
      if (latest.current.destinations.get(id) === keyDestination(input.baseUrl))
        setKeyOrigin((s) => ({ ...s, [id]: origin }));
    } catch (e) {
      if (handleAiKeyDestinationChanged(e)) {
        clearKeyInput(id);
        await reloadSettings?.().catch(() => undefined);
      } else {
        toast.error(t("common.saveFailed"));
      }
    }
  };

  const handleDeleteKey = async ({
    id,
    baseUrl,
  }: OpenaiCompatibleEndpoint): Promise<void> => {
    setError(id, null);
    try {
      await whenSettingsSaved?.();
      if (!keyDestinationMatches(id, baseUrl, "delete")) return;
      await deleteApiKey(PROVIDER, id);
      if (latest.current.urls.get(id) === baseUrl)
        setKeyOrigin((s) => ({ ...s, [id]: undefined }));
    } catch (e) {
      setError(id, errMessage(e));
    }
  };

  const handleTest = async (
    endpoint: OpenaiCompatibleEndpoint,
  ): Promise<void> => {
    setTestState((s) => ({
      ...s,
      [endpoint.id]: { testing: true, result: null },
    }));
    try {
      // 単一エンドポイント版と同様、まずモデル一覧を取得して 1 件目を試す。
      // 取れなければエンドポイント既定 / 空モデルで疎通だけ確認する。
      let model = "";
      try {
        const models = await listAiModels(PROVIDER, endpoint.id);
        model = models[0]?.id ?? "";
      } catch {
        /* モデル一覧が無くても接続テストは試みる */
      }
      const message = await testAiConnection(
        PROVIDER,
        model,
        endpoint.apiVariant ?? null,
        endpoint.id,
      );
      setTestState((s) => ({
        ...s,
        [endpoint.id]: { testing: false, result: { success: true, message } },
      }));
    } catch (e) {
      setTestState((s) => ({
        ...s,
        [endpoint.id]: {
          testing: false,
          result: {
            success: false,
            // A D2a refusal is not a connection failure (DR-DA2B-R5).
            message: d2aFailureText(
              e,
              e instanceof Error ? e.message : String(e),
            ),
          },
        },
      }));
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {t("settings.ai.openaiCompatDesc")}
      </p>
      {NIR1_LOCAL_GENERATION_UI_ENABLED && (
        <Suspense fallback={null}>
          <Nir1LocalDisclosure placement={1} />
        </Suspense>
      )}

      {endpoints.length === 0 ? (
        <p className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
          {t("settings.ai.endpoints.empty")}
        </p>
      ) : (
        endpoints.map((endpoint) => {
          const isActive = (activeId ?? endpoints[0]?.id) === endpoint.id;
          const origin = endpointOrigin(endpoint.baseUrl);
          const present = keyOrigin[endpoint.id] === origin;
          const destination = keyDestination(endpoint.baseUrl);
          const test = testState[endpoint.id];
          const input = keyInput[endpoint.id];
          return (
            <div
              key={endpoint.id}
              className={`rounded-lg border bg-muted/20 p-3 ${
                isActive ? "border-primary" : "border-border"
              }`}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="radio"
                    name="openai-compat-default"
                    checked={isActive}
                    onChange={() => onChange(endpoints, endpoint.id)}
                    className="h-3.5 w-3.5"
                  />
                  <span
                    className={
                      isActive
                        ? "font-medium text-foreground"
                        : "text-muted-foreground"
                    }
                  >
                    {isActive
                      ? t("settings.ai.endpoints.default")
                      : t("settings.ai.endpoints.setDefault")}
                  </span>
                </label>
                <button
                  type="button"
                  onClick={() => void handleDelete(endpoint.id)}
                  aria-label={t("settings.ai.endpoints.delete")}
                  className="inline-flex items-center gap-1 rounded-md border border-destructive px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  {t("settings.ai.endpoints.delete")}
                </button>
              </div>

              <div className="space-y-2">
                <div>
                  <div className="mb-0.5 text-xs text-muted-foreground">
                    {t("settings.ai.endpoints.label")}
                  </div>
                  <input
                    type="text"
                    value={endpoint.label}
                    onChange={(e) =>
                      patch(endpoint.id, { label: e.target.value })
                    }
                    className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
                    placeholder={t("settings.ai.endpoints.labelPlaceholder")}
                  />
                </div>

                <div>
                  <div className="mb-0.5 text-xs text-muted-foreground">
                    Base URL
                  </div>
                  <input
                    type="text"
                    value={endpoint.baseUrl}
                    onChange={(e) =>
                      patch(endpoint.id, { baseUrl: e.target.value })
                    }
                    className="w-full rounded-md border border-input bg-background px-2 py-1 text-sm font-mono focus:outline-none"
                    placeholder="http://localhost:1234/v1"
                  />
                </div>

                <div className="flex flex-wrap gap-3">
                  <div>
                    <div className="mb-0.5 text-xs text-muted-foreground">
                      {t("settings.ai.contextWindowLabel")}
                    </div>
                    <input
                      type="number"
                      min={1}
                      value={endpoint.customMaxContext ?? ""}
                      onChange={(e) =>
                        patch(endpoint.id, {
                          customMaxContext: e.target.value
                            ? Number(e.target.value)
                            : undefined,
                        })
                      }
                      className="w-32 rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
                      placeholder="8000"
                    />
                  </div>
                  <div>
                    <div className="mb-0.5 text-xs text-muted-foreground">
                      {t("settings.ai.maxOutputLabel")}
                    </div>
                    <input
                      type="number"
                      min={1}
                      value={endpoint.customMaxOutput ?? ""}
                      onChange={(e) =>
                        patch(endpoint.id, {
                          customMaxOutput: e.target.value
                            ? Number(e.target.value)
                            : undefined,
                        })
                      }
                      className="w-32 rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
                      placeholder={t("settings.ai.optionalPlaceholder")}
                    />
                  </div>
                  <div>
                    <div className="mb-0.5 text-xs text-muted-foreground">
                      {t("settings.ai.endpoints.apiVariant")}
                    </div>
                    <select
                      value={
                        browserDirectAi && endpoint.apiVariant === "responses"
                          ? ""
                          : (endpoint.apiVariant ?? "")
                      }
                      onChange={(e) =>
                        patch(endpoint.id, {
                          apiVariant:
                            e.target.value === ""
                              ? null
                              : (e.target.value as "v1" | "responses"),
                        })
                      }
                      className="rounded-md border border-input bg-background px-2 py-1 text-sm"
                    >
                      <option value="">
                        {t("settings.ai.endpoints.apiVariantAuto")}
                      </option>
                      <option value="v1">v1</option>
                      {!browserDirectAi && (
                        <option value="responses">responses</option>
                      )}
                    </select>
                  </div>
                </div>

                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={endpoint.enableStructuredTasks ?? false}
                    onChange={(e) =>
                      patch(endpoint.id, {
                        enableStructuredTasks: e.target.checked,
                      })
                    }
                    className="h-4 w-4"
                  />
                  <span>{t("settings.ai.allowStructuredTasks")}</span>
                </label>

                {/* per-endpoint API キー（ローカル LLM などキー不要なら空のままで可）。 */}
                <div>
                  <div className="mb-0.5 text-xs text-muted-foreground">
                    {t("settings.ai.apiKey")}
                  </div>
                  {present ? (
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1 text-sm text-muted-foreground">
                        {t("settings.ai.keySet")}
                        <Check
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={3}
                          aria-hidden
                        />
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteKey(endpoint)}
                        className="rounded-md border border-destructive px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
                      >
                        {t("settings.ai.deleteKey")}
                      </button>
                    </div>
                  ) : (
                    <div className="flex gap-2">
                      <input
                        type="password"
                        value={
                          input && keyDestination(input.baseUrl) === destination
                            ? input.value
                            : ""
                        }
                        onChange={(e) => {
                          if (!browserDirectAi && !origin) {
                            setError(
                              endpoint.id,
                              t("settings.ai.apiKeyNeedsEndpointUrl"),
                            );
                            return;
                          }
                          const value = e.target.value;
                          setKeyInput((s) => ({
                            ...s,
                            [endpoint.id]: { baseUrl: endpoint.baseUrl, value },
                          }));
                        }}
                        onKeyDown={(e) =>
                          e.key === "Enter" && void handleSaveKey(endpoint.id)
                        }
                        className="w-40 rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
                        placeholder="sk-..."
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveKey(endpoint.id)}
                        className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground hover:bg-primary/90"
                      >
                        {t("settings.ai.saveKey")}
                      </button>
                    </div>
                  )}
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {t("settings.ai.apiKeyDescOpenaiCompat")}
                  </p>
                  {actionError[endpoint.id] && (
                    <p
                      role="alert"
                      className="mt-1.5 flex items-center gap-1 text-sm text-destructive"
                    >
                      <X className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span>{actionError[endpoint.id]}</span>
                    </p>
                  )}
                </div>

                {/* per-endpoint 接続テスト */}
                <div>
                  <button
                    type="button"
                    onClick={() => void handleTest(endpoint)}
                    disabled={test?.testing || !endpoint.baseUrl.trim()}
                    className="rounded-md bg-secondary px-3 py-1.5 text-sm text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50"
                  >
                    {test?.testing
                      ? t("settings.ai.testing")
                      : t("settings.ai.testConnection")}
                  </button>
                  {test?.result && (
                    <p
                      className={`mt-1.5 flex items-center gap-1 text-sm ${
                        test.result.success
                          ? "text-green-600"
                          : "text-destructive"
                      }`}
                    >
                      {test.result.success ? (
                        <Check
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={3}
                          aria-hidden
                        />
                      ) : (
                        <X className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      )}
                      <span>{test.result.message}</span>
                    </p>
                  )}
                </div>
              </div>
            </div>
          );
        })
      )}

      <button
        type="button"
        onClick={handleAdd}
        className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
      >
        <Plus className="h-4 w-4" aria-hidden />
        {t("settings.ai.endpoints.add")}
      </button>
    </div>
  );
}
