import { d2aFailureText, d2aMessageText } from "@/lib/d2aFailureText";
import { isElectron } from "@/lib/shell";
import { AlertTriangle, Check, X } from "lucide-react";
import {
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
  useReducer,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import i18next from "i18next";
import { toast } from "sonner";
import {
  useAiSettingsStore,
  isRagCapableProvider,
  whenAiSettingsSaveSettled,
} from "@/features/chat/store";
import { useChatStore } from "@/features/chat/chatStore";
import {
  captureAiSettingsBaseline,
  showAiSettingsConflict,
} from "@/features/chat/aiSettingsWriteback";
import { normalizeDomainList } from "@/features/chat/webSearchConfig";
import { ModelPicker } from "@/features/chat/ModelPicker";
import { getProviderLabel } from "@/features/chat/providerLabels";
import { applyModelWhitelistToModels } from "@/features/chat/chatModelCatalog";
import { FusionSettingsSection } from "./FusionSettingsSection";
import { useAiSettingsDraft } from "./useAiSettingsDraft";
import { retypeEndpoint } from "./aiSettingsDraft";
import {
  AI_PROVIDERS,
  DEFAULT_OPENAI_COMPATIBLE_SETTINGS,
  getOpenaiCompatibleEndpoints,
  getOpenrouterProviderPins,
  groupModelsByDeveloper,
  ollamaContextLengthSettingKey,
  ollamaContextLengthSettingKeys,
  normalizeOllamaModelId,
} from "@/features/chat/types";
import type {
  AiProvider,
  AiSettings,
  CliKind,
  AiModel,
  OpenaiCompatibleEndpoint,
  ToolProtocolMode,
} from "@/features/chat/types";
import { detectCliBinary, testCliConnection } from "@/features/chat/cliApi";
import { cliFailureText } from "@/features/chat/cliFailureText";
import "@/features/chat/cliFailureTranslations";
import {
  archiveCodexSessionThread,
  testCodexAppServerConnection,
} from "@/features/chat/codexAppApi";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getCurrentImeWorkspaceIdentity } from "@/features/ime/workspaceScope";
import { resolveModelCapabilities } from "@/features/chat/agent/modelLimits";
import {
  MODEL_ROLES,
  ROLE_PROVIDERS_KEY,
  sameProviderRoleModelKeys,
} from "@/features/chat/modelRouting";
import { useChatModelCatalog } from "@/features/chat/useChatModelCatalog";
import { RoleModelRow } from "./RoleModelRow";
import {
  AINOVERIST_BASE_URL,
  AINOVERIST_V1_BASE_URL,
  AINOVERIST_EXTRA_SAMPLING_KEYS,
  isAinoveristV1Model,
  isResponsesApiCapableProvider,
  resolveAinoveristApiVariant,
  resolveModelApiVariant,
} from "@/features/chat/aiNovelist";
import { SettingSection } from "../components/SettingSection";
import { McpIntegrationSection } from "../components/McpIntegrationSection";
import { SettingScopeHeader } from "../components/SettingScopeHeader";
import { SettingRow } from "../components/SettingRow";
import { ControlledToggle, SettingToggle } from "../components/SettingToggle";
import { SettingDropdown } from "../components/SettingDropdown";
import { SettingNumberInput } from "../components/SettingNumberInput";
import { Switch } from "@/components/ui/switch";
import { SettingTextarea } from "../components/SettingTextarea";
import { AiProjectSettings } from "./AiProjectSettings";
import { BROWSER_DIRECT_AI_PROVIDERS } from "@/features/chat/browserProviderPolicy";
import { useRuntimeCapabilities } from "@/runtime/runtimeCapabilitiesContext";
import {
  LIVE_READER_DEFAULT_TRIGGER_MODE,
  LIVE_READER_MIN_PENDING_CHARS,
  LIVE_READER_THRESHOLD_MAX_CHARS,
  LIVE_READER_THRESHOLD_MIN_CHARS,
  normalizeLiveReaderTriggerMode,
} from "@/features/post-effect/liveReaderTrigger";
import { ensureLiveReaderTranslations } from "@/locales/liveReader";

ensureLiveReaderTranslations();

const captureShown = (shown: AiSettings) =>
  captureAiSettingsBaseline(
    shown,
    () => useAiSettingsStore.getState().settings,
  );

async function archiveActiveCodexThreads(): Promise<void> {
  const projectId = getCurrentProjectId();
  const workspaceIdentity = getCurrentImeWorkspaceIdentity();
  if (!workspaceIdentity) return;
  const sessions = useChatStore
    .getState()
    .sessions.filter((session) => session.projectId === projectId);
  await Promise.allSettled(
    sessions.map((session) =>
      archiveCodexSessionThread({
        projectId,
        sessionId: session.id,
        expectedWorkspacePath: workspaceIdentity.path,
      }),
    ),
  );
}
import {
  MODEL_BY_PROVIDER_KEY,
  readModelByProvider,
  applyProviderSwitch,
  rememberModel,
} from "./providerModelMemory";
import { PromptLibrarySection } from "@/features/prompt-library/PromptLibrarySection";
import { AbTestSection } from "@/features/ab-test/AbTestSection";
import { useSettingsStore } from "../settingsStore";
import { OpenaiCompatibleEndpointsManager } from "./OpenaiCompatibleEndpointsManager";
import { applyEndpointsToSettings } from "./openaiCompatibleEndpointsHelpers";

/** AI プロンプト追記カスタマイズの対象スロット (project_settings の key 末尾)。 */
const PROMPT_CUSTOM_SLOTS = [
  "chat",
  "kouetsu",
  "foreshadow",
  "inline",
  "beat",
  "aiBranch",
] as const;

/** AI のべりすと等のサンプリングキーで「数値型」として扱うキー */
const NUMERIC_SAMPLING_KEYS = new Set([
  "top_a",
  "tailfree",
  "typical_p",
  "min_p",
  "rep_pen",
]);

function withCustomCliModel(models: AiModel[], current?: string): AiModel[] {
  const trimmed = current?.trim();
  if (!trimmed || models.some((m) => m.id === trimmed)) return models;
  return [{ id: trimmed, name: `${trimmed} (custom)` }, ...models];
}

/**
 * サンプリング 1 キー分の編集 UI を返す。
 * - 数値キー: number input、空欄なら undefined
 * - その他: text input、JSON.parse 可能ならパース、不能なら文字列保存
 */
function renderSamplingInput(
  key: string,
  value: unknown,
  onChange: (next: unknown) => void,
  onBlur: () => void,
): React.ReactNode {
  const isNumeric = NUMERIC_SAMPLING_KEYS.has(key);
  const display =
    value === undefined || value === null
      ? ""
      : typeof value === "string"
        ? value
        : JSON.stringify(value);
  return (
    <div key={key} className="flex items-center gap-2">
      <label className="w-24 shrink-0 text-xs font-mono text-muted-foreground">
        {key}
      </label>
      <input
        type={isNumeric ? "number" : "text"}
        step={isNumeric ? "any" : undefined}
        value={display}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === "") {
            onChange(undefined);
            return;
          }
          if (isNumeric) {
            const n = Number(raw);
            onChange(Number.isFinite(n) ? n : undefined);
            return;
          }
          // 文字列キー: JSON parse 可能ならパース、不能なら生文字列
          try {
            onChange(JSON.parse(raw));
          } catch {
            onChange(raw);
          }
        }}
        onBlur={onBlur}
        className="flex-1 rounded-md border border-input bg-background px-2 py-1 text-sm font-mono focus:outline-none"
        placeholder={i18next.t("settings.ai.samplingOmitPlaceholder")}
      />
    </div>
  );
}

