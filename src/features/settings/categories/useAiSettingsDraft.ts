import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { showAiSettingsConflict } from "@/features/chat/aiSettingsWriteback";
import {
  getAiSettingsWriteGeneration,
  useAiSettingsStore,
  whenAiSettingsSaveSettled,
} from "@/features/chat/store";
import i18next from "@/lib/i18n";
import type { AiSettings } from "@/features/chat/types";
import { applyDraftEdits, sameConnection } from "./aiSettingsDraft";

type TextSave = "editing" | "pending" | "failed" | "conflict";

async function reloadSettings() {
  const result = await useAiSettingsStore.getState().loadSettings();
  // 読み直しの途中で同じ画面の保存が始まると、store は読込結果を捨てる。
  await whenAiSettingsSaveSettled();
  return result;
}

function showSaveFailed() {
  toast.error(i18next.t("common.saveFailed"), {
    id: "ai-settings-save-failed",
  });
}

export function useAiSettingsDraft(
  settings: AiSettings | null,
  persist: (next: AiSettings) => Promise<boolean>,
) {
  const [localSettings, setLocalSettings] = useState(settings);
  const [textSave, setTextSave] = useState<TextSave | null>(null);
  const baseline = useRef<AiSettings | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    // 連続入力中は、一つ前の保存の確定値で入力欄を上書きしない。
    if (!textSave) setLocalSettings(settings);
  }, [settings, textSave]);

  useEffect(
    () => () => {
      ++latest.current;
    },
    [],
  );

  async function resetDraft() {
    const attempt = ++latest.current;
    const write = getAiSettingsWriteGeneration();
    const isCurrent = () =>
      attempt === latest.current && write === getAiSettingsWriteGeneration();
    try {
      if ((await reloadSettings()) === "superseded") return false;
    } catch {
      if (isCurrent()) showSaveFailed();
      return false;
    }
    if (!isCurrent()) return false;
    const current = useAiSettingsStore.getState().settings;
    if (!current) {
      showSaveFailed();
      return false;
    }
    baseline.current = null;
    setTextSave(null);
    setLocalSettings(current);
    return true;
  }

  function editText(next: AiSettings) {
    ++latest.current;
    if (!baseline.current || textSave === "conflict")
      baseline.current = settings;
    setLocalSettings(next);
    if (textSave !== "failed") setTextSave("editing");
  }

  async function saveSettings(next: AiSettings, keepText = false) {
    const attempt = ++latest.current;
    const retry = textSave === "failed" || textSave === "conflict";
    if (keepText) baseline.current ??= settings;
    let current = settings;
    try {
      const before = baseline.current;
      if (before && retry && current && sameConnection(before, current)) {
        // まだこの画面に届いていない変更も、保存の前に確認する。
        await reloadSettings();
        if (attempt !== latest.current) return false;
        current = useAiSettingsStore.getState().settings;
      }
      if (before && (!current || !sameConnection(before, current))) {
        if (!keepText) setLocalSettings(localSettings);
        setTextSave("conflict");
        showAiSettingsConflict();
        return false;
      }
      if (keepText) setTextSave("pending");
      const requested =
        before && current && before !== current
          ? applyDraftEdits(before, next, current)
          : next;
      const saved = await persist(requested);
      if (attempt !== latest.current) {
        // 同じ画面で先に確定した連続入力は、次の入力の基準になる。
        if (saved && baseline.current) baseline.current = next;
        return saved;
      }
      // 初回の競合は読み直せた場合に限り確定値を表示する。
      if (
        !saved &&
        keepText &&
        (retry || useAiSettingsStore.getState().settings === current)
      ) {
        setTextSave("conflict");
      } else {
        baseline.current = null;
        setTextSave(null);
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
      showSaveFailed();
      return false;
    }
  }

  return {
    localSettings,
    setLocalSettings,
    editText,
    textBase: textSave === "conflict" ? settings : localSettings,
    resetDraft,
    saveSettings,
    conflict: textSave === "conflict",
    unsaved: textSave === "failed" || textSave === "conflict",
  };
}
