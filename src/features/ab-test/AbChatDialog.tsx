import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { useAiSettingsStore } from "@/features/chat/store";
import {
  codexSettingsStamp,
  shouldBlockCodexSend,
} from "@/features/codex/context/codexExclusionCheck";
import { useSettingsStore } from "@/features/settings/settingsStore";
import type { AiProvider } from "@/features/chat/types";
import { AbConfigForm } from "./AbConfigForm";
import { AbComparePanel, type AbCompareColumnView } from "./AbComparePanel";
import { currentAbSettingsAuthority, useAbComparison } from "./useAbComparison";
import { createChatAbDispatcher, type ChatAbGuard } from "./abDispatchers";
import {
  createBaselineSlot,
  createVariantSlot,
  canRunComparison,
  normalizeAbConfig,
  AB_PROVIDER_LABELS,
  type AbSlot,
} from "./abConfig";

interface AbChatDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /**
   * 比較にかける基底プロンプト。ChatPanel 側で buildPromptForCopy(draft) などで
   * 組み立てて渡す。ライブストリームには一切触れず、この文字列を 1 user
   * メッセージとして全枠へ並列送信する。
   */
  basePrompt: string;
  rebuildPrompt: () => Promise<string>;
  isConversationCurrent: () => boolean;
  beforeAdopt?: (targetIsCurrent: () => boolean) => {
    decision: true | Promise<boolean>;
    isCurrent: () => boolean;
  };
  /**
   * 採用ハンドラ。採用枠のテキストと解決済みモデルを呼び出し側へ渡す。
   * clipboard コピーは廃止し、呼び出し側 (ChatInput) がそのチャットの会話履歴へ
   * 1 往復として積む。
   */
  onAdopt: (result: {
    text: string;
    /** 採用枠の実モデル (未指定の既定なら null)。 */
    model: string | null;
  }) => void | Promise<void>;
}

/**
 * チャット A/B 比較モーダル (③)。**ライブ ChatPanel のストリーム描画は不可侵**。
 * 同一プロンプトを N 枠 (基準 + 任意数の変種) へ非ストリーミングで並列送信し、
 * 横並びで見比べて採用を記録する専用サーフェス。変種枠はプロバイダ / モデル /
 * プロンプト追記を各々自由に上書きできる。
 */
