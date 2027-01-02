import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import {
  externalDocumentStateKey,
  RETIRED_SAVE_OP_TYPE,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  holdConflict,
  KeepInterruptedError,
} from "@/features/concurrency/keepConflictHold";
import { guardInlineAiPending } from "@/features/editor/inlineAi/pendingGuard";
import {
  type DocumentKey,
  type EditorInstanceId,
} from "@/features/editor/document/documentKey";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { captureReload } from "./document/reloadGuard";
import { rootCause } from "@/lib/debugLog";

interface Props {
  nodeId: string;
  documentKey?: DocumentKey | null;
  editorInstanceId?: EditorInstanceId;
  /** 場面は本文と未配置ビートを 1 本の帯で扱うので、文を分ける。 */
  isScene?: boolean;
  /** false を返すと帯を残す（本文の読み直しを頼んだ時は、読込みの成功が帯を外す）。 */
  onKeepMine?: () => void | Promise<void | false>;
  onReload?: () => void | Promise<void>;
}

export function ExternalEditConflictBanner({
  nodeId,
  documentKey,
  isScene,
  onKeepMine,
  onReload,
}: Props) {
  const { t } = useTranslation();
  const [resolving, setResolving] = useState(false);
  const document = documentKey ?? nodeId;
  const stateKey = externalDocumentStateKey(document);
  const conflict = useExternalWriteStore((s) =>
    s.conflicts.find(
      (candidate) =>
        externalDocumentStateKey(candidate.documentKey ?? candidate.sceneId) ===
        stateKey,
    ),
  );
  const bumpReloadNonce = useExternalWriteStore((s) => s.bumpReloadNonce);

  if (!conflict) return null;

  // store が通知済みの保存失敗（AlreadyNotifiedSaveError。quarantine なら sticky
  // の案内が出ている）は toast を重ねない。`rootCause` は cause をたどるので、
  // 重ねると包む側の固定文面が Core の error 文面に変わってしまう。
  const notifyResolveFailure = (error: unknown) => {
    if (error instanceof AlreadyNotifiedSaveError) return;
    toast.error(t("autoSave.failed", { reason: rootCause(error) }));
  };

  const handleReload = async () => {
    if (guardInlineAiPending()) return;
    // onReload 自体の待ちも、押した後に打てる時間に含める。
    const consent =
      documentKey && captureReload(documentKey, undefined, "reload");
    if (documentKey && !consent) return;
    setResolving(true);
    try {
      await onReload?.();
      const nonce = useExternalWriteStore.getState().reloadNonce[stateKey] ?? 0;
      if (consent && !consent(nonce + 1)) return;
      // Reload completion is owned by the document surface. It clears dirty
      // and the conflict only after persisted content was actually applied;
      // doing so here would turn a failed/asynchronous reload into data loss.
      bumpReloadNonce(document, "user");
    } catch (error) {
      notifyResolveFailure(error);
    } finally {
      setResolving(false);
    }
  };

  // 保持が止まった時の知らせ。帯の文が替わった時は、帯（role="alert"）が自分で読まれる。
  const notifyKeepInterrupted = () => {
    if (!useExternalWriteStore.getState().conflicts.includes(conflict)) return;
    const body = isScene
      ? t("externalWrite.sceneConflictBody")
      : t("externalWrite.conflictBody");
    toast.error(body, { id: `keep-interrupted:${stateKey}` });
  };

  const handleKeep = async () => {
    if (guardInlineAiPending()) return;
    const held = holdConflict(document);
    setResolving(true);
    try {
      if ((await onKeepMine?.()) === false) return;
      // 待つ間に 2 件目が届いて外せなかった時も、止まった時と同じ文を知らせる。
      if (!held.release()) notifyKeepInterrupted();
    } catch (error) {
      if (error instanceof KeepInterruptedError) notifyKeepInterrupted();
      notifyResolveFailure(error);
    } finally {
      setResolving(false);
    }
  };

  return (
    <div
      role="alert"
      data-testid="external-edit-conflict"
      className="flex items-center gap-3 border-b border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm"
    >
      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-hidden />
      <p className="flex-1 text-amber-950 dark:text-amber-100">
        {conflict.opType === RETIRED_SAVE_OP_TYPE
          ? t("externalWrite.retiredSaveBody")
          : isScene
            ? t("externalWrite.sceneConflictBody")
            : t("externalWrite.conflictBody")}
      </p>
      <div className="flex shrink-0 gap-2">
        <button
          type="button"
          data-testid="external-edit-keep"
          className="rounded border border-border px-2 py-1 text-xs hover:bg-accent"
          onClick={() => void handleKeep()}
          disabled={resolving}
        >
          {t("externalWrite.keepMine")}
        </button>
        <button
          type="button"
          data-testid="external-edit-reload"
          className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground"
          onClick={() => void handleReload()}
          disabled={resolving}
        >
          {t("externalWrite.reload")}
        </button>
      </div>
    </div>
  );
}
