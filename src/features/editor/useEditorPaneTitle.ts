import { useEffect, useRef, useState, type RefObject } from "react";
import { registerEntryCopySource } from "@/features/codex/entryCopySources";
import type { Editor } from "@tiptap/core";
import type { TFunction } from "i18next";
import { toast } from "sonner";
import {
  useLatestValueDraftController,
  type LatestValueDraftController,
  type LatestValueDraftPersistContext,
} from "@/application/lifecycle/latestValueDraftController";
import type { QuiescenceParticipantFlushOptions } from "@/application/lifecycle/quiescenceParticipants";
import { useQuiescentDraftParticipant } from "@/application/lifecycle/useQuiescentDraftParticipant";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { uiUpdateEvent } from "@/features/agent-writes/event";
import { announceOwnWrite } from "@/features/codex/announceOwnWrite";
import { getCodexEntry } from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { externalDocumentStateKey } from "@/features/concurrency/externalWriteStore";
import {
  documentKeyFromBinding,
  type DocumentKey,
  type EditorInstanceId,
} from "@/features/editor/document/documentKey";
import type { DocumentLoadFailure } from "@/features/editor/document/loadFailure";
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
  titleEditingRef?: RefObject<boolean>;
  contentType: TabContentType;
  nodeId: string;
  documentKey: DocumentKey | null;
  loadedDocumentKeyRef: RefObject<DocumentKey | null>;
  editorInstanceIdRef: RefObject<EditorInstanceId>;
  mutationGate: EditorMutationGate;
  /** 読込みに失敗した文書。題名の入力欄を開かせず、開いていれば未保存の題名を捨てて閉じる。 */
  loadFailure: DocumentLoadFailure | null;
  flush: () => Promise<void>;
  setChronicleEventTitle: (title: string) => void;
  t: TFunction;
}

