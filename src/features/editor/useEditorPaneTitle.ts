import { useEffect, useRef, useState, type RefObject } from "react";
import type { Editor } from "@tiptap/core";
import type { TFunction } from "i18next";
import { toast } from "sonner";
import {
  useLatestValueDraftController,
  type LatestValueDraftPersistContext,
} from "@/application/lifecycle/latestValueDraftController";
import type { QuiescenceParticipantFlushOptions } from "@/application/lifecycle/quiescenceParticipants";
import { useQuiescentDraftParticipant } from "@/application/lifecycle/useQuiescentDraftParticipant";
import { uiUpdateEvent } from "@/features/agent-writes/event";
import { useCodexStore } from "@/features/codex/codexStore";
import { externalDocumentStateKey } from "@/features/concurrency/externalWriteStore";
import {
  documentKeyFromBinding,
  type DocumentKey,
  type EditorInstanceId,
} from "@/features/editor/document/documentKey";
import type { EditorMutationGate } from "@/features/editor/document/mutationGate";
import { announcePersistedBinding } from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import type { TabContentType } from "@/features/editor/tabStore";
import { useSnippetStore } from "@/features/snippets/snippetStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";

interface EditorPaneTitleOptions {
  editor: Editor | null;
  editorTitle: string;
  contentType: TabContentType;
  nodeId: string;
  documentKey: DocumentKey | null;
  loadedDocumentKeyRef: RefObject<DocumentKey | null>;
  editorInstanceIdRef: RefObject<EditorInstanceId>;
  mutationGate: EditorMutationGate;
  flush: () => Promise<void>;
  setChronicleEventTitle: (title: string) => void;
  t: TFunction;
}

