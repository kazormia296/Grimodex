import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAiSettingsStore } from "@/features/chat/store";
import i18next from "@/lib/i18n";
import type { AiSettings } from "@/features/chat/types";

export function useAiSettingsDraft(
  settings: AiSettings | null,
  persist: (next: AiSettings) => Promise<boolean>,
) {
  const [localSettings, setLocalSettings] = useState(settings);
  const [textSave, setTextSave] = useState<"pending" | "failed" | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    // 連続入力中は、一つ前の保存の確定値で入力欄を上書きしない。
    if (!textSave) setLocalSettings(settings);
  }, [settings, textSave]);

  async function saveSettings(next: AiSettings, keepText = false) {
    const attempt = ++latest.current;
    if (keepText) setTextSave("pending");
    try {
      const saved = await persist(next);
      if (attempt === latest.current) {
        // 競合の通知は済んでいる。読み直しで store が更新されなければ入力を残す。
        if (
          !saved &&
          keepText &&
          useAiSettingsStore.getState().settings === settings
        ) {
          setTextSave("failed");
        } else {
          setTextSave(null);
          if (!saved)
            setLocalSettings((shown) => (shown === next ? settings : shown));
        }
      }
      return saved;
    } catch {
      if (attempt === latest.current) {
        if (keepText || textSave) setTextSave("failed");
        if (!keepText) {
          const previous = textSave ? localSettings : settings;
          setLocalSettings((shown) => (shown === next ? previous : shown));
        }
      }
      toast.error(i18next.t("common.saveFailed"), {
        id: "ai-settings-save-failed",
      });
      return false;
    }
  }

  return {
    localSettings,
    setLocalSettings,
    saveSettings,
    unsaved: textSave === "failed",
  };
}