export function useEditorPaneTitle({
  editor,
  editorTitle,
  titleEditingRef: sharedTitleEditingRef,
  contentType,
  nodeId,
  documentKey: titleDocumentKey,
  loadedDocumentKeyRef,
  editorInstanceIdRef,
  mutationGate,
  loadFailure,
  flush,
  setChronicleEventTitle,
  t,
}: EditorPaneTitleOptions) {
  const loadFailed = loadFailure !== null;
  const isChronicleEventMode = contentType === "chronicle_event";
  const updateNodeTitle = useTreeStore((s) => s.updateNodeTitle);
  const updateCodexEntryStore = useCodexStore((s) => s.update);
  const updateSnippetEntryStore = useSnippetStore((s) => s.update);

  const [titleEditing, setTitleEditing] = useState(false);
  const [titleDraft, updateTitleDraft] = useState("");
  const localTitleEditingRef = useRef(false);
  const titleEditingRef = sharedTitleEditingRef ?? localTitleEditingRef;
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
        if (snapshot.binding.phaseId !== null) {
          // 段階表示の題名も項目の名前。読み直した版で書く。画面の題名と読み直した名前が
          // 違えば、外で改名された後なので書かず、既存の編集競合の表示を出す。
          const fresh = await getCodexEntry(
            getCurrentProjectId(),
            nodeId,
          ).catch((error: unknown) => {
            debugLog.warn(
              "EditorPane",
              "title re-read failed",
              errorDetail(error),
            );
            return undefined;
          });
          if (!fresh) {
            toast.error(t("codex.store.updateFailed"));
            throw new Error(
              `Codex title target could not be re-read: ${nodeId}`,
            );
          }
          if (fresh.name !== editorTitle) {
            toast.error(t("codex.store.editConflict"));
            throw new Error(`Codex title base is stale: ${nodeId}`);
          }
          const outcome = await updateCodexEntryStore(
            nodeId,
            { name: trimmed },
            { baseVersion: fresh.version, baseRow: fresh },
          );
          if (!outcome.persisted) {
            throw new Error(`Codex title was not persisted: ${nodeId}`);
          }
          // baseVersion を渡すと store は構造の書込みの知らせを出さないので、ここで出す。
          announceOwnWrite("codex", nodeId, outcome.version);
          return;
        }
        const outcome = await updateCodexEntryStore(
          nodeId,
          { name: trimmed },
          { baseVersion: snapshot.binding.loadedVersion },
        );
        if (!outcome.persisted) {
          throw new Error(`Codex title was not persisted: ${nodeId}`);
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
          snapshot.binding.loadedVersion,
        );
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
  const titleControllerRef = useRef(titleController);
  titleControllerRef.current = titleController;
  useEffect(() => {
    if (contentType !== "codex") return;
    return registerEntryCopySource(nodeId, {
      read: () => {
        const controller = titleControllerRef.current;
        const name = controller.latestValue.trim();
        return controller.dirty && name ? { name } : {};
      },
    });
  }, [contentType, nodeId]);

  const titleEditingCurrentDocument =
    titleEditing &&
    titleEditingIdentityRef.current === titleDocumentIdentity &&
    !loadFailed;

  const handleTitleEditStart = () => {
    // 読めなかった文書は題名を保存できない（保存の対象が未ロード）。入力欄を開かせない。
    if (loadFailed) return;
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
    generation: () => titleController.generation,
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
  }, [titleDocumentIdentity, titleEditing, titleEditingRef]);

  // 読込みの開始で識別が変わり、入力欄を離れた未保存の題名（待ちは participant の中にだけ
  // 残る）。保存先を失っているので、その文書の読込みが失敗したら捨てる。
  const detachedDraftsRef = useRef(
    new Map<
      LatestValueDraftController<string>,
      { nodeId: string; documentKey: DocumentKey | null }
    >(),
  );
  const lastDraftRef = useRef({
    controller: titleController,
    nodeId,
    documentKey: titleDocumentKey,
  });
  if (lastDraftRef.current.controller !== titleController) {
    const { controller, ...owner } = lastDraftRef.current;
    if (controller.dirty) detachedDraftsRef.current.set(controller, owner);
    lastDraftRef.current = {
      controller: titleController,
      nodeId,
      documentKey: titleDocumentKey,
    };
  }

  // 読込みが成功したら、待っている下書きの一覧を空にする（捨てるのは読込みが失敗した時だけ）。
  // 一覧から外すだけで、下書き自体は participant に残り、通常の保存の道に任せる。読込み中に
  // 打った題名のように保存先が決まらないものが保存できない件は、この変更の外（元から）。
  useEffect(() => {
    if (titleDocumentKey) detachedDraftsRef.current.clear();
  }, [titleDocumentKey]);

  // 読込みの失敗で、題名は保存できなくなった（保存先が未ロード）。開いている入力欄は閉じ、
  // 未保存の題名は、その文書の入力欄を離れて待っているものも含めて捨てる。残すと終了前の
  // flush が毎回失敗し、保存されない変更の印も消えない。
  const failedNodeId = loadFailure?.nodeId ?? null;
  useEffect(() => {
    if (failedNodeId === null) return;
    if (titleEditing) {
      titleController.reset(editorTitle);
      titleEditingRef.current = false;
      titleEditingIdentityRef.current = null;
      updateTitleDraft(editorTitle);
      setTitleEditing(false);
    }
    for (const [controller, owner] of detachedDraftsRef.current) {
      if (owner.nodeId !== failedNodeId) continue;
      controller.reset(controller.persistedValue);
      detachedDraftsRef.current.delete(controller);
      if (owner.documentKey) {
        useEditorSessionStore
          .getState()
          .setDocumentDirty(
            owner.documentKey,
            false,
            editorInstanceIdRef.current,
          );
      }
    }
  }, [
    failedNodeId,
    titleEditing,
    titleController,
    editorTitle,
    titleEditingRef,
    editorInstanceIdRef,
  ]);

  const followsCodexTitle =
    contentType === "codex" &&
    !titleController.dirty &&
    titleDraft === titleController.persistedValue;
  return {
    titleEditing: titleEditingCurrentDocument,
    titleDraft: followsCodexTitle ? editorTitle : titleDraft,
    setTitleDraft(value: string) {
      if (followsCodexTitle) titleController.reset(editorTitle);
      titleController.markDirty(value.trim() ? value : editorTitle);
      updateTitleDraft(value);
    },
    handleTitleSave,
    handleTitleCancel,
    handleTitleEditStart,
  };
}
