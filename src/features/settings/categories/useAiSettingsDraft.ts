import { useEffect, useRef, useState } from "react";
import { notifyAiSaveFailure } from "@/features/chat/aiSettingsWriteback";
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
        setTextSave(null);
        // 競合は通知済み。読み直した値が反映されていればそちらを優先する。
        if (!saved)
          setLocalSettings((shown) => (shown === next ? settings : shown));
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
      return notifyAiSaveFailure();
    }
  }

  return {
    localSettings,
    setLocalSettings,
    saveSettings,
    unsaved: textSave === "failed",
  };
}
