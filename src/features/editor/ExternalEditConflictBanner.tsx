import { useEffect, useRef, useState } from "react";
import { extractBeatTextFromJson } from "./beat/listPlacedBeats";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ExternalEditMergePanel,
  type MergeChoices,
  type MergeRow,
} from "./externalMerge/ExternalEditMergePanel";
import type { LinkedMerge } from "./externalMerge/linkBeatMoves";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";
import {
  externalDocumentStateKey,
  type ExternalEditConflict,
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

export type KeepEdit = (scene?: {
  conflict: ExternalEditConflict;
  signal: AbortSignal;
  review: (merge: LinkedMerge) => Promise<MergeChoices | null>;
}) => void | Promise<void | false>;

function mergeRows(
  { units, unknownBase }: LinkedMerge,
  placed: string,
): MergeRow[] {
  // unit.id は本文を含むため、ラジオボタンの name にはこの確認内の番号だけを使う。
  return units.map(({ kind, bodyRows, beatRows, places }, index) => {
    const side = (key: "mine" | "saved"): MergeRow["mine"] => {
      const blocks = bodyRows.flatMap((row) => row[key] ?? []);
      const beats = beatRows.flatMap((row) => row[key] ?? []);
      if (!blocks.length && !beats.length)
        return bodyRows.some((row) => row.base) ||
          places.some((p) => p.base && p.base !== "none")
          ? "deleted"
          : "none";
      const first = blocks[0];
      const attrs = first?.attrs ?? beats[0];
      return {
        type:
          first?.type === "generatedProseBlock"
            ? "generated"
            : places.length || first?.type === "sceneBeat" || beats.length
              ? "beat"
              : first?.type === "heading"
                ? "heading"
                : "paragraph",
        text: [
          ...(beatRows.length && blocks.length ? [placed] : []),
          ...[...blocks, ...beats].map((row) =>
            extractBeatTextFromJson(row.content),
          ),
        ].join("\n"),
        beatType: attrs?.beatType,
        pov: attrs?.pov,
      };
    };
    return {
      id: String(index),
      kind,
      unknownBase,
      section: bodyRows.length ? "body" : "beats",
      mine: side("mine"),
      saved: side("saved"),
    };
  });
}

interface Props {
  nodeId: string;
  documentKey?: DocumentKey | null;
  editorInstanceId?: EditorInstanceId;
  /** 場面は本文と未配置ビートを 1 本の帯で扱うので、文を分ける。 */
  isScene?: boolean;
  /** false を返すと帯を残す（本文の読み直しを頼んだ時は、読込みの成功が帯を外す）。 */
  onKeepMine?: KeepEdit;
  mergeScene?: boolean;
  onReload?: () => void | Promise<void>;
}

export function ExternalEditConflictBanner({
  nodeId,
  documentKey,
  isScene,
  mergeScene,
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

  const [panel, setPanel] = useState<{
    rows: MergeRow[];
    finish: (choices: MergeChoices | null) => void;
  } | null>(null);
  const [choices, setChoices] = useState<MergeChoices>({});
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [conflict]);

  if (!conflict) return null;
  const retired = conflict.opType === RETIRED_SAVE_OP_TYPE;
  const body = mergeScene
    ? t(
        retired
          ? "externalWrite.mergeRetiredSaveBody"
          : "externalWrite.mergeConflictBody",
      )
    : isScene
      ? t("externalWrite.sceneConflictBody")
      : t("externalWrite.conflictBody");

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
    toast.error(body, { id: `keep-interrupted:${stateKey}` });
  };

  const handleKeep = async () => {
    if (guardInlineAiPending()) return;
    const held = holdConflict(document);
    const controller = new AbortController();
    if (mergeScene) request.current = controller;
    const review = (merge: LinkedMerge) =>
      new Promise<MergeChoices | null>((finish) => {
        if (controller.signal.aborted) return finish(null);
        controller.signal.addEventListener("abort", () => finish(null), {
          once: true,
        });
        setChoices({});
        setPanel({
          rows: mergeRows(merge, t("externalWrite.merge.placed")),
          finish: (selected) => {
            if (!selected) return finish(null);
            const byId: MergeChoices = {};
            for (const [index, choice] of Object.entries(selected)) {
              byId[merge.units[Number(index)].id] = choice;
            }
            finish(byId);
          },
        });
      });
    setResolving(true);
    try {
      const result = mergeScene
        ? await onKeepMine?.({ conflict, signal: controller.signal, review })
        : await onKeepMine?.();
      if (result === false || controller.signal.aborted) return;
      // 待つ間に 2 件目が届いて外せなかった時も、止まった時と同じ文を知らせる。
      if (!held.release()) notifyKeepInterrupted();
    } catch (error) {
      if (error instanceof KeepInterruptedError) notifyKeepInterrupted();
      notifyResolveFailure(error);
    } finally {
      request.current = null;
      setPanel(null);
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
        {retired && !mergeScene ? t("externalWrite.retiredSaveBody") : body}
      </p>
      {panel && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) panel.finish(null);
          }}
        >
          <DialogContent
            className="max-h-[85vh] max-w-3xl overflow-y-auto"
            showClose={false}
          >
            <DialogTitle className="sr-only">
              {t("externalWrite.merge.title")}
            </DialogTitle>
            <DialogDescription>
              {t("externalWrite.merge.undoNote")}
            </DialogDescription>
            <ExternalEditMergePanel
              rows={panel.rows}
              choices={choices}
              onChange={setChoices}
              onApply={panel.finish}
              onCancel={() => panel.finish(null)}
            />
          </DialogContent>
        </Dialog>
      )}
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