export function AbChatDialog({
  open,
  onOpenChange,
  projectId,
  basePrompt,
  rebuildPrompt,
  isConversationCurrent,
  beforeAdopt,
  onAdopt,
}: AbChatDialogProps) {
  const { t } = useTranslation();
  const defaultModel = useAiSettingsStore((s) => s.settings?.model ?? "");
  const defaultProvider = useAiSettingsStore((s) => s.settings?.provider);
  const settingsStore = useSettingsStore();

  const [slots, setSlots] = useState<AbSlot[]>(() => [
    createBaselineSlot(),
    createVariantSlot({
      model: settingsStore.get("abTest.defaultModelB", "") || undefined,
      promptVariant:
        settingsStore.get("abTest.defaultPromptVariantB", "") || undefined,
    }),
  ]);

  const guardRef = useRef<ChatAbGuard | null>(null);
  // 基底プロンプトを組んだ時の AI 露出の設定（mount の時点で読む）。止めた時の文の選び方にだけ使う。
  const [mountStamp] = useState(() => codexSettingsStamp());
  const dispatch = useMemo(
    () => createChatAbDispatcher(projectId, guardRef),
    [projectId],
  );
  const { state, run, adopt, reset, invalidate } = useAbComparison({
    surface: "chat",
    projectId,
    dispatch,
  });
  const adoptionPending = useRef(false);
  const currentResults = useRef<typeof state.results | null>(null);
  // 採用ボタンが画面に出た時点で控えがそろうように、layout の段で写す。
  // useEffect だと、出た直後の click が何も知らせずに捨てられる。
  useLayoutEffect(() => {
    if (!beforeAdopt || !open) return;
    currentResults.current = state.results;
    return () => {
      currentResults.current = null;
    };
  }, [beforeAdopt, open, state.results]);

  // run 内の二重実行ガードより前に、文脈の再取得を待つ間も受付を閉じる。
  const pendingRun = useRef<symbol | null>(null);
  const [pending, setPending] = useState(false);
  const clearPendingRun = useCallback(() => {
    pendingRun.current = null;
    setPending(false);
  }, []);
  useLayoutEffect(
    () => clearPendingRun,
    [clearPendingRun, open, isConversationCurrent],
  );

  const running = pending || state.running;
  const runnable = canRunComparison(slots);
  const hasResult = Object.values(state.results).some((r) => r !== null);

  const defaultProviderLabel = defaultProvider
    ? AB_PROVIDER_LABELS[defaultProvider]
    : undefined;

  // 枠 → 比較列の表示データ。基準は既定 provider/model を、変種は枠の上書き値を見せる。
  const columns = useMemo<AbCompareColumnView[]>(
    () =>
      slots.map((slot, i) => {
        if (slot.baseline) {
          return {
            id: slot.id,
            label: t("abTest.baseline"),
            providerLabel: defaultProviderLabel,
            modelLabel: defaultModel,
            promptVariant: null,
            result: state.results[slot.id] ?? null,
          };
        }
        const provider = slot.config.provider?.trim() as AiProvider | undefined;
        return {
          id: slot.id,
          label: t("abTest.slotLabel", { n: i + 1 }),
          providerLabel: provider ? AB_PROVIDER_LABELS[provider] : null,
          modelLabel: slot.config.model ?? null,
          promptVariant: slot.config.promptVariant ?? null,
          result: state.results[slot.id] ?? null,
        };
      }),
    [slots, state.results, t, defaultProviderLabel, defaultModel],
  );

  async function handleRun() {
    if (!open || pendingRun.current) return;
    if (!basePrompt.trim()) {
      toast.error(t("abTest.emptyPrompt"));
      return;
    }
    const token = Symbol();
    pendingRun.current = token;
    setPending(true);
    try {
      const stamp = codexSettingsStamp();
      const canSend = () => !shouldBlockCodexSend(stamp, codexSettingsStamp());
      // 公開の設定が mount の時から変わったか。止める条件は変えず、文の選び方だけに使う。
      // mount 時に保留だった設定は比べる基準が無いので、後で確定しても変化とは数えない。
      const mountChanged = () =>
        mountStamp !== null && codexSettingsStamp() !== mountStamp;
      guardRef.current = {
        canSend,
        recheck: async () => {
          const rebuilt = await rebuildPrompt().catch(() => undefined);
          if (!canSend()) return "visibility";
          if (rebuilt === basePrompt) return "ok";
          // 組み直せて文が違う時だけ、設定の変化を照合の停止として数える。
          return rebuilt !== undefined && mountChanged()
            ? "visibility"
            : "changed";
        },
      };
      const settingsAuthority = currentAbSettingsAuthority();
      // 既定の提供元は、照合に使う押下の時の設定と同じ読みから取る (描画時の値は使わない)。
      const defaultProviderAtPress =
        useAiSettingsStore.getState().settings?.provider ?? null;
      let prompt: string | undefined;
      try {
        if (isConversationCurrent()) prompt = await rebuildPrompt();
      } catch {
        // 再取得できない場合も不一致と同じ扱いにする。
      }
      if (pendingRun.current !== token) return;
      if (
        prompt !== basePrompt ||
        !isConversationCurrent() ||
        currentAbSettingsAuthority() !== settingsAuthority
      ) {
        // 押下の時の公開の設定が外れた時、または組み直せた文が mount の時から設定の変化で違う時だけ照合の停止。
        const visibility =
          !canSend() ||
          (prompt !== undefined && prompt !== basePrompt && mountChanged());
        toast.error(
          t(
            visibility
              ? "aiVisibility.unconfirmed"
              : "abTest.buildPromptFailed",
          ),
        );
        return;
      }
      const result = await run(
        { messages: [{ role: "user", content: basePrompt }] },
        slots.map((s) => ({
          id: s.id,
          config: normalizeAbConfig(s.config, true, defaultProviderAtPress),
        })),
        settingsAuthority,
        () =>
          pendingRun.current === token && isConversationCurrent() && canSend(),
      );
      // 送る途中で押下の時の公開の設定が外れた時だけ照合の停止。会話や文の変化は従来の文。
      if (result === "mismatch" && pendingRun.current === token) {
        toast.error(
          t(
            !canSend()
              ? "aiVisibility.unconfirmed"
              : "abTest.buildPromptFailed",
          ),
        );
      }
    } finally {
      if (pendingRun.current === token) clearPendingRun();
    }
  }

  const handleAdopt = useCallback(
    async (slotId: string) => {
      if (beforeAdopt && adoptionPending.current) return;
      if (beforeAdopt) adoptionPending.current = true;
      try {
        const result = state.results[slotId];
        const pending = beforeAdopt?.(
          () =>
            result?.ok === true && currentResults.current?.[slotId] === result,
        );
        if (pending && pending.decision !== true && !(await pending.decision))
          return;
        if (pending && !pending.isCurrent()) return;
        const text = await adopt(slotId);
        if (text === null || (pending && !pending.isCurrent())) return;
        const slot = slots.find((s) => s.id === slotId);
        const cfg = slot?.config ?? {};
        // 採用枠の実モデルを解決 (基準 / model 未指定なら defaultModel)。
        const model = cfg.model?.trim() || defaultModel.trim() || null;
        await onAdopt({ text, model });
      } finally {
        if (beforeAdopt) adoptionPending.current = false;
      }
    },
    [adopt, beforeAdopt, onAdopt, slots, defaultModel, state.results],
  );

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next) {
        clearPendingRun();
        reset();
      }
      onOpenChange(next);
    },
    [clearPendingRun, onOpenChange, reset],
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="flex max-h-[85vh] w-full max-w-4xl flex-col">
        <DialogHeader>
          <DialogTitle>{t("abTest.chatTitle")}</DialogTitle>
          <DialogDescription>{t("abTest.chatDescription")}</DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto">
          <AbConfigForm
            slots={slots}
            onChange={setSlots}
            defaultModel={defaultModel}
            defaultProviderLabel={defaultProviderLabel}
            allowProviderOverride
            disabled={running}
            onInvalidateSlot={invalidate}
          />

          {hasResult && (
            <div className="mt-3 flex min-h-[10rem]">
              <AbComparePanel
                columns={columns}
                running={running}
                adoptable={!running}
                chosenId={state.chosenId}
                onAdopt={handleAdopt}
              />
            </div>
          )}
        </div>

        <DialogFooter>
          <button
            type="button"
            onClick={handleRun}
            disabled={running || !runnable}
            className="rounded-md bg-primary px-4 py-1.5 text-sm text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
          >
            {running ? t("abTest.running") : t("abTest.run")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