export function AiCategory() {
  const runtimeCapabilities = useRuntimeCapabilities();
  const { t } = useTranslation();

  const BUDGET_LAYERS = [
    {
      key: "ai.contextBudget.l1",
      label: t("settings.ai.contextBudgetL1"),
      min: 1,
      default: 2,
    },
    {
      key: "ai.contextBudget.l2",
      label: t("settings.ai.contextBudgetL2"),
      min: 1,
      default: 10,
    },
    {
      key: "ai.contextBudget.l3",
      label: t("settings.ai.contextBudgetL3"),
      min: 5,
      default: 40,
    },
    {
      key: "ai.contextBudget.l4",
      label: t("settings.ai.contextBudgetL4"),
      min: 1,
      default: 20,
    },
    {
      key: "ai.contextBudget.l5",
      label: t("settings.ai.contextBudgetL5"),
      min: 1,
      default: 20,
    },
    {
      key: "ai.contextBudget.reserve",
      label: t("settings.ai.contextBudgetReserve"),
      min: 1,
      default: 5,
    },
  ];

  const {
    settings,
    hasApiKey,
    isTestingConnection,
    connectionTestResult,
    models,
    isLoadingModels,
    loadSettings,
    saveSettings: persist,
    setModelInfoAutoUpdate,
    saveApiKey,
    deleteApiKey,
    testConnection,
    loadModels,
  } = useAiSettingsStore();

  const settingsStore = useSettingsStore();

  // 機能別モデルのプロバイダ横断ピッカー用に、鍵が設定済みの全プロバイダ/エンドポイントの
  // モデル一覧を読み込む（チャットの cross-provider ピッカーと同じカタログを再利用）。
  const roleCatalog = useChatModelCatalog(true);

  const [apiKeyInput, setApiKeyInput] = useState<{
    provider: AiProvider;
    value: string;
  } | null>(null);
  const {
    localSettings,
    setLocalSettings,
    saveSettings: saveDraft,
    editText,
    textBase,
    resetDraft,
    conflict,
    unsaved,
  } = useAiSettingsDraft(settings, persist);
  const [resettingDraft, setResettingDraft] = useState(false);
  const sectionStart = useRef<HTMLDivElement>(null);
  const resetTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (resettingDraft || !resetTrigger.current) return;
    const button = resetTrigger.current;
    resetTrigger.current = null;
    if (document.activeElement !== document.body) return;
    (button.isConnected ? button : sectionStart.current)?.focus();
  }, [resettingDraft]);
  const [keyCheck, checkKeyInputs] = useReducer((n) => n + 1, 0);
  const [keyReset, resetEndpointKeys] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    setApiKeyInput((input) =>
      input?.provider === localSettings?.provider &&
      input?.provider === settings?.provider
        ? input
        : null,
    );
  }, [localSettings?.provider, settings?.provider, keyCheck]);
  const [showKey, setShowKey] = useState(false);
  const [whitelistFilter, setWhitelistFilter] = useState("");
  // Web 検索ドメインの textarea バッファ（null = settingsStore から再同期）。
  const [webSearchDomainsText, setWebSearchDomainsText] = useState<
    string | null
  >(null);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleLoadModels = useCallback(
    (force = false) => {
      if (settings) loadModels({ force });
    },
    [settings, loadModels],
  );

  useEffect(() => {
    if (!settings) return;
    // ollama / ai-novelist は認証不要でモデル一覧を取得できる
    const noKeyNeeded =
      settings.provider === "ollama" ||
      settings.provider === "ai-novelist" ||
      settings.provider === "cli";
    if (hasApiKey || noKeyNeeded) {
      handleLoadModels();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasApiKey, settings?.provider, handleLoadModels]);

  async function saveSettings(next: AiSettings, keepText = false) {
    const saved = await saveDraft(next, keepText);
    if (!saved) checkKeyInputs();
    return saved;
  }

  async function handleResetDraft(event: React.MouseEvent<HTMLButtonElement>) {
    resetTrigger.current = event.currentTarget;
    setResettingDraft(true);
    try {
      if (!(await resetDraft())) return;
      setApiKeyInput(null);
      resetEndpointKeys();
    } finally {
      setResettingDraft(false);
    }
  }

  async function handleProviderChange(provider: AiProvider) {
    const leavingCodexAppServer =
      localSettings?.provider === "cli" &&
      localSettings.cli?.kind === "codex" &&
      localSettings.cli.codexTransport !== "exec" &&
      localSettings.cli.codexTransport !== undefined &&
      provider !== "cli";
    if (leavingCodexAppServer) {
      const isCurrent = captureShown(localSettings!);
      await archiveActiveCodexThreads();
      if (!isCurrent()) return;
    }
    // 切替元の(モデル+variant)を per-provider マップへ焼き込み、切替先は前回の
    // 記憶を復元する。これにより別プロバイダへ移って戻っても選び直す必要がない。
    const { map: modelMap, restored } = applyProviderSwitch(
      readModelByProvider(settingsStore.get(MODEL_BY_PROVIDER_KEY, "{}")),
      localSettings!.provider,
      {
        model: localSettings!.model,
        variant: localSettings!.modelApiVariant ?? null,
      },
      provider,
    );
    const restoredModel = restored?.model ?? "";

    // 履歴の無いプロバイダへ初めて切替えるときの既定 variant。
    // Sakana は Responses API が推奨/既定経路なので "responses" を既定 ON にする
    // (トグルで /chat/completions にも切替可)。それ以外の Responses 対応 provider は
    // 現在値を保持し、非対応へ切替えたら "responses" を残さずクリアする(他 provider の
    // トグル UI からは消せず、対応 provider へ戻したとき意図せず再有効化されるのを防ぐ)。
    const baseVariant =
      provider === "sakana"
        ? ("responses" as const)
        : isResponsesApiCapableProvider(provider)
          ? (localSettings!.modelApiVariant ?? null)
          : localSettings!.modelApiVariant === "responses"
            ? null
            : (localSettings!.modelApiVariant ?? null);
    const updated = {
      ...localSettings!,
      provider,
      model: restoredModel,
      cli:
        provider === "cli"
          ? (localSettings!.cli ?? {
              kind: "claude" as CliKind,
              binaryPath: "",
              model: "",
            })
          : localSettings!.cli,
      // OpenAI 互換に切替時は openaiCompatible 設定を初期化（既存値は保持）
      openaiCompatible:
        localSettings!.openaiCompatible ?? DEFAULT_OPENAI_COMPATIBLE_SETTINGS,
      // 記憶のあるプロバイダは前回確定した variant をそのまま戻す(まだ読み込まれて
      // いない新プロバイダの models 一覧に依存して再解決すると ai のべりすと v1 等で
      // 誤判定するため)。履歴が無ければ provider レベルの既定(baseVariant)。
      modelApiVariant: restored?.model ? restored.variant : baseVariant,
    };
    setLocalSettings(updated);
    if (!(await saveSettings(updated))) return;
    settingsStore.set(MODEL_BY_PROVIDER_KEY, JSON.stringify(modelMap));

    // 「チャットと同じプロバイダ」モードの機能別モデルは旧プロバイダの名前空間に
    // 属するため、持ち越すと新プロバイダへ旧モデル ID をそのまま送ってしまう
    // （例: Ollama へ claude 系 ID → 400 invalid model name）。切替時にクリアする。
    for (const key of sameProviderRoleModelKeys(
      settingsStore.get(ROLE_PROVIDERS_KEY, ""),
    )) {
      if (settingsStore.get(key, "") !== "") settingsStore.set(key, "");
    }

    await loadSettings();
  }

  // 複数 OpenAI 互換エンドポイントの list / activeId 変更を受け、active を legacy
  // `openaiCompatible` へミラーしてから保存する（旧ビルドへの downgrade 安全性）。
  async function handleEndpointsChange(
    list: OpenaiCompatibleEndpoint[],
    activeId: string | null,
  ) {
    if (!localSettings || !textBase) return false;
    const editing =
      list.length === getOpenaiCompatibleEndpoints(localSettings).length;
    const updated =
      conflict && editing
        ? retypeEndpoint(localSettings, list, textBase)
        : applyEndpointsToSettings(localSettings, list, activeId);
    if (!updated) return false;
    if (editing) editText(updated);
    else setLocalSettings(updated);
    return saveSettings(updated, editing);
  }

  function keyProviderMatches() {
    const current = useAiSettingsStore.getState().settings;
    if (
      current &&
      current.provider === localSettings?.provider &&
      (!apiKeyInput || apiKeyInput.provider === current.provider)
    )
      return true;
    setApiKeyInput(null);
    showAiSettingsConflict();
    return false;
  }

  async function handleSaveKey() {
    if (!apiKeyInput || !keyProviderMatches()) return;
    const key = apiKeyInput.value.trim();
    if (!key || !(await saveApiKey(key))) return;
    setApiKeyInput((input) => (input === apiKeyInput ? null : input));
    handleLoadModels();
  }

  async function handleDeleteKey() {
    if (!keyProviderMatches()) return;
    await deleteApiKey();
    setApiKeyInput((input) => (input === apiKeyInput ? null : input));
  }

  async function handleModelChange(model: string) {
    // provider 込みで variant を解決(OpenAI/互換で Responses 選択中なら "responses"
    // を保持)。resolveAinoveristApiVariant 直呼びだと任意モデルに "legacy" を返し
    // Responses 設定を潰すため、必ず resolveModelApiVariant を通す。
    const apiVariant =
      resolveModelApiVariant(
        localSettings?.provider,
        model,
        models,
        localSettings?.modelApiVariant,
      ) ?? null;
    const updated = {
      ...localSettings!,
      model,
      modelApiVariant: apiVariant,
    };
    setLocalSettings(updated);
    if (!(await saveSettings(updated))) return;
    // 現在のプロバイダの選択(モデル+variant)を per-provider マップにも反映し、
    // 切替→復元で最新を戻せるようにする(切替を挟まず閉じても覚えておくため)。
    if (localSettings?.provider) {
      const modelMap = rememberModel(
        readModelByProvider(settingsStore.get(MODEL_BY_PROVIDER_KEY, "{}")),
        localSettings.provider,
        model,
        apiVariant,
      );
      settingsStore.set(MODEL_BY_PROVIDER_KEY, JSON.stringify(modelMap));
    }
  }

  async function handleThinkingToggle() {
    if (!localSettings) return;
    // 常時推論モデルは thinkingEnabled:false を書かせない（トグルは ON 固定）。
    const apiVariant = resolveAinoveristApiVariant(
      localSettings.model,
      models,
      localSettings.modelApiVariant,
    );
    const caps = resolveModelCapabilities(
      localSettings.model,
      localSettings,
      apiVariant,
    );
    if (caps.supportsReasoning && caps.canDisableReasoning === false) return;
    const updated = {
      ...localSettings,
      thinkingEnabled: !localSettings.thinkingEnabled,
    };
    setLocalSettings(updated);
    await saveSettings(updated);
  }

  function handleEndpointChange(endpoint: string) {
    if (textBase?.provider === "ollama")
      editText({ ...textBase, ollamaEndpoint: endpoint });
  }

  async function saveTextDraft() {
    if (localSettings) await saveSettings(localSettings, true);
  }

  function handleOllamaContextLengthChange(rawValue: string) {
    const current = textBase;
    if (current?.provider !== "ollama" || !current.model) return;
    if (current.model !== localSettings?.model) return;
    const model = current.model;
    const settingKeys = ollamaContextLengthSettingKeys(
      current.ollamaEndpoint,
      model,
    );
    const settingKey = ollamaContextLengthSettingKey(
      current.ollamaEndpoint,
      model,
    );
    const normalizedModel = normalizeOllamaModelId(model);
    const modelMaximum = models.find(
      (candidate) => normalizeOllamaModelId(candidate.id) === normalizedModel,
    )?.contextLength;
    const next = { ...(current.ollamaContextLengths ?? {}) };
    for (const legacyKey of settingKeys) delete next[legacyKey];
    // Retire unsafe endpoint-unscoped spellings written by older builds.
    delete next[model];
    delete next[normalizedModel];
    delete next[`${normalizedModel}:latest`];
    const parsed = Number(rawValue);
    if (
      rawValue.trim() === "" ||
      !Number.isSafeInteger(parsed) ||
      parsed <= 0
    ) {
      delete next[settingKey];
    } else {
      next[settingKey] =
        modelMaximum && modelMaximum > 0
          ? Math.min(parsed, modelMaximum)
          : parsed;
    }
    editText({ ...current, ollamaContextLengths: next });
  }

  async function handleSaveOllamaContextLength() {
    if (!localSettings) return;
    const normalizedModel = normalizeOllamaModelId(localSettings.model);
    const modelMaximum = models.find(
      (candidate) => normalizeOllamaModelId(candidate.id) === normalizedModel,
    )?.contextLength;
    const settingKeys = ollamaContextLengthSettingKeys(
      localSettings.ollamaEndpoint,
      localSettings.model,
    );
    const configured = settingKeys
      .map((key) => localSettings.ollamaContextLengths?.[key])
      .find((value) => value !== undefined);
    if (modelMaximum && configured && configured > modelMaximum) {
      const nextContextLengths = {
        ...(localSettings.ollamaContextLengths ?? {}),
      };
      for (const legacyKey of settingKeys) {
        delete nextContextLengths[legacyKey];
      }
      nextContextLengths[
        ollamaContextLengthSettingKey(
          localSettings.ollamaEndpoint,
          localSettings.model,
        )
      ] = modelMaximum;
      const normalized = {
        ...localSettings,
        ollamaContextLengths: nextContextLengths,
      };
      setLocalSettings(normalized);
      await saveSettings(normalized, true);
      return;
    }
    await saveSettings(localSettings, true);
  }

  // Context budget
  const budgetValues = BUDGET_LAYERS.map((l) => ({
    ...l,
    value: settingsStore.getNumber(l.key, l.default),
  }));
  const budgetTotal = budgetValues.reduce((sum, l) => sum + l.value, 0);
  const budgetError = budgetTotal > 100;

  const providerLabel = (p: AiProvider) => getProviderLabel(p, t);
  const liveReaderTriggerMode = normalizeLiveReaderTriggerMode(
    settingsStore.get(
      "ai.liveReaderTriggerMode",
      LIVE_READER_DEFAULT_TRIGGER_MODE,
    ),
  );

  if (!localSettings) {
    return (
      <div className="p-6 text-sm text-muted-foreground">
        {t("common.loading")}
      </div>
    );
  }

  return (
    <div className="p-6" inert={resettingDraft}>
      <div ref={sectionStart} tabIndex={-1}>
        <SettingScopeHeader title={t("settings.scopeGlobal")} />
      </div>
      {unsaved && (
        <div className="sticky top-0 z-10 bg-background text-sm text-destructive">
          {conflict ? (
            <div role="status" className="space-y-1 py-2">
              <h3 className="font-semibold">
                {t("settings.ai.saveConflict.title")}
              </h3>
              <p>{t("settings.ai.saveConflict.body")}</p>
              <button
                type="button"
                className="underline"
                disabled={resettingDraft}
                onClick={handleResetDraft}
              >
                {t("settings.ai.saveConflict.action")}
              </button>
              <p className="text-xs text-muted-foreground">
                {t("settings.ai.saveConflict.hint")}
              </p>
            </div>
          ) : (
            <>
              <span>{t("editor.status.unsaved")}</span>{" "}
              <button
                type="button"
                className="underline"
                onClick={saveTextDraft}
              >
                {t("common.retry")}
              </button>
            </>
          )}
        </div>
      )}
      {/* Provider */}
      <SettingSection title={t("settings.ai.provider")}>
        <div className="flex flex-wrap gap-2 mb-3">
          {(runtimeCapabilities.browserDirectAi
            ? BROWSER_DIRECT_AI_PROVIDERS
            : AI_PROVIDERS
          ).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => handleProviderChange(p)}
              className={`rounded-md border px-3 py-1.5 text-sm ${
                localSettings.provider === p
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border hover:bg-accent"
              }`}
            >
              {providerLabel(p)}
            </button>
          ))}
        </div>

        {/* Ollama endpoint */}
        {localSettings.provider === "ollama" && (
          <SettingRow label={t("settings.ai.endpoint")}>
            <input
              type="text"
              value={localSettings.ollamaEndpoint}
              onChange={(e) => handleEndpointChange(e.target.value)}
              onBlur={saveTextDraft}
              className="w-48 rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
              placeholder="http://localhost:11434"
            />
          </SettingRow>
        )}

        {/* OpenAI 互換 (カスタム): 複数エンドポイント管理。SettingRow の値列ではなく
            全幅ブロックとして描画する(値列に full-width block を入れると説明列が 0 幅
            まで潰れ縦書き化するため)。各エンドポイントの API 経路 / キー / 接続テストは
            このマネージャ内に閉じる。 */}
        {localSettings.provider === "openai-compatible" && (
          <div className="mb-2">
            <OpenaiCompatibleEndpointsManager
              endpoints={getOpenaiCompatibleEndpoints(localSettings)}
              savedEndpoints={
                settings?.provider === "openai-compatible"
                  ? getOpenaiCompatibleEndpoints(settings)
                  : []
              }
              keyCheck={keyCheck}
              keyReset={keyReset}
              activeId={localSettings.activeOpenaiCompatibleEndpointId ?? null}
              onChange={handleEndpointsChange}
              whenSettingsSaved={whenAiSettingsSaveSettled}
              reloadSettings={loadSettings}
            />
          </div>
        )}

        {/* Responses API トグル (OpenAI 直 / OpenRouter beta)。openai-compatible は
            エンドポイント単位の apiVariant で指定するためここでは出さない。 */}
        {!runtimeCapabilities.browserDirectAi &&
          localSettings.provider !== "openai-compatible" &&
          isResponsesApiCapableProvider(localSettings.provider) && (
            <SettingRow
              label={t("settings.ai.responsesApiLabel")}
              description={t("settings.ai.responsesApiDesc")}
            >
              <input
                type="checkbox"
                checked={localSettings.modelApiVariant === "responses"}
                onChange={async (e) => {
                  const variant = e.target.checked
                    ? ("responses" as const)
                    : null;
                  const updated = {
                    ...localSettings,
                    modelApiVariant: variant,
                  };
                  setLocalSettings(updated);
                  if (!(await saveSettings(updated))) return;
                  // モデル選択時(handleModelChange)と対称に per-provider 記憶も更新し、
                  // トグル状態が次回の切替→復元でそのまま戻るようにする。await を跨ぐので
                  // stale な localSettings ではなく直前に作った updated を参照する。
                  if (updated.model) {
                    const modelMap = rememberModel(
                      readModelByProvider(
                        settingsStore.get(MODEL_BY_PROVIDER_KEY, "{}"),
                      ),
                      updated.provider,
                      updated.model,
                      variant,
                    );
                    settingsStore.set(
                      MODEL_BY_PROVIDER_KEY,
                      JSON.stringify(modelMap),
                    );
                  }
                }}
                className="h-4 w-4"
              />
            </SettingRow>
          )}

        {/* AI のべりすと: 固定 URL 表示 + サンプリングパラメータ + 構造化出力許可 */}
        {localSettings.provider === "ai-novelist" && (
          <>
            <p className="mb-2 text-xs text-muted-foreground">
              {t("settings.ai.aiNovelistDescBefore")}
              <span className="font-mono">ai-novel.com/account_api.php</span>
              {t("settings.ai.aiNovelistDescAfter")}
            </p>
            <SettingRow label="Base URL (legacy)">
              <span className="text-sm text-muted-foreground font-mono">
                {AINOVERIST_BASE_URL}
              </span>
            </SettingRow>
            <SettingRow label="Base URL (v1)">
              <span className="text-sm text-muted-foreground font-mono">
                {AINOVERIST_V1_BASE_URL}
              </span>
            </SettingRow>
            <SettingRow
              label={t("settings.ai.multilingualMode")}
              description={t("settings.ai.multilingualModeDesc")}
            >
              <input
                type="checkbox"
                checked={localSettings.aiNovelist?.multilingualMode ?? false}
                onChange={async (e) => {
                  const updated = {
                    ...localSettings,
                    aiNovelist: {
                      ...localSettings.aiNovelist,
                      multilingualMode: e.target.checked,
                    },
                  };
                  setLocalSettings(updated);
                  await saveSettings(updated);
                }}
                className="h-4 w-4"
              />
            </SettingRow>
            {!isAinoveristV1Model(
              localSettings.model,
              resolveAinoveristApiVariant(
                localSettings.model,
                models,
                localSettings.modelApiVariant,
              ),
            ) && (
              <div className="mt-3 mb-2">
                <p className="mb-1 text-sm font-medium text-foreground">
                  {t("settings.ai.samplingParameters")}
                </p>
                <p className="mb-2 text-xs text-muted-foreground">
                  {t("settings.ai.samplingParamsDescBefore")}
                  <code className="font-mono">["foo","bar"]</code>
                  {t("settings.ai.samplingParamsDescAfter")}
                </p>
                <div className="space-y-1.5">
                  {AINOVERIST_EXTRA_SAMPLING_KEYS.map((key) =>
                    renderSamplingInput(
                      key,
                      localSettings.aiNovelist?.sampling?.[key],
                      (next) => {
                        if (textBase?.provider !== "ai-novelist") return;
                        const current = textBase.aiNovelist?.sampling ?? {};
                        const merged = { ...current };
                        if (next === undefined) {
                          delete merged[key];
                        } else {
                          merged[key] = next;
                        }
                        const updated = {
                          ...textBase,
                          aiNovelist: {
                            ...textBase.aiNovelist,
                            sampling: merged,
                          },
                        };
                        editText(updated);
                        void saveSettings(updated, true);
                      },
                      () => {
                        /* onBlur は no-op: onChange で同期保存済み */
                      },
                    ),
                  )}
                </div>
              </div>
            )}
            <SettingRow
              label={t("settings.ai.allowStructuredTasks")}
              description={
                isAinoveristV1Model(
                  localSettings.model,
                  resolveAinoveristApiVariant(
                    localSettings.model,
                    models,
                    localSettings.modelApiVariant,
                  ),
                )
                  ? t("settings.ai.structuredTasksV1Note")
                  : t("settings.ai.structuredTasksLegacyNote")
              }
            >
              <input
                type="checkbox"
                checked={
                  localSettings.aiNovelist?.enableStructuredTasks ?? false
                }
                onChange={async (e) => {
                  const updated = {
                    ...localSettings,
                    aiNovelist: {
                      ...localSettings.aiNovelist,
                      enableStructuredTasks: e.target.checked,
                    },
                  };
                  setLocalSettings(updated);
                  await saveSettings(updated);
                }}
                className="h-4 w-4"
              />
            </SettingRow>
          </>
        )}

        {/* CLI プロバイダ: 種別選択 + バイナリ検出 + 接続テスト */}
        {localSettings.provider === "cli" &&
          (() => {
            const cli = localSettings.cli ?? {
              kind: "claude" as CliKind,
              binaryPath: "",
              model: "",
            };
            const updateCliLocal = (patch: Partial<typeof cli>): void => {
              if (textBase?.provider !== "cli") return;
              const current = textBase.cli ?? { kind: "claude" as const };
              if (current.kind !== cli.kind) return;
              editText({ ...textBase, cli: { ...current, ...patch } });
            };
            const updateCli = async (
              patch: Partial<typeof cli>,
            ): Promise<boolean> => {
              const wasCodexAppServer =
                cli.kind === "codex" &&
                cli.codexTransport !== "exec" &&
                cli.codexTransport !== undefined;
              const leavesCodexAppServer =
                (patch.kind !== undefined && patch.kind !== "codex") ||
                (patch.codexTransport !== undefined &&
                  patch.codexTransport === "exec");
              if (wasCodexAppServer && leavesCodexAppServer) {
                const isCurrent = captureShown(localSettings);
                await archiveActiveCodexThreads();
                if (!isCurrent()) return false;
              }
              const updated = {
                ...localSettings,
                cli: { ...cli, ...patch },
              };
              setLocalSettings(updated);
              return saveSettings(updated);
            };
            return (
              <>
                <SettingRow label={t("settings.ai.cliKind")}>
                  <select
                    value={cli.kind}
                    onChange={(e) => {
                      void updateCli({
                        kind: e.target.value as CliKind,
                        // バイナリパス・モデルは CLI 種別に紐づくのでクリアする。
                        // model を残すと、別種別で選んだモデル(例: Codex の
                        // "gpt-5.5")が withCustomCliModel 経由で Claude の
                        // モデル一覧に "(custom)" として漏れ込む。
                        binaryPath: "",
                        model: "",
                      }).then((saved) => {
                        if (saved) handleLoadModels();
                      });
                    }}
                    className="rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
                  >
                    <option value="claude">Claude Code (claude)</option>
                    <option value="codex">Codex CLI (codex)</option>
                    <option value="opencode">OpenCode (opencode)</option>
                  </select>
                </SettingRow>
                {cli.kind === "codex" && (
                  <SettingRow
                    label={t("settings.ai.codexTransport")}
                    description={t("settings.ai.codexTransportDesc")}
                  >
                    <select
                      value={cli.codexTransport ?? "exec"}
                      onChange={(e) =>
                        void updateCli({
                          codexTransport: e.target.value as
                            | "exec"
                            | "app-server"
                            | "auto",
                        }).then((saved) => {
                          if (saved) handleLoadModels();
                        })
                      }
                      className="rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
                    >
                      <option value="exec">codex exec</option>
                      <option value="app-server">Codex App Server</option>
                      <option value="auto">App Server → exec fallback</option>
                    </select>
                  </SettingRow>
                )}
                {cli.kind === "codex" &&
                  cli.codexTransport !== "exec" &&
                  cli.codexTransport !== undefined && (
                    <SettingRow
                      label={t("settings.ai.codexAllowApprovals")}
                      description={t("settings.ai.codexAllowApprovalsDesc")}
                    >
                      <ControlledToggle
                        value={cli.codexAllowApprovals === true}
                        onChange={(value) =>
                          void updateCli({ codexAllowApprovals: value })
                        }
                      />
                    </SettingRow>
                  )}
                <p className="mb-2 text-xs text-muted-foreground">
                  {t("settings.ai.cliAuthNoteBefore")}
                  <code className="font-mono">
                    {cli.kind === "opencode"
                      ? "opencode auth login"
                      : cli.kind === "codex"
                        ? "codex login"
                        : "claude login"}
                  </code>
                  {t("settings.ai.cliAuthNoteAfter")}
                </p>
                <SettingRow
                  label={t("settings.ai.binaryPath")}
                  description={t("settings.ai.binaryPathDesc")}
                >
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={cli.binaryPath ?? ""}
                      onChange={(e) =>
                        updateCliLocal({ binaryPath: e.target.value })
                      }
                      onBlur={saveTextDraft}
                      className="w-72 rounded-md border border-input bg-background px-2 py-1 text-sm font-mono focus:outline-none"
                      placeholder={t("settings.ai.binaryPathPlaceholder", {
                        kind: cli.kind,
                      })}
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const isCurrent = captureShown(localSettings);
                        const path = await detectCliBinary(cli.kind);
                        if (!isCurrent()) return;
                        if (path) {
                          if (!(await updateCli({ binaryPath: path }))) return;
                          handleLoadModels();
                          toast.success(
                            t("settings.ai.detectedToast", { path }),
                          );
                        } else {
                          toast.error(
                            t("settings.ai.cliNotFoundToast", {
                              kind: cli.kind,
                            }),
                          );
                        }
                      }}
                      className="rounded-md border border-border px-2 py-1 text-sm hover:bg-accent"
                    >
                      {t("settings.ai.autoDetect")}
                    </button>
                  </div>
                </SettingRow>
                <SettingRow
                  label={t("settings.ai.model")}
                  description={
                    cli.kind === "claude"
                      ? t("settings.ai.cliModelDescClaude")
                      : t("settings.ai.cliModelDescOther")
                  }
                >
                  <div className="flex gap-2">
                    <ModelPicker
                      models={withCustomCliModel(models, cli.model ?? "")}
                      value={cli.model ?? ""}
                      onChange={(modelId) => void updateCli({ model: modelId })}
                      isLoading={isLoadingModels}
                      placeholder={t("settings.ai.cliDefaultPlaceholder")}
                    />
                    <button
                      type="button"
                      onClick={() => handleLoadModels(true)}
                      disabled={isLoadingModels}
                      className="rounded-md border border-border px-2 py-1 text-sm hover:bg-accent disabled:opacity-50"
                    >
                      {t("settings.ai.refresh")}
                    </button>
                  </div>
                </SettingRow>
                <div className="mt-2">
                  <button
                    type="button"
                    onClick={async () => {
                      const path = cli.binaryPath || cli.kind;
                      try {
                        const version = await testCliConnection(path);
                        toast.success(
                          t("settings.ai.connectionSuccessToast", { version }),
                        );
                      } catch (e) {
                        // A D2a refusal is not a connection failure.
                        toast.error(
                          d2aFailureText(
                            e,
                            t("settings.ai.connectionFailedToast", {
                              error: e instanceof Error ? e.message : String(e),
                            }),
                          ),
                        );
                      }
                    }}
                    disabled={!cli.binaryPath && !cli.kind}
                    className="rounded-md bg-secondary px-3 py-1.5 text-sm text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50"
                  >
                    {t("settings.ai.connectionTestVersion")}
                  </button>
                  {cli.kind === "codex" &&
                    cli.codexTransport !== "exec" &&
                    cli.codexTransport !== undefined && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const status = await testCodexAppServerConnection();
                            toast.success(
                              t("settings.ai.codexAppServerConnected", {
                                status: JSON.stringify(status),
                              }),
                            );
                          } catch (e) {
                            toast.error(
                              d2aFailureText(
                                e,
                                t(
                                  "settings.ai.codexAppServerConnectionFailed",
                                  {
                                    error:
                                      e instanceof Error
                                        ? (cliFailureText(e.message) ??
                                          e.message)
                                        : String(e),
                                  },
                                ),
                              ),
                            );
                          }
                        }}
                        className="ml-2 rounded-md bg-secondary px-3 py-1.5 text-sm text-secondary-foreground hover:bg-secondary/80"
                      >
                        {t("settings.ai.codexAppServerTest")}
                      </button>
                    )}
                </div>
              </>
            );
          })()}

        {/* API Key (openai-compatible はエンドポイント単位でマネージャ内に持つ) */}
        {localSettings.provider !== "ollama" &&
          localSettings.provider !== "cli" &&
          localSettings.provider !== "openai-compatible" && (
            <SettingRow
              label={t("settings.ai.apiKey")}
              description={
                localSettings.provider === "ai-novelist"
                  ? t("settings.ai.apiKeyDescAiNovelist")
                  : undefined
              }
            >
              {hasApiKey ? (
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
                    onClick={handleDeleteKey}
                    className="rounded-md border border-destructive px-2 py-1 text-xs text-destructive hover:bg-destructive/10"
                  >
                    {t("settings.ai.deleteKey")}
                  </button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <div className="relative">
                    <input
                      type={showKey ? "text" : "password"}
                      value={
                        apiKeyInput?.provider === localSettings.provider
                          ? apiKeyInput.value
                          : ""
                      }
                      onChange={(e) =>
                        setApiKeyInput({
                          provider: localSettings.provider,
                          value: e.target.value,
                        })
                      }
                      onKeyDown={(e) => e.key === "Enter" && handleSaveKey()}
                      className="w-40 rounded-md border border-input bg-background px-2 py-1 pr-8 text-sm focus:outline-none"
                      placeholder="sk-..."
                    />
                    <button
                      type="button"
                      onClick={() => setShowKey(!showKey)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-muted-foreground"
                    >
                      {showKey
                        ? t("settings.ai.hideKey")
                        : t("settings.ai.showKey")}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={handleSaveKey}
                    className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground hover:bg-primary/90"
                  >
                    {t("settings.ai.saveKey")}
                  </button>
                </div>
              )}
            </SettingRow>
          )}
      </SettingSection>

      {/* Models */}
      <SettingSection title={t("settings.ai.models")}>
        {(() => {
          const grouped = groupModelsByDeveloper(models);
          const devLabel = (dev: string) =>
            dev
              ? dev.charAt(0).toUpperCase() + dev.slice(1)
              : t("common.other");
          const whitelist: string[] = (() => {
            try {
              return JSON.parse(settingsStore.get("ai.modelWhitelist") || "[]");
            } catch {
              return [];
            }
          })();
          const handleWhitelistToggle = (modelId: string, add: boolean) => {
            const current: string[] = (() => {
              try {
                return JSON.parse(
                  settingsStore.get("ai.modelWhitelist") || "[]",
                );
              } catch {
                return [];
              }
            })();
            const next = add
              ? [...current, modelId]
              : current.filter((id) => id !== modelId);
            settingsStore.set("ai.modelWhitelist", JSON.stringify(next));
          };
          const selectedOllamaModel =
            localSettings.provider === "ollama"
              ? models.find(
                  (model) =>
                    normalizeOllamaModelId(model.id) ===
                    normalizeOllamaModelId(localSettings.model),
                )
              : undefined;
          const modelMaximum = selectedOllamaModel?.contextLength;
          const detectedOllamaContextRaw =
            selectedOllamaModel?.effectiveContextLength;
          const detectedOllamaContext =
            detectedOllamaContextRaw && modelMaximum
              ? Math.min(detectedOllamaContextRaw, modelMaximum)
              : detectedOllamaContextRaw;
          const ollamaContextSettingKeys = localSettings.model
            ? ollamaContextLengthSettingKeys(
                localSettings.ollamaEndpoint,
                localSettings.model,
              )
            : [];
          const declaredOllamaContextRaw = ollamaContextSettingKeys
            .map((key) => localSettings.ollamaContextLengths?.[key])
            .find((value) => value !== undefined);
          const declaredOllamaContext =
            declaredOllamaContextRaw && modelMaximum
              ? Math.min(declaredOllamaContextRaw, modelMaximum)
              : declaredOllamaContextRaw;
          const usableOllamaContext =
            detectedOllamaContext ?? declaredOllamaContext;
          const usableOllamaContextSource = detectedOllamaContext
            ? selectedOllamaModel?.effectiveContextSource
            : declaredOllamaContext
              ? "settings"
              : undefined;

          return (
            <>
              {localSettings.provider !== "cli" && (
                <SettingRow label={t("settings.ai.defaultChatModel")}>
                  <div className="flex gap-2">
                    <ModelPicker
                      models={models}
                      value={localSettings.model}
                      onChange={handleModelChange}
                      isLoading={isLoadingModels}
                    />
                    <button
                      type="button"
                      onClick={() => handleLoadModels(true)}
                      disabled={isLoadingModels}
                      className="rounded-md border border-border px-2 py-1 text-sm hover:bg-accent disabled:opacity-50"
                    >
                      {t("settings.ai.refresh")}
                    </button>
                  </div>
                </SettingRow>
              )}

              {localSettings.provider === "ollama" && (
                <SettingRow
                  label={t("settings.ai.ollamaEffectiveContext")}
                  description={t("settings.ai.ollamaEffectiveContextDesc")}
                >
                  <div className="w-80 space-y-1.5">
                    <input
                      type="number"
                      min={1}
                      step={1024}
                      max={modelMaximum}
                      value={
                        localSettings.model ? (declaredOllamaContext ?? "") : ""
                      }
                      onChange={(event) =>
                        handleOllamaContextLengthChange(event.target.value)
                      }
                      onBlur={handleSaveOllamaContextLength}
                      disabled={!localSettings.model}
                      aria-label={t("settings.ai.ollamaEffectiveContext")}
                      placeholder={t(
                        "settings.ai.ollamaEffectiveContextPlaceholder",
                      )}
                      className="w-40 rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none disabled:opacity-50"
                    />
                    <p className="text-xs text-muted-foreground">
                      {selectedOllamaModel?.contextLength
                        ? t("settings.ai.ollamaModelMaximumValue", {
                            value:
                              selectedOllamaModel.contextLength.toLocaleString(),
                          })
                        : t("settings.ai.ollamaModelMaximumUnknown")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {usableOllamaContext
                        ? t("settings.ai.ollamaEffectiveContextValue", {
                            value: usableOllamaContext.toLocaleString(),
                            source:
                              usableOllamaContextSource === "runner"
                                ? t("settings.ai.ollamaContextSourceRunner")
                                : usableOllamaContextSource ===
                                    "model-parameter"
                                  ? t(
                                      "settings.ai.ollamaContextSourceModelParameter",
                                    )
                                  : t(
                                      "settings.ai.ollamaContextSourceSettings",
                                    ),
                          })
                        : t("settings.ai.ollamaEffectiveContextUnknown")}
                    </p>
                  </div>
                </SettingRow>
              )}

              {/* 旧 ai.inlineModel / ai.sessionTitleModel ピッカーは「機能別モデル
                  (ロール)」セクションの role.inline / role.cheap に吸収・撤去した
                  (値は migrateModelRoleKeys が移送)。 */}

              {/* Model whitelist */}
              {models.length > 0 && (
                <div className="mt-3">
                  <p className="mb-1 text-sm font-medium text-foreground">
                    {t("settings.ai.modelWhitelist")}
                  </p>
                  <p className="mb-2 text-xs text-muted-foreground">
                    {t("settings.ai.modelWhitelistDesc")}
                  </p>
                  <input
                    type="search"
                    value={whitelistFilter}
                    onChange={(e) => setWhitelistFilter(e.target.value)}
                    placeholder={t("settings.ai.modelWhitelistSearch")}
                    className="mb-1.5 w-full rounded-md border border-input bg-background px-2 py-1 text-xs focus:outline-none"
                  />
                  <div className="max-h-48 overflow-y-auto rounded-md border border-border bg-muted/30 p-2">
                    {(() => {
                      const q = whitelistFilter.trim().toLowerCase();
                      const filteredGrouped = q
                        ? grouped
                            .map(
                              ([dev, devModels]) =>
                                [
                                  dev,
                                  devModels.filter(
                                    (m) =>
                                      (m.name || m.id)
                                        .toLowerCase()
                                        .includes(q) ||
                                      dev.toLowerCase().includes(q),
                                  ),
                                ] as [string, typeof devModels],
                            )
                            .filter(([, devModels]) => devModels.length > 0)
                        : grouped;
                      if (filteredGrouped.length === 0) {
                        return (
                          <p className="px-1.5 py-2 text-xs text-muted-foreground">
                            {t("settings.ai.modelWhitelistNoResults")}
                          </p>
                        );
                      }
                      return filteredGrouped.map(([dev, devModels]) => (
                        <div key={dev || "__other"}>
                          {grouped.length > 1 && (
                            <div className="px-1.5 pb-0.5 pt-2 first:pt-0 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                              {devLabel(dev)}
                            </div>
                          )}
                          {devModels.map((m) => (
                            <label
                              key={m.id}
                              className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-accent"
                            >
                              <input
                                type="checkbox"
                                checked={whitelist.includes(m.id)}
                                onChange={(e) =>
                                  handleWhitelistToggle(m.id, e.target.checked)
                                }
                                className="h-3 w-3 shrink-0"
                              />
                              <span className="truncate">{m.name || m.id}</span>
                            </label>
                          ))}
                        </div>
                      ));
                    })()}
                  </div>
                </div>
              )}
            </>
          );
        })()}

        {/* Thinking toggle + reasoning effort — thinking対応モデル選択時のみ表示 */}
        {localSettings.model &&
          (() => {
            const selectedApiVariant = resolveAinoveristApiVariant(
              localSettings.model,
              models,
              localSettings.modelApiVariant,
            );
            const caps = resolveModelCapabilities(
              localSettings.model,
              localSettings,
              selectedApiVariant,
            );
            const canThink =
              caps.supportsAdaptiveThinking ||
              caps.supportsThinking ||
              caps.supportsReasoning;
            if (!canThink) return null;
            // 常時推論モデルはトグルを ON 固定・操作不可にする。
            const reasoningLockedOn =
              caps.supportsReasoning && caps.canDisableReasoning === false;
            const thinkingOn =
              reasoningLockedOn || localSettings.thinkingEnabled;
            const effortValues = caps.reasoningEffortValues ?? [
              "low",
              "medium",
              "high",
            ];
            return (
              <>
                <SettingRow
                  label={t("settings.ai.thinkingMode")}
                  description={
                    reasoningLockedOn
                      ? t("chat.thinkingAlwaysOn")
                      : t("settings.ai.thinkingModeDesc")
                  }
                >
                  <Switch
                    checked={thinkingOn}
                    onCheckedChange={() => void handleThinkingToggle()}
                    disabled={reasoningLockedOn}
                    title={
                      reasoningLockedOn ? t("chat.thinkingAlwaysOn") : undefined
                    }
                  />
                </SettingRow>
                {caps.supportsReasoning && (
                  <SettingRow
                    label={t("settings.ai.reasoningEffort")}
                    description={t("settings.ai.reasoningEffortDesc")}
                  >
                    <select
                      value={localSettings.reasoningEffortOverride ?? ""}
                      disabled={effortValues.length <= 1}
                      onChange={async (e) => {
                        const v = e.target.value;
                        const updated = {
                          ...localSettings!,
                          reasoningEffortOverride:
                            v === "" ? null : (v as "low" | "medium" | "high"),
                        };
                        setLocalSettings(updated);
                        await saveSettings(updated);
                      }}
                      className="rounded-md border border-input bg-background px-2 py-1 text-sm disabled:opacity-50"
                    >
                      <option value="">
                        {t("settings.ai.reasoningEffortAuto")}
                      </option>
                      {effortValues.map((lvl) => (
                        <option key={lvl} value={lvl}>
                          {lvl}
                        </option>
                      ))}
                    </select>
                  </SettingRow>
                )}
              </>
            );
          })()}

        {/* OpenRouter provider pin (OpenRouter 選択時のみ) */}
        {localSettings.provider === "openrouter" && (
          <SettingRow
            label="Provider pin"
            description={t("settings.ai.providerPinDesc")}
          >
            <select
              value={localSettings.openrouterProviderPin ?? ""}
              onChange={async (e) => {
                const v = e.target.value;
                const updated = {
                  ...localSettings!,
                  openrouterProviderPin: v === "" ? null : v,
                };
                setLocalSettings(updated);
                await saveSettings(updated);
              }}
              className="rounded-md border border-input bg-background px-2 py-1 text-sm"
            >
              <option value="">{t("settings.ai.providerPinNone")}</option>
              {getOpenrouterProviderPins().map((p) => (
                <option key={p.slug} value={p.slug}>
                  {p.label}
                </option>
              ))}
            </select>
          </SettingRow>
        )}

        {/* OpenRouter Fusion (マルチモデル合議) — model="openrouter/fusion" 選択時に適用。
            FusionSettingsSection は横幅いっぱいのパネルなので、SettingRow(値は右側の
            flex-shrink-0 列)に入れると説明列(flex-1 min-w-0)が 0 幅まで潰され、説明文が
            1 文字ずつ折り返されて縦書きのようになる。ラベル+説明を上に積み、パネルを全幅で
            描画するブロックレイアウトにする。 */}
        {localSettings.provider === "openrouter" && (
          <div className="rounded px-1 py-1.5">
            <div className="text-sm text-foreground">
              {t("settings.ai.fusionLabel")}
            </div>
            <div className="mb-2 mt-0.5 text-xs text-muted-foreground">
              {t("settings.ai.fusionDesc")}
            </div>
            <FusionSettingsSection
              value={localSettings.fusion}
              activeModel={localSettings.model}
              models={models}
              isLoadingModels={isLoadingModels}
              onChange={async (next) => {
                const updated = { ...localSettings!, fusion: next };
                setLocalSettings(updated);
                await saveSettings(updated);
              }}
            />
          </div>
        )}

        {/* Tool call protocol (HTTP OpenAI 互換プロバイダのみ。Anthropic / CLI は native 固定) */}
        {localSettings.provider !== "anthropic" &&
          localSettings.provider !== "cli" && (
            <SettingRow
              label="Tool call protocol"
              description={t("settings.ai.toolProtocolDesc")}
            >
              <select
                value={localSettings.toolProtocolMode ?? "auto"}
                onChange={async (e) => {
                  const updated = {
                    ...localSettings!,
                    toolProtocolMode: e.target.value as ToolProtocolMode,
                  };
                  setLocalSettings(updated);
                  await saveSettings(updated);
                }}
                className="rounded-md border border-input bg-background px-2 py-1 text-sm"
              >
                <option value="auto">
                  {t("settings.ai.toolProtocolAuto")}
                </option>
                <option value="native">native</option>
                <option value="hermes">hermes</option>
              </select>
            </SettingRow>
          )}

        {/* モデル情報の自動更新（Electron のみ）。取得先と、止めたときの挙動を説明文で開示する。 */}
        {isElectron() && (
          <SettingRow
            label={t("settings.ai.modelInfoAutoUpdate")}
            description={t("settings.ai.modelInfoAutoUpdateDesc")}
          >
            <Switch
              checked={localSettings.modelInfoAutoUpdate !== false}
              onCheckedChange={async (checked) => {
                // 明示の切替の経路だけが変える（完全な設定の save には載せない）。
                try {
                  await setModelInfoAutoUpdate(checked);
                  setLocalSettings((s) =>
                    s ? { ...s, modelInfoAutoUpdate: checked } : s,
                  );
                } catch (error) {
                  checkKeyInputs();
                  toast.error(
                    t("settings.ai.modelInfoAutoUpdateSaveFailed", {
                      message: String(error),
                    }),
                  );
                }
              }}
              aria-label={t("settings.ai.modelInfoAutoUpdate")}
            />
          </SettingRow>
        )}

        {/* Test connection (CLI は専用ボタンが上にあるためここでは非表示) */}
        {localSettings.provider !== "cli" && (
          <div className="mt-2">
            <button
              type="button"
              onClick={testConnection}
              disabled={
                isTestingConnection ||
                !localSettings.model ||
                (!hasApiKey &&
                  localSettings.provider !== "ollama" &&
                  localSettings.provider !== "openai-compatible")
              }
              className="rounded-md bg-secondary px-3 py-1.5 text-sm text-secondary-foreground hover:bg-secondary/80 disabled:opacity-50"
            >
              {isTestingConnection
                ? t("settings.ai.testing")
                : t("settings.ai.testConnection")}
            </button>
            {connectionTestResult && (
              <p
                className={`mt-1.5 flex items-center gap-1 text-sm ${
                  connectionTestResult.success
                    ? "text-green-600"
                    : "text-destructive"
                }`}
              >
                {connectionTestResult.success ? (
                  <Check
                    className="h-3.5 w-3.5 shrink-0"
                    strokeWidth={3}
                    aria-hidden
                  />
                ) : (
                  <X className="h-3.5 w-3.5 shrink-0" aria-hidden />
                )}
                <span>
                  {connectionTestResult.success
                    ? connectionTestResult.message
                    : d2aMessageText(connectionTestResult.message)}
                </span>
              </p>
            )}
          </div>
        )}
      </SettingSection>

      {/* 機能別モデル（ロール単位）— 各 AI 経路を 7 意味ロールに束ねてモデル指定。
          空 = 既定チャットモデルにフォールバック。解決は modelRouting.ts が正本。 */}
      <SettingSection title={t("settings.ai.roleModel.title")}>
        <p className="mb-3 text-xs text-muted-foreground">
          {t("settings.ai.roleModel.intro")}
        </p>
        <div className="space-y-4">
          {(() => {
            const whitelist: string[] = (() => {
              try {
                return JSON.parse(
                  settingsStore.get("ai.modelWhitelist") || "[]",
                );
              } catch {
                return [];
              }
            })();
            const inWhitelist = applyModelWhitelistToModels(models, whitelist);
            return MODEL_ROLES.map((role) => (
              <RoleModelRow
                key={role}
                role={role}
                activeProvider={localSettings.provider}
                activeModels={inWhitelist}
                sections={roleCatalog.sections}
                isLoadingModels={isLoadingModels}
                catalogLoading={roleCatalog.loading}
              />
            ));
          })()}
        </div>
        {/* 発火条件は reader モデルの直下にまとめ、モデルと挙動を続けて設定できるようにする。 */}
        <SettingSection title={t("settings.ai.liveReader.title")}>
          <SettingRow
            label={t("settings.ai.liveReader.triggerMode")}
            description={t("settings.ai.liveReader.triggerModeDesc")}
          >
            <SettingDropdown
              settingKey="ai.liveReaderTriggerMode"
              defaultValue={LIVE_READER_DEFAULT_TRIGGER_MODE}
              options={[
                {
                  value: "characters",
                  label: t("settings.ai.liveReader.modeCharacters"),
                },
                {
                  value: "sentence",
                  label: t("settings.ai.liveReader.modeSentence"),
                },
                {
                  value: "paragraph",
                  label: t("settings.ai.liveReader.modeParagraph"),
                },
                {
                  value: "idle",
                  label: t("settings.ai.liveReader.modeIdle"),
                },
              ]}
            />
          </SettingRow>
          <SettingRow
            label={t("settings.ai.liveReader.threshold")}
            description={t("settings.ai.liveReader.thresholdDesc")}
            disabled={liveReaderTriggerMode !== "characters"}
          >
            <SettingNumberInput
              settingKey="ai.liveReaderThreshold"
              min={LIVE_READER_THRESHOLD_MIN_CHARS}
              max={LIVE_READER_THRESHOLD_MAX_CHARS}
              defaultValue={LIVE_READER_MIN_PENDING_CHARS}
              unit={t("settings.ai.liveReader.charsUnit")}
              disabled={liveReaderTriggerMode !== "characters"}
            />
          </SettingRow>
        </SettingSection>
        <p className="mt-3 text-xs text-muted-foreground">
          {t("settings.ai.roleModel.cacheNote")}
        </p>
      </SettingSection>

      {/* Web 検索 (RAG) ドメイン制御 (global) — RAG 対応プロバイダのみ表示 */}
      {!runtimeCapabilities.browserDirectAi &&
        isRagCapableProvider(localSettings.provider) &&
        (() => {
          const mode = settingsStore.get("ai.webSearch.domainMode", "off");
          const domainsJson = settingsStore.get("ai.webSearch.domains", "[]");
          const domainsTextValue =
            webSearchDomainsText ??
            (() => {
              try {
                const a = JSON.parse(domainsJson);
                return Array.isArray(a) ? a.join("\n") : "";
              } catch {
                return "";
              }
            })();
          const persistDomains = () => {
            // wire 側と同じ正規化を使い、表示と実際に送る値の乖離を防ぐ。
            const arr = normalizeDomainList(domainsTextValue.split("\n"));
            settingsStore.set("ai.webSearch.domains", JSON.stringify(arr));
            // null に戻して次の描画で store の正規化済み値から再導出させる。
            setWebSearchDomainsText(null);
          };
          // 正規化後に残るドメイン数（allow が空＝fail-open 判定に使う）。
          const effectiveDomainCount = normalizeDomainList(
            domainsTextValue.split("\n"),
          ).length;
          const maxTokensSet =
            Number(settingsStore.get("ai.webSearch.maxContentTokens", "")) > 0;
          // exa 強制・content cap・未検証警告は OpenRouter 経路のみ。Anthropic は
          // native web_search でドメイン制御を検証済み（exa 非経由・追加課金なし）。
          const isOpenRouter = localSettings.provider === "openrouter";
          const forcesExa = isOpenRouter && (mode !== "off" || maxTokensSet);
          return (
            <SettingSection title={t("settings.ai.webSearch.title")}>
              <p className="mb-2 text-xs text-muted-foreground">
                {t("settings.ai.webSearch.providerNote")}
              </p>
              {/* 第三者送信の永続的・SR可読な開示（security review F-1）。 */}
              <p className="mb-2 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-500">
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  aria-hidden
                />
                <span>{t("settings.ai.webSearch.privacyNote")}</span>
              </p>
              <SettingRow
                label={t("settings.ai.webSearch.domainMode")}
                description={t("settings.ai.webSearch.domainModeDesc")}
              >
                <select
                  value={mode}
                  onChange={(e) =>
                    settingsStore.set("ai.webSearch.domainMode", e.target.value)
                  }
                  className="rounded-md border border-input bg-background px-2 py-1 text-sm"
                >
                  <option value="off">
                    {t("settings.ai.webSearch.domainModeOff")}
                  </option>
                  <option value="allow">
                    {t("settings.ai.webSearch.domainModeAllow")}
                  </option>
                  <option value="block">
                    {t("settings.ai.webSearch.domainModeBlock")}
                  </option>
                </select>
              </SettingRow>
              {mode !== "off" && (
                <SettingRow
                  label={t("settings.ai.webSearch.domains")}
                  description={t("settings.ai.webSearch.domainsDesc")}
                >
                  <textarea
                    value={domainsTextValue}
                    onChange={(e) => setWebSearchDomainsText(e.target.value)}
                    onBlur={persistDomains}
                    rows={4}
                    className="w-72 rounded-md border border-input bg-background px-2 py-1 text-sm font-mono focus:outline-none"
                    placeholder={t("settings.ai.webSearch.domainsPlaceholder")}
                  />
                </SettingRow>
              )}
              {/* allow リストが空 = fail-open（全 Web 検索）の注意喚起。 */}
              {mode === "allow" && effectiveDomainCount === 0 && (
                <p className="-mt-1 mb-1 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-500">
                  <AlertTriangle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden
                  />
                  <span>{t("settings.ai.webSearch.allowEmptyWarning")}</span>
                </p>
              )}
              {/* content cap は OpenRouter(exa) 専用。Anthropic には対応フィールド無し。 */}
              {isOpenRouter && (
                <SettingRow
                  label={t("settings.ai.webSearch.maxContentTokens")}
                  description={t("settings.ai.webSearch.maxContentTokensDesc")}
                >
                  <input
                    type="number"
                    min={1}
                    value={settingsStore.get(
                      "ai.webSearch.maxContentTokens",
                      "",
                    )}
                    onChange={(e) =>
                      settingsStore.set(
                        "ai.webSearch.maxContentTokens",
                        e.target.value,
                      )
                    }
                    className="w-32 rounded-md border border-input bg-background px-2 py-1 text-sm focus:outline-none"
                    placeholder="4000"
                  />
                </SettingRow>
              )}
              {forcesExa && (
                <p className="mt-2 flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-500">
                  <AlertTriangle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden
                  />
                  <span>{t("settings.ai.webSearch.unverifiedNote")}</span>
                </p>
              )}
            </SettingSection>
          );
        })()}

      <SettingScopeHeader title={t("settings.scopeProject")} />
      {/* AI 使用ポリシー + AI 作品設定（旧 Project タブから集約）。 */}
      <AiProjectSettings />

      {/* ⑦ プロンプト再利用ライブラリ（per-project）。 */}
      <PromptLibrarySection />

      {/* Context budget */}
      <SettingSection title={t("settings.ai.contextBudget")}>
        <div className="space-y-2">
          {budgetValues.map((layer) => (
            <div key={layer.key} className="flex items-center gap-3">
              <span className="w-36 text-xs text-muted-foreground">
                {layer.label}
              </span>
              <input
                type="range"
                min={layer.min}
                max={60}
                step={1}
                value={layer.value}
                onChange={(e) => settingsStore.set(layer.key, e.target.value)}
                className="h-1.5 w-24 cursor-pointer appearance-none rounded-full bg-muted accent-primary"
              />
              <span className="w-8 text-right text-xs tabular-nums">
                {layer.value}%
              </span>
            </div>
          ))}
          <div
            className={`mt-2 text-right text-xs tabular-nums ${
              budgetError
                ? "font-semibold text-destructive"
                : "text-muted-foreground"
            }`}
          >
            {budgetError
              ? t("settings.ai.budgetOverflow", { total: budgetTotal })
              : t("settings.ai.budgetTotal", { total: budgetTotal })}
          </div>
          <button
            type="button"
            onClick={() => {
              BUDGET_LAYERS.forEach((l) =>
                settingsStore.set(l.key, String(l.default)),
              );
            }}
            className="mt-1 text-xs text-muted-foreground underline hover:text-foreground"
          >
            {t("settings.ai.resetBudget")}
          </button>
        </div>
      </SettingSection>

      {/* Beat AI integration (Phase C) */}
      <SettingSection title={t("settings.ai.beat.title")}>
        <div className="space-y-3">
          <SettingRow
            label={t("settings.ai.beat.injectIntoContext.label")}
            description={t("settings.ai.beat.injectIntoContext.description")}
          >
            <SettingToggle
              settingKey="beat.injectIntoContext"
              defaultValue={true}
            />
          </SettingRow>
          <SettingRow
            label={t("settings.ai.beat.inferRoles.label")}
            description={t("settings.ai.beat.inferRoles.description")}
          >
            <SettingToggle settingKey="beat.inferRoles" defaultValue={true} />
          </SettingRow>
          <SettingRow
            label={t("settings.ai.beat.confidenceThreshold.label")}
            description={t("settings.ai.beat.confidenceThreshold.description")}
          >
            <div className="flex items-center gap-3">
              <input
                type="range"
                min={50}
                max={95}
                step={5}
                value={Math.round(
                  settingsStore.getNumber(
                    "beat.roleInferenceConfidenceThreshold",
                    0.7,
                  ) * 100,
                )}
                onChange={(e) =>
                  settingsStore.set(
                    "beat.roleInferenceConfidenceThreshold",
                    String(parseInt(e.target.value) / 100),
                  )
                }
                className="h-1.5 w-24 cursor-pointer appearance-none rounded-full bg-muted accent-primary"
              />
              <span className="w-10 text-right text-xs tabular-nums">
                {Math.round(
                  settingsStore.getNumber(
                    "beat.roleInferenceConfidenceThreshold",
                    0.7,
                  ) * 100,
                )}
                %
              </span>
            </div>
          </SettingRow>
        </div>
      </SettingSection>

      {/* 作中年表スナップショットの AI 文脈注入 (Phase 1) */}
      <SettingSection title={t("settings.ai.chronicle.title")}>
        <SettingRow
          label={t("settings.ai.chronicle.enabled.label")}
          description={t("settings.ai.chronicle.enabled.description")}
        >
          <SettingToggle
            settingKey="aiPrompt.chronicle.enabled"
            defaultValue={true}
          />
        </SettingRow>
      </SettingSection>

      {/* AI プロンプト追記カスタマイズ (Phase 0) — 各機能の組み込みプロンプトに追記 */}
      <SettingSection title={t("settings.ai.promptCustom.title")}>
        <p className="mb-3 text-xs text-muted-foreground">
          {t("settings.ai.promptCustom.intro")}
        </p>
        <div className="space-y-4">
          {PROMPT_CUSTOM_SLOTS.map((slot) => {
            const key = `aiPrompt.custom.${slot}`;
            return (
              <div key={slot}>
                <div className="mb-1 text-sm">
                  {t(`settings.ai.promptCustom.${slot}.label`)}
                </div>
                <div className="mb-1 text-xs text-muted-foreground">
                  {t(`settings.ai.promptCustom.${slot}.description`)}
                </div>
                <SettingTextarea
                  value={settingsStore.get(key, "")}
                  onChange={(v) => settingsStore.set(key, v)}
                  placeholder={t(
                    `settings.ai.promptCustom.${slot}.placeholder`,
                  )}
                  rows={4}
                  maxLength={2000}
                />
              </div>
            );
          })}
        </div>
      </SettingSection>

      {/* A/B 比較 (③) 設定 — 実体は ab-test feature に閉じる */}
      <AbTestSection />

      <McpIntegrationSection />
    </div>
  );
}
