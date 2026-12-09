import { useEffect, useMemo, useRef, useState } from "react";
import type { JSONContent } from "@tiptap/core";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useDetailDraftConflict } from "@/features/concurrency/useDetailDraftConflict";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import {
  discardDetachedDrafts,
  useDetachedDraft,
} from "@/hooks/detachedDrafts";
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

const conflictMessage = "Codex detail value version conflict";

function isBareNode(node: JSONContent | null, type: string): boolean {
  return (
    node?.type === type &&
    Object.keys(node).every((key) => key === "type" || key === "content")
  );
}

function normalizeText(raw: string): string {
  if (!raw || raw === "{}") return "";
  try {
    const doc = JSON.parse(raw) as JSONContent | null;
    const paragraphs = doc?.content;
    if (
      isBareNode(doc, "doc") &&
      (paragraphs === undefined ||
        (Array.isArray(paragraphs) &&
          paragraphs.every(
            (node) =>
              isBareNode(node, "paragraph") &&
              (node.content === undefined ||
                (Array.isArray(node.content) && node.content.length === 0)),
          )))
    ) {
      return "";
    }
  } catch {
    // 既存の平文はそのまま比較する。
  }
  return raw;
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
  const detachedKey = `codex:${entryId}:detail:${definitionId}`;
  const documentKey = useMemo(
    () => ({ kind: "codex" as const, id, phaseId: null }),
    [id],
  );
  const { draftKey, conflicted, drop } = useDetailDraftConflict(documentKey);
  const [value, setValue] = useState(initial.value ?? "");
  const [editorKey, setEditorKey] = useState(0);
  const valueRef = useRef(value);
  const baseRef = useRef<DetailValueBase & { conflicted?: boolean }>(initial);
  const editGeneration = useRef(0);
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
    definition.fieldType === "text"
      ? normalizeText(stored ?? "")
      : (stored ?? "");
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
        throw new AlreadyNotifiedSaveError(conflictMessage);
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

  useDetachedDraft<typeof baseRef.current>(detachedKey, autoSave, {
    read: () => ({
      value: { value: valueRef.current, version: null },
      base: baseRef.current,
    }),
    canRestore: () => true,
    isEdited: () => editGeneration.current > 0,
    restore: ({ value: local, base }) => {
      baseRef.current = base;
      editGeneration.current++;
      replace(local.value ?? "");
      schedule();
      if (base.conflicted) pauseForConflict();
      else void flush().catch(() => {});
    },
  });

  const banner = conflicted && draftKey && (
    <ExternalEditConflictBanner
      nodeId={id}
      documentKey={draftKey}
      onKeepMine={async () => {
        const latest = await read();
        if (retired.current)
          throw new AlreadyNotifiedSaveError(conflictMessage);
        baseRef.current = { ...latest, conflicted: true };
        resume();
        try {
          await flush();
        } catch (error) {
          pause();
          throw error;
        }
        if (retired.current)
          throw new AlreadyNotifiedSaveError(conflictMessage);
        discardDetachedDrafts(detachedKey);
      }}
      onReload={async () => {
        const generation = editGeneration.current;
        const latest = await read();
        if (retired.current || generation !== editGeneration.current) {
          throw new AlreadyNotifiedSaveError(conflictMessage);
        }
        discardDetachedDrafts(detachedKey);
        cancel();
        baseRef.current = latest;
        replace(latest.value ?? "");
        onSaved(latest);
        drop();
        resume();
      }}
    />
  );

  const change = (next: string) => {
    editGeneration.current++;
    show(next);
    schedule();
  };

  return {
    value,
    editorKey,
    banner,
    flush,
    change,
    commit: (next: string) => {
      if (!schedule()) return;
      editGeneration.current++;
      show(next);
      void flush().catch(() => {});
    },
  };
}
