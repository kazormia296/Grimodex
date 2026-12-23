import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { hasIpcErrorCode } from "@/lib/ipcOutcome";
import {
  AI_KEY_DESTINATION_CHANGED,
  AI_SETTINGS_CONFLICT,
  sameAiSettingsValue,
} from "@/../electron/shared/aiSettingsRoute";
import * as api from "./api";
import { DEFAULT_AI_SETTINGS, type AiSettings } from "./types";

let latest: { settings: AiSettings } | undefined;
let confirmed: AiSettings | undefined;

function settingsBaseline(current: () => AiSettings | null): AiSettings {
  return latest?.settings ?? current() ?? DEFAULT_AI_SETTINGS;
}

/** 待ちをまたぐ操作用。画面が保存待ちの値より古いか、待つ間に値が変われば false を返す。 */
export function captureAiSettingsBaseline(
  shown: AiSettings,
  current: () => AiSettings | null,
): () => boolean {
  const stale = latest && !sameAiSettingsValue(shown, latest.settings);
  const before = settingsBaseline(current);
  return () => {
    // 「モデル情報の自動更新」は完全な保存では変わらないので比べない。
    const { modelInfoAutoUpdate } = before;
    const now = { ...settingsBaseline(current), modelInfoAutoUpdate };
    return !stale && sameAiSettingsValue(before, now);
  };
}

export function notifyAiSaveFailure(): false {
  toast.error(i18next.t("common.saveFailed"));
  return false;
}

export function showAiSettingsConflict() {
  toast.error(i18next.t("settings.ai.connectionSettingsConflict"), {
    id: "ai-connection-settings-conflict",
  });
}

export function handleAiKeyDestinationChanged(error: unknown): boolean {
  if (!hasIpcErrorCode(error, AI_KEY_DESTINATION_CHANGED)) return false;
  showAiSettingsConflict();
  return true;
}

export function queueAiSettingsWriteback(
  settings: AiSettings,
  tail: Promise<void>,
  current: () => AiSettings | null,
  publish: (
    settings: AiSettings,
    isLatest: () => boolean,
    recovered: boolean,
  ) => Promise<void>,
): Promise<boolean> {
  // Capture the submission chain now, including writes still waiting on IPC.
  const before = settingsBaseline(current);
  const write = { settings };
  latest = write;
  return tail.then(async () => {
    const isLatest = () => latest === write;
    try {
      let saved = true;
      try {
        const result = await api.saveAiSettings(settings, before);
        // 返り値が無い経路では、呼び手の古い値で「モデル情報の自動更新」の表示を戻さない。
        confirmed = result ?? {
          ...settings,
          modelInfoAutoUpdate:
            current()?.modelInfoAutoUpdate ?? settings.modelInfoAutoUpdate,
        };
      } catch (error) {
        if (!hasIpcErrorCode(error, AI_SETTINGS_CONFLICT)) {
          if (isLatest() && confirmed)
            await publish(confirmed, isLatest, false);
          throw error;
        }
        showAiSettingsConflict();
        if (isLatest()) {
          // 競合は通知済み。読み直せない場合も保存成功として扱わない。
          try {
            confirmed = await api.getAiSettings();
          } catch {
            return false;
          }
        }
        saved = false;
      }
      if (isLatest() && confirmed) await publish(confirmed, isLatest, !saved);
      return saved;
    } finally {
      if (isLatest()) {
        latest = undefined;
        confirmed = undefined;
      }
    }
  });
}
