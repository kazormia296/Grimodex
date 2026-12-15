/**
 * Phase の要約・本文の、保存できなかった下書きの戻し（問 90、DR-M4G-33〜35）。
 * DetailsTab は全 phase の下書きを欄ごとの Map と AutoSave で持つので、外れる時に
 * phase×欄ごとに預け、その phase を出した開き直した欄へ移す。
 */
import { useCallback, useEffect, useRef } from "react";
import i18next from "i18next";
import { toast } from "sonner";
import {
  holdDetachedDraft,
  takeDetachedDraft,
  type AutoSaveHandle,
  type DetachedDraft,
} from "@/hooks/detachedDrafts";
import { AlreadyNotifiedSaveError } from "@/hooks/useAutoSave";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  detailDraftKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import { getPhase } from "../phaseApi";

export type PhaseDraftField = "summary" | "content";

export interface PhaseDraft {
  value: string;
  /** 下書きの土台の override（無ければ null、分からなければ undefined）。 */
  base: string | null | undefined;
  /** 保持で選んだ照合値。未変更の判定に使う base は成功まで替えない。 */
  keptBase?: string | null;
  /** 入力ごとに替える予約。預け戻しでは受け手が新しく予約する。 */
  reservation?: { scheduled: boolean };
  /** 同じ文への打ち直しも数える。保持や預け戻しの再予約では増やさない。 */
  edits?: number;
  /** 送出後に書けた文と同じ文へ打ち直した。保持では未変更扱いにしない。 */
  retyped?: boolean;
  /** 破棄が未確定。閉じ直しても次の選択まで自動で送らない。 */
  needsChoice?: boolean;
  /** この欄の保存が版の衝突で拒まれた（送信前の照合か書込みの拒否）。A′の判定に使う。 */
  conflicted?: boolean;
}

const FIELDS: readonly PhaseDraftField[] = ["summary", "content"];

const COLUMN = {
  summary: "summaryOverride",
  content: "contentOverride",
} as const;

interface PhaseDraftView {
  documentKey: DetailDraftSource;
  entryId: string;
  isRetired: () => boolean;
  isCurrent: () => boolean;
  /** 拒否の時に、生きた下書きへ conflicted を付ける（DetailsTab の persistPhasePatch が渡す）。 */
  markConflict?: () => void;
}

/** 保存する欄の生値を照合し、同じ行から書込みに使う版を返す。 */
export async function assertPhaseStillBased(
  field: PhaseDraftField,
  phaseId: string,
  draft: PhaseDraft,
  view: PhaseDraftView,
): Promise<number | undefined> {
  const latest = await getPhase(phaseId);
  if (!view.isCurrent()) return;
  const { keptBase: base = draft.base } = draft;
  const stored = latest?.[COLUMN[field]];
  if (
    latest?.entryId === view.entryId &&
    base !== undefined &&
    (stored === base || (field === "content" && stored === draft.value))
  ) {
    return latest.version;
  }
  rejectPhaseDraft(phaseId, view);
}

/** 値の不一致と最後の版拒否だけを通知する。閉じた欄に帯は戻さない。 */
export function rejectPhaseDraft(phaseId: string, view: PhaseDraftView): never {
  const message = `phase changed since the draft: ${phaseId}`;
  toast.error(i18next.t("phase.editConflict"));
  view.markConflict?.();
  if (view.isRetired()) throw new AlreadyNotifiedSaveError(message);
  requestPhaseChoice(view.entryId, phaseId);
  throw new AlreadyNotifiedSaveError(message);
}

export function requestPhaseChoice(entryId: string, phaseId: string) {
  useExternalWriteStore.getState().pushConflict({
    documentKey: detailDraftKey({ kind: "codex", id: entryId, phaseId }),
    sceneId: entryId,
    domain: "codex",
    opType: "phase.update",
    entityId: phaseId,
  });
}

/** 書けた下書きを外す。書く間に打ち足された下書きは、書けた値を土台にする。 */
export function settlePhaseDraft(
  drafts: Map<string, PhaseDraft>,
  phaseId: string,
  draft: PhaseDraft,
  snapshot: PhaseDraft,
): void {
  if (drafts.get(phaseId) !== draft) return;
  if (draft.value === snapshot.value && draft.edits === snapshot.edits) {
    drafts.delete(phaseId);
  } else {
    draft.retyped = draft.value === snapshot.value;
    draft.base = snapshot.value;
    delete draft.keptBase;
  }
}

