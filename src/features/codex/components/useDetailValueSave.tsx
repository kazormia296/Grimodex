import { useEffect, useMemo, useRef, useState } from "react";
import type { JSONContent } from "@tiptap/core";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  captureConflictChoice,
  completeConflictChoice,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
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
  missing?: boolean;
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
  const definitionId = definition.id;
  return useDetailRowSave({
    id: `detail-value:${entryId}:${definitionId}`,
    detachedKey: `codex:${entryId}:detail:${definitionId}`,
    opType: "detail.value.upsert",
    initial,
    onSaved,
    read: async () =>
      (await listValuesByEntry(entryId)).find(
        (row) => row.value.definitionId === definitionId,
      )?.value ?? { value: "", version: null },
    write: (value, version, _base, opts) =>
      upsertValue(entryId, definitionId, value, {
        ...(version !== null && { baseVersion: version }),
        beforeWrite: opts?.beforeWrite,
      }),
    isConflict: (error) => error instanceof DetailValueVersionConflictError,
    normalize: (stored) =>
      definition.fieldType === "text"
        ? normalizeText(stored ?? "")
        : (stored ?? ""),
  });
}

interface DetailRowSaveOptions {
  id: string;
  detachedKey: string;
  opType: string;
  initial: DetailValueBase;
  read: () => Promise<DetailValueBase>;
  write: (
    value: string,
    version: number | null,
    baseValue: string | null,
    opts?: { preexistingDraft?: boolean; beforeWrite?: () => void },
  ) => Promise<DetailValueBase>;
  isConflict: (error: unknown) => boolean;
  normalize: (value: string | null) => string | null;
  onSaved?: (row: DetailValueBase) => void;
  followInitial?: boolean;
  retryOnKeep?: boolean;
}

export function useDetailRowSave({
  id,
  detachedKey,
  opType,
  initial,
  read,
  write,
  isConflict,
  normalize,
  onSaved,
  followInitial = false,
  retryOnKeep = true,
}: DetailRowSaveOptions) {
  const { t } = useTranslation();
  const documentKey = useMemo(
    () => ({ kind: "codex" as const, id, phaseId: null }),
    [id],
  );
  const { draftKey, conflict: draftConflict } =
    useDetailDraftConflict(documentKey);
  const keepRef = useRef<{
    base: DetailValueBase;
    beforeWrite: () => void;
  } | null>(null);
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
        opType,
        entityId: id,
      });
    }
  };

  const autoSave = useAutoSave(
    async (options) => {
      const keep = keepRef.current;
      keep?.beforeWrite();
      const snapshot = valueRef.current;
      const base = keep?.base ?? baseRef.current;
      const opts = {
        ...(options?.preexistingDraft && { preexistingDraft: true }),
        ...(keep && { beforeWrite: keep.beforeWrite }),
      };
      const conflict = (): never => {
        pauseForConflict();
        throw new AlreadyNotifiedSaveError(conflictMessage);
      };
      const saved = await write(snapshot, base.version, base.value, opts).catch(
        async (error: unknown) => {
          if (!isConflict(error)) throw error;
          if (!retryOnKeep && (keep || baseRef.current.conflicted))
            return conflict();
          const latest = await read().catch(() => null);
          if (
            !latest ||
            (!base.missing && latest.missing) ||
            normalize(latest.value) !== normalize(base.value)
          )
            return conflict();
          keep?.beforeWrite();
          return write(snapshot, latest.version, latest.value, opts).catch(
            (retryError: unknown) => {
              if (isConflict(retryError)) return conflict();
              throw retryError;
            },
          );
        },
      );
      baseRef.current = saved;
      onSaved?.(saved);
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
  const { schedule, flush, pause, resume, cancel, status } = autoSave;
  const { value: incoming, version, missing } = initial;
  useEffect(() => {
    if (!followInitial || status() !== "clean") return;
    baseRef.current = { value: incoming, version, missing };
    valueRef.current = incoming ?? "";
    setValue(valueRef.current);
  }, [followInitial, incoming, version, missing, status]);

  useEffect(() => {
    if (draftConflict || baseRef.current.conflicted) pause();
    else resume();
  }, [draftConflict, pause, resume]);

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

  const banner = draftConflict && draftKey && (
    <ExternalEditConflictBanner
      nodeId={id}
      documentKey={draftKey}
      onKeepMine={async (pressed) => {
        const choice = captureConflictChoice(documentKey, true, pressed);
        const latest = await read();
        choice.assertCurrent();
        if (retired.current)
          throw new AlreadyNotifiedSaveError(conflictMessage);
        keepRef.current = { base: latest, beforeWrite: choice.assertCurrent };
        resume();
        try {
          await flush();
        } catch (error) {
          pause();
          throw error;
        } finally {
          keepRef.current = null;
        }
        choice.assertCurrent();
        if (retired.current)
          throw new AlreadyNotifiedSaveError(conflictMessage);
        discardDetachedDrafts(detachedKey);
      }}
      onReload={async (pressed) => {
        const choice = captureConflictChoice(draftKey, false, pressed);
        const generation = editGeneration.current;
        const latest = await read();
        choice.assertCurrent();
        if (retired.current || generation !== editGeneration.current) {
          throw new AlreadyNotifiedSaveError(conflictMessage);
        }
        discardDetachedDrafts(detachedKey);
        cancel();
        baseRef.current = latest;
        replace(latest.value ?? "");
        onSaved?.(latest);
        if (choice.conflict) completeConflictChoice(choice.conflict, "keep");
        if (!choice.hasConflict()) resume();
      }}
    />
  );

  const change = (next: string) => {
    editGeneration.current++;
    if (
      followInitial &&
      status() !== "saving" &&
      !baseRef.current.conflicted &&
      next === (baseRef.current.value ?? "")
    ) {
      cancel();
      baseRef.current = initial;
      show(initial.value ?? "");
      return;
    }
    show(next);
    schedule();
  };

  return {
    hasDraft: status() !== "clean" || !!draftConflict,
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