export function useEditorPaneTitle({
  editor,
  editorTitle,
  contentType,
  nodeId,
  documentKey: titleDocumentKey,
  loadedDocumentKeyRef,
  editorInstanceIdRef,
  mutationGate,
  flush,
  setChronicleEventTitle,
  t,
}: EditorPaneTitleOptions) {
  const isChronicleEventMode = contentType === "chronicle_event";
  const updateNodeTitle = useTreeStore((s) => s.updateNodeTitle);
  const updateCodexEntryStore = useCodexStore((s) => s.update);
  const updateSnippetEntryStore = useSnippetStore((s) => s.update);

  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, updateTitleDraft] = useState("");
  const titleEditingRef = useRef(false);
  const titleEditingIdentityRef = useRef<string | null>(null);
  const titleMountedRef = useRef(true);
  useEffect(() => {
    titleMountedRef.current = true;
    return () => {
      titleMountedRef.current = false;
    };
  }, []);

  // contenteditable の accessible name。editorProps.attributes は生成時に固定
  // されるため、タブ切替・リネームに追従できるよう view.dom へ動的に付与する。
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dom.setAttribute(
      "aria-label",
      editorTitle
        ? t("editor.a11y.editorBody", { title: editorTitle })
        : t("editor.a11y.editorBodyUntitled"),
    );
  }, [editor, editorTitle, t]);

  const titleDocumentIdentity = titleDocumentKey
    ? externalDocumentStateKey(titleDocumentKey)
    : `unloaded:${contentType}:${nodeId}`;
  const titleController = useLatestValueDraftController(
    `editor-title:${titleDocumentIdentity}`,
    editorTitle,
    async (rawTitle, context: LatestValueDraftPersistContext) => {
      const trimmed = rawTitle.trim();
      if (!trimmed || trimmed === editorTitle) return;
      const documentKey = titleDocumentKey;
      if (!documentKey) {
        throw new Error("Editor title save target is no longer loaded");
      }

      // Title and body share one aggregate version for Codex base, Snippet,
      // and Chronicle Event. Drain a pending body write first, then advance the
      // same session binding with this title generation.
      await flush();
      const snapshot = mutationGate.captureSave();

      if (contentType === "codex") {
        if (
          snapshot?.binding.kind !== "codex" ||
          snapshot.binding.id !== nodeId
        ) {
          throw new Error("Codex title save target is no longer loaded");
        }
        const outcome = await updateCodexEntryStore(
          nodeId,
          { name: trimmed },
          snapshot.binding.phaseId === null
            ? { baseVersion: snapshot.binding.loadedVersion }
            : undefined,
        );
        if (!outcome.persisted) {
          throw new Error(`Codex title was not persisted: ${nodeId}`);
        }
        if (snapshot.binding.phaseId === null) {
          const binding = {
            ...snapshot.binding,
            loadedVersion: outcome.version,
          } as const;
          mutationGate.commitSave(snapshot, binding);
          announcePersistedBinding(
            documentKeyFromBinding(binding),
            editorInstanceIdRef.current,
            binding,
            undefined,
            undefined,
            snapshot.binding.loadedVersion,
          );
        } else {
          const binding = {
            kind: "codex",
            id: nodeId,
            phaseId: null,
            loadedVersion: outcome.version,
          } as const;
          announcePersistedBinding(
            documentKeyFromBinding(binding),
            editorInstanceIdRef.current,
            binding,
          );
        }
      } else if (contentType === "snippet") {
        if (
          snapshot?.binding.kind !== "snippet" ||
          snapshot.binding.id !== nodeId
        ) {
          throw new Error("Snippet title save target is no longer loaded");
        }
        const outcome = await updateSnippetEntryStore(
          nodeId,
          { title: trimmed },
          { baseVersion: snapshot.binding.loadedVersion },
        );
        if (!outcome.persisted) {
          throw new Error(`Snippet title was not persisted: ${nodeId}`);
        }
        const binding = {
          ...snapshot.binding,
          loadedVersion: outcome.version,
        } as const;
        mutationGate.commitSave(snapshot, binding);
        announcePersistedBinding(
          documentKeyFromBinding(binding),
          editorInstanceIdRef.current,
          binding,
          undefined,
          undefined,
          snapshot.binding.loadedVersion,
        );
      } else if (isChronicleEventMode) {
        if (
          snapshot?.binding.kind !== "chronicle-event" ||
          snapshot.binding.id !== nodeId
        ) {
          throw new Error("Chronicle title save target is no longer loaded");
        }
        const result = await uiUpdateEvent(
          {
            eventId: nodeId,
            title: trimmed,
            baseVersion: snapshot.binding.loadedVersion,
          },
          {
            suppressDocumentNotification: true,
            preexistingDraft: context.preexistingDraft,
          },
        );
        const binding = {
          ...snapshot.binding,
          loadedVersion: result.version,
        } as const;
        mutationGate.commitSave(snapshot, binding);
        announcePersistedBinding(
          documentKeyFromBinding(binding),
          editorInstanceIdRef.current,
          binding,
          undefined,
          undefined,
          snapshot.binding.loadedVersion,
        );
        if (
          loadedDocumentKeyRef.current?.kind === "chronicle-event" &&
          loadedDocumentKeyRef.current.id === nodeId
        ) {
          setChronicleEventTitle(trimmed);
        }
      } else {
        await updateNodeTitle(nodeId, trimmed);
      }
    },
  );
  const titleEditingCurrentDocument =
    titleEditing && titleEditingIdentityRef.current === titleDocumentIdentity;

  const handleTitleEditStart = () => {
    titleController.reset(editorTitle);
    titleEditingRef.current = true;
    titleEditingIdentityRef.current = titleDocumentIdentity;
    updateTitleDraft(editorTitle);
    setTitleEditing(true);
  };

  const handleTitleSave = async (
    options?: QuiescenceParticipantFlushOptions,
  ): Promise<void> => {
    const documentKey = titleDocumentKey;
    if (!documentKey) {
      throw new Error("Editor title save target is no longer loaded");
    }
    const instanceId = editorInstanceIdRef.current;
    useEditorSessionStore
      .getState()
      .setDocumentDirty(documentKey, true, instanceId);

    try {
      await trackPendingEditorWrite(titleController.save(options));
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, instanceId);
      if (
        titleEditingIdentityRef.current === titleDocumentIdentity &&
        titleEditingRef.current
      ) {
        titleEditingRef.current = false;
        titleEditingIdentityRef.current = null;
        if (titleMountedRef.current) {
          updateTitleDraft(titleController.latestValue.trim() || editorTitle);
          setTitleEditing(false);
        }
      }
    } catch (error) {
      debugLog.warn("EditorPane", "title save failed", errorDetail(error));
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, true, instanceId);
      if (isChronicleEventMode) {
        toast.error(t("chronicle.actionFailed", "操作に失敗しました"));
      }
      throw error;
    }
  };

  const handleTitleCancel = () => {
    titleController.reset(editorTitle);
    if (titleEditingIdentityRef.current === titleDocumentIdentity) {
      titleEditingRef.current = false;
      titleEditingIdentityRef.current = null;
      if (titleMountedRef.current) {
        updateTitleDraft(editorTitle);
        setTitleEditing(false);
      }
    }
  };

  useQuiescentDraftParticipant({
    id: `editor-title:${titleDocumentIdentity}`,
    scope:
      titleDocumentKey?.kind === "tree"
        ? { kind: "tree-node", entityId: titleDocumentKey.id }
        : undefined,
    enabled: titleEditingCurrentDocument,
    isDirty: () => titleController.dirty,
    flush: handleTitleSave,
    discard: handleTitleCancel,
    recovery: () =>
      titleController.dirty
        ? {
            kind: "editor-title",
            documentKey: titleDocumentKey,
            title: titleController.latestValue,
          }
        : null,
  });

  useEffect(() => {
    if (
      titleEditing &&
      titleEditingIdentityRef.current !== titleDocumentIdentity
    ) {
      titleEditingRef.current = false;
      titleEditingIdentityRef.current = null;
      setTitleEditing(false);
    }
  }, [titleDocumentIdentity, titleEditing]);

  return {
    titleEditing: titleEditingCurrentDocument,
    titleDraft,
    setTitleDraft(value: string) {
      titleController.markDirty(value.trim() ? value : editorTitle);
      updateTitleDraft(value);
    },
    handleTitleSave,
    handleTitleCancel,
    handleTitleEditStart,
  };
}
