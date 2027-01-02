import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { Editor } from "@tiptap/core";
import { useCodexStore } from "@/features/codex/codexStore";
import { normalizeReading } from "@/features/codex/reading";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { isEditorComposing } from "../pendingForeshadowRefresh";
import { applyRubyToRange } from "../rubyRange";
import { autoRubyKey, createAutoRubyPlugin } from "./AutoRubyPlugin";
import { findFirstName, type AutoRubyResult } from "./autoRubyMatch";
import {
  AUTO_RUBY_DECLINED_SETTING_KEY,
  isReadingDeclined,
  withDeclinedReading,
} from "./autoRubyDeclined";

export const AUTO_RUBY_SETTING_KEY = "editor.autoRuby";

const ASK_TOAST_ID = "auto-ruby-reading";
// 縦並びでは複数のエディタが同じトースト欄を使う。
let currentQuestion: symbol | undefined;
const ASK_DURATION_MS = 20000;
const COMPOSITION_RETRY_MS = 300;

type Ask = Extract<AutoRubyResult, { kind: "ask" }>;

/**
 * 自動ルビ（`editor.autoRuby`、作品ごと、既定 OFF）を 1 つの場面のエディタに付ける。
 * 場面でない文書（ノート、Codex の本文）では active を偽にする。
 */
export function useAutoRuby(
  editor: Editor | null,
  sceneId: string | null,
  active: boolean,
): void {
  const { t } = useTranslation();
  const settingEnabled = useSettingsStore((s) =>
    s.getBoolean(AUTO_RUBY_SETTING_KEY, false),
  );
  const enabled = active && settingEnabled && sceneId !== null;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (!editor || editor.isDestroyed || !enabled) return;
    // 答えずに閉じた名前を、同じ場面で何度も聞かない。別の場面では、もう一度聞く。
    const asked = new Set<string>();
    let disposed = false;
    let question: symbol | undefined;
    const retries = new Set<ReturnType<typeof setTimeout>>();

    const apply = (surface: string, reading: string) => {
      if (disposed || editor.isDestroyed) return;
      if (isEditorComposing(editor)) {
        const timer = setTimeout(() => {
          retries.delete(timer);
          apply(surface, reading);
        }, COMPOSITION_RETRY_MS);
        retries.add(timer);
        return;
      }
      const name = findFirstName(
        editor.state.doc,
        surface,
        useCodexStore.getState().completionTargets,
      );
      if (!name) return;
      applyRubyToRange(editor.view, name, reading, (tr) =>
        tr.setMeta(autoRubyKey, "keep"),
      );
    };

    const ask = ({ entryId, surface, aliases }: Ask) => {
      asked.add(`${entryId}\n${surface}`);
      const readings = [...new Set(aliases.map(normalizeReading))];
      const translate = tRef.current;
      const token = Symbol();
      question = currentQuestion = token;
      const close = () => {
        if (currentQuestion !== token) return false;
        currentQuestion = undefined;
        toast.dismiss(ASK_TOAST_ID);
        return true;
      };
      const accept = async (reading: string) => {
        if (!close() || editor.isDestroyed) return;
        const saved = await useCodexStore
          .getState()
          .registerRubyReading(entryId, surface, reading);
        if (saved) apply(surface, reading);
      };
      const single = readings.length === 1 ? readings[0] : undefined;
      toast(translate("editor.autoRuby.askTitle", { surface }), {
        id: ASK_TOAST_ID,
        description:
          single !== undefined ? (
            translate("editor.autoRuby.askOne", { reading: single })
          ) : (
            <span className="flex flex-wrap items-center gap-1">
              <span>{translate("editor.autoRuby.askMany")}</span>
              {readings.map((reading) => (
                <button
                  key={reading}
                  type="button"
                  className="rounded border border-border px-2 py-0.5 hover:bg-accent"
                  onClick={() => void accept(reading)}
                >
                  {reading}
                </button>
              ))}
            </span>
          ),
        duration: ASK_DURATION_MS,
        closeButton: true,
        action:
          single !== undefined
            ? {
                label: translate("editor.autoRuby.use"),
                onClick: () => void accept(single),
              }
            : undefined,
        cancel: {
          label: translate("editor.autoRuby.decline"),
          onClick: () => {
            if (!close() || editor.isDestroyed) return;
            const settings = useSettingsStore.getState();
            settings.set(
              AUTO_RUBY_DECLINED_SETTING_KEY,
              withDeclinedReading(
                settings.get(AUTO_RUBY_DECLINED_SETTING_KEY, "[]"),
                entryId,
                surface,
                new Set(
                  useCodexStore
                    .getState()
                    .completionTargets.map((entry) => entry.id),
                ),
              ),
            );
          },
        },
      });
    };

    editor.registerPlugin(
      createAutoRubyPlugin({
        getEntries: () => useCodexStore.getState().completionTargets,
        isComposing: () => isEditorComposing(editor),
        shouldAsk: (entryId, surface) =>
          !asked.has(`${entryId}\n${surface}`) &&
          !isReadingDeclined(
            useSettingsStore
              .getState()
              .get(AUTO_RUBY_DECLINED_SETTING_KEY, "[]"),
            entryId,
            surface,
          ),
        onAsk: ask,
      }),
    );
    return () => {
      disposed = true;
      for (const timer of retries) clearTimeout(timer);
      if (question && currentQuestion === question) {
        currentQuestion = undefined;
        toast.dismiss(ASK_TOAST_ID);
      }
      if (!editor.isDestroyed) editor.unregisterPlugin(autoRubyKey);
    };
  }, [editor, sceneId, enabled]);
}