type HeldPhaseDraft = DetachedDraft<PhaseDraft["base"]> &
  Pick<PhaseDraft, "keptBase" | "needsChoice" | "retyped">;

interface PhaseFieldHandle {
  drafts: Map<string, PhaseDraft>;
  autoSave: AutoSaveHandle & { schedule: () => boolean };
  canRestore: () => boolean;
  /** 戻した値を表示に入れる。 */
  show: (value: string) => void;
}

/**
 * 下書きの預かりと戻し。2 つの `useAutoSave` と帯の一時停止の効果より後に呼ぶ。
 * 返す関数で、この表示で打った欄に印を付ける（打った欄には戻さない）。
 */
export function usePhaseDraftRestore(options: {
  entryId: string;
  activePhaseId: string | null;
  /** 描画の時に draftOnly の衝突が出ていた Phase（A′の預けの判定に使う）。 */
  draftConflictPhaseIds: ReadonlySet<string>;
  fields: Record<PhaseDraftField, PhaseFieldHandle>;
  markDirty: (phaseId: string) => void;
  clearDirtyIfSettled: (phaseId: string) => void;
}): (field: PhaseDraftField, phaseId: string) => void {
  const latest = useRef(options);
  latest.current = options;
  const edited = useRef(new Set<string>());
  const { entryId, activePhaseId } = options;

  // 外れる時だけ預ける。phase の切替では、下書きはこの部品の Map に残る。
  useEffect(
    () => () => {
      const { entryId, fields, clearDirtyIfSettled, draftConflictPhaseIds } =
        latest.current;
      for (const field of FIELDS) {
        const { drafts, autoSave } = fields[field];
        for (const phaseId of drafts.keys()) {
          // A′：他方の欄が版の衝突で拒まれている Phase の下書きは、開き直しても次の選択まで送らない。
          const otherField = field === "summary" ? "content" : "summary";
          const held = drafts.get(phaseId);
          if (
            held &&
            draftConflictPhaseIds.has(phaseId) &&
            fields[otherField].drafts.get(phaseId)?.conflicted
          )
            held.needsChoice = true;
          holdDetachedDraft<PhaseDraft["base"]>(
            keyOf(entryId, phaseId, field),
            {
              status: () => {
                const draft = drafts.get(phaseId);
                if (!draft) return "clean";
                const status = autoSave.status();
                // 読取り中に初めて打った欄は、予約を拒まれると AutoSave には載らない。
                return status === "clean" && draft.needsChoice
                  ? "unsaved"
                  : status;
              },
              flush: () => autoSave.flush(),
              cancel: () => {
                drafts.delete(phaseId);
                // 何も持たない AutoSave を止まったまま残すと、終了や切替を塞ぐ。
                if (drafts.size === 0) autoSave.cancel();
                clearDirtyIfSettled(phaseId);
              },
              read: (): HeldPhaseDraft => ({ ...drafts.get(phaseId)! }),
            },
          );
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!activePhaseId) return;
    let active = true;
    for (const field of FIELDS) {
      takeDetachedDraft<PhaseDraft["base"]>(
        keyOf(entryId, activePhaseId, field),
        () => ({
          canRestore: () => latest.current.fields[field].canRestore(),
          isEdited: () =>
            edited.current.has(`${field}:${activePhaseId}`) ||
            latest.current.fields[field].drafts.has(activePhaseId),
          restore: (held: HeldPhaseDraft) => {
            const { value, base, keptBase, needsChoice, retyped } = held;
            const { fields, markDirty } = latest.current;
            const { drafts, autoSave, show } = fields[field];
            drafts.set(activePhaseId, {
              value: value!,
              base,
              keptBase,
              needsChoice,
              retyped,
              reservation: { scheduled: autoSave.schedule() },
            });
            show(value!);
            markDirty(activePhaseId);
            if (needsChoice) requestPhaseChoice(entryId, activePhaseId);
            else void autoSave.flush().catch(() => {});
          },
        }),
        () => active,
      );
    }
    return () => {
      active = false;
    };
  }, [activePhaseId, entryId]);

  return useCallback((field: PhaseDraftField, phaseId: string) => {
    edited.current.add(`${field}:${phaseId}`);
  }, []);
}

function keyOf(
  entryId: string,
  phaseId: string,
  field: PhaseDraftField,
): string {
  return `codex-phase:${entryId}:${phaseId}:${field}`;
}
