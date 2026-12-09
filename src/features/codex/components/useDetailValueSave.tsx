import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useDetailDraftConflict } from "@/features/concurrency/useDetailDraftConflict";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import { useDetachedDraft } from "@/hooks/detachedDrafts";
import { AlreadyNotifiedSaveError, useAutoSave } from "@/hooks/useAutoSave";
import {
  listValuesByEntry,
  upsertValue,
  type CodexDetailDefinition,
} from "../detailApi";
import { DetailValueVersionConflictError } from "../detailOcc";

export interface DetailValueBase {
  value: string | null;
  version: number | null;
}

export interface DetailValueFieldProps {
  definition: CodexDetailDefinition;
  initial: DetailValueBase;
  entryId: string;
  onSaved: (row: DetailValueBase) => void;
}

export function useDetailValueSave({
  definition,
  initial,
  entryId,
  onSaved,
}: DetailValueFieldProps) {
  const { t } = useTranslation();
  const definitionId = definition.id;
  const id = `detail-value:${entryId}:${definitionId}`;
  const documentKey = useMemo(
    () => ({ kind: "codex" as const, id, phaseId: null }),
    [id],
  );
  const { draftKey, conflicted, drop } = useDetailDraftConflict(documentKey);
  const [value, setValue] = useState(initial.value ?? "");
  const [editorKey, setEditorKey] = useState(0);
  const valueRef = useRef(value);
  const baseRef = useRef<DetailValueBase & { conflicted?: boolean }>(initial);
  const edited = useRef(false);
  const retired = useRef(false);

  const show = (next: string) => {
    valueRef.current = next;
    setValue(next);
  };
  const replace = (next: string) => {
    show(next);
    setEditorKey((key) => key + 1);
  };
  const read = async (): Promise<DetailValueBase> =>
    (await listValuesByEntry(entryId)).find(
      (row) => row.value.definitionId === definitionId,
    )?.value ?? { value: "", version: null };
  const normalize = (stored: string | null) =>
    definition.fieldType === "text" && stored === "{}" ? "" : (stored ?? "");
  const pauseForConflict = () => {
    // 「保持」の再失敗や、外れた欄でも保存を止める。
    baseRef.current = { ...baseRef.current, conflicted: true };
    pause();
    if (retired.current) toast.error(t("codex.detail.editConflict"));
    else if (draftKey) {
      useExternalWriteStore.getState().pushConflict({
        documentKey: draftKey,
        sceneId: id,
        domain: "codex",
        opType: "detail.value.upsert",
        entityId: id,
      });
    }
  };

  const autoSave = useAutoSave(
    async () => {
      const snapshot = valueRef.current;
      const base = baseRef.current;
      const write = (version: number | null) =>
        upsertValue(
          entryId,
          definitionId,
          snapshot,
          version === null ? undefined : { baseVersion: version },
        );
      const conflict = (): never => {
        pauseForConflict();
        throw new AlreadyNotifiedSaveError(
          "Codex detail value version conflict",
        );
      };
      const saved = await write(base.version).catch(async (error: unknown) => {
        if (!(error instanceof DetailValueVersionConflictError)) throw error;
        const latest = await read().catch(() => null);
        if (!latest || normalize(latest.value) !== normalize(base.value))
          return conflict();
        return write(latest.version).catch((retryError: unknown) => {
          if (retryError instanceof DetailValueVersionConflictError)
            return conflict();
          throw retryError;
        });
      });
      baseRef.current = saved;
      onSaved(saved);
    },
    2000,
    {
      onActivate: () => {
        retired.current = false;
        if (baseRef.current.conflicted) pauseForConflict();
      },
      onRetire: () => {
        retired.current = true;
      },
    },
  );
  const { schedule, flush, pause, resume, cancel } = autoSave;
  useEffect(() => {
    if (conflicted || baseRef.current.conflicted) pause();
    else resume();
  }, [conflicted, pause, resume]);

  useDetachedDraft<typeof baseRef.current>(
    `codex:${entryId}:detail:${definitionId}`,
    autoSave,
    {
      read: () => ({
        value: { value: valueRef.current, version: null },
        base: baseRef.current,
      }),
      canRestore: () => true,
      isEdited: () => edited.current,
      restore: ({ value: local, base }) => {
        baseRef.current = base;
        edited.current = true;
        replace(local.value ?? "");
        schedule();
        if (base.conflicted) pauseForConflict();
        else void flush().catch(() => {});
      },
    },
  );

  const banner = conflicted && draftKey && (
    <ExternalEditConflictBanner
      nodeId={id}
      documentKey={draftKey}
      onKeepMine={async () => {
        const latest = await read();
        if (retired.current) return;
        baseRef.current = { ...latest, conflicted: true };
        resume();
        try {
          await flush();
        } catch (error) {
          pause();
          throw error;
        }
      }}
      onReload={async () => {
        const latest = await read();
        if (retired.current) return;
        cancel();
        baseRef.current = latest;
        replace(latest.value ?? "");
        onSaved(latest);
        drop();
        resume();
      }}
    />
  );

  return {
    value,
    editorKey,
    banner,
    flush,
    change: (next: string) => {
      edited.current = true;
      show(next);
      schedule();
    },
  };
}
