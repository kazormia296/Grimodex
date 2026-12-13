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
  initialVersion: number;
  /** 下書きの土台の override（無ければ null、分からなければ undefined）。 */
  base: string | null | undefined;
  /**
   * 版の検査で止まらない下書き（戻した下書き、版を取り直した後の下書き）。書く前に
   * 保存先を読んで値で比べる。
   */
  verify?: boolean;
}

const FIELDS: readonly PhaseDraftField[] = ["summary", "content"];

const COLUMN = {
  summary: "summaryOverride",
  content: "contentOverride",
} as const;

/**
 * 打ち始めた時の土台。行が欄の持つ版より新しい（欄の裏で変わった）時は行の値を
 * 土台にせず、戻した後に必ず帯にする。
 */
export function phaseDraftBase(
  field: PhaseDraftField,
  phase: {
    summaryOverride?: string | null;
    contentOverride?: string | null;
    version?: number | null;
  },
  loadedVersion: number | undefined,
): string | null | undefined {
  if (loadedVersion !== (phase.version ?? 0)) return undefined;
  return phase[COLUMN[field]] ?? null;
}

/** 版を取り直した下書きは、欄の値で比べる。 */
export async function assertPhaseStillBased(
  field: PhaseDraftField,
  phaseId: string,
  draft: PhaseDraft,
  view: {
    documentKey: DetailDraftSource;
    entryId: string;
    isRetired: () => boolean;
  },
): Promise<void> {
  if (field === "summary") {
    const { base, initialVersion: version } = draft;
    if (base !== undefined) {
      if (!draft.verify) return;
      const row = await getPhase(phaseId).catch(() => undefined);
      if (row?.version === version && row.summaryOverride === base) return;
    }
  } else {
    if (!draft.verify) return;
    const latest = await getPhase(phaseId);
    const stored = latest?.contentOverride ?? null;
    if (latest && (stored === draft.base || stored === draft.value)) return;
  }
  const message = `phase changed since the draft: ${phaseId}`;
  if (view.isRetired()) {
    // 帯は出せないので、版の衝突と同じ文で知らせる（内部の文は画面に出さない）。
    toast.error(i18next.t("phase.editConflict"));
    throw new AlreadyNotifiedSaveError(message);
  }
  useExternalWriteStore.getState().pushConflict({
    documentKey: detailDraftKey(view.documentKey),
    sceneId: view.entryId,
    domain: "codex",
    opType: "phase.update",
    entityId: phaseId,
  });
  throw new AlreadyNotifiedSaveError(message);
}

/** 書けた下書きを外す。書く間に打ち足された下書きは、書けた値を土台にする。 */
export function settlePhaseDraft(
  drafts: Map<string, PhaseDraft>,
  phaseId: string,
  written: PhaseDraft,
  summary?: { value: string | null; version: number },
): void {
  const current = drafts.get(phaseId);
  if (summary && current !== written) return;
  if (summary && written.value !== summary.value) {
    // 同じ土台の追記だけを進める。保存中の切替で立った verify は残す。
    written.base = summary.value;
    written.initialVersion = summary.version;
  } else if (current === written) {
    drafts.delete(phaseId);
  } else if (current) {
    current.base = written.value;
    current.verify = false;
  }
}

interface PhaseFieldHandle {
  drafts: Map<string, PhaseDraft>;
  autoSave: AutoSaveHandle & { schedule: () => void };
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
  fields: Record<PhaseDraftField, PhaseFieldHandle>;
  initialVersion: (phaseId: string) => number;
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
      const { entryId, fields, clearDirtyIfSettled } = latest.current;
      for (const field of FIELDS) {
        const { drafts, autoSave } = fields[field];
        for (const phaseId of drafts.keys()) {
          holdDetachedDraft<PhaseDraft["base"]>(
            keyOf(entryId, phaseId, field),
            {
              status: () => (drafts.has(phaseId) ? autoSave.status() : "clean"),
              flush: () => autoSave.flush(),
              cancel: () => {
                drafts.delete(phaseId);
                // 何も持たない AutoSave を止まったまま残すと、終了や切替を塞ぐ。
                if (drafts.size === 0) autoSave.cancel();
                clearDirtyIfSettled(phaseId);
              },
              read: () => {
                const draft = drafts.get(phaseId)!;
                if (field === "summary") return draft;
                return { value: draft.value, base: draft.base };
              },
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
          restore: ({ value, base, ...held }) => {
            const { fields, initialVersion, markDirty } = latest.current;
            const { drafts, autoSave, show } = fields[field];
            drafts.set(activePhaseId, {
              value: value!,
              initialVersion:
                "initialVersion" in held &&
                typeof held.initialVersion === "number"
                  ? held.initialVersion
                  : initialVersion(activePhaseId),
              base,
              verify: true,
            });
            show(value!);
            markDirty(activePhaseId);
            autoSave.schedule();
            void autoSave.flush().catch(() => {});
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
