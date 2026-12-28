import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { createDocument, getSchema } from "@tiptap/core";
import {
  getDetailEditorExtensions,
  readDetailContent,
} from "@/features/editor/detailEditorExtensions";
import { ExternalLink } from "lucide-react";
import { CodexContentEditor } from "@/features/codex/components/CodexContentEditor";
import { openEditorDocument } from "@/application/editor/openEditorDocument";
import { defaultEditorNavigationPorts } from "@/features/editor/editorNavigationPorts";
import { useAutoSave, type AutoSaveSaveOptions } from "@/hooks/useAutoSave";
import { useDetachedDraft } from "@/hooks/detachedDrafts";
import {
  AlreadyNotifiedSaveError,
  SaveDeferredError,
} from "@/features/editor/document/saveErrors";
import type { EventRow } from "./api";
import {
  createEditorInstanceId,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  holdConflict,
  KeepInterruptedError,
} from "@/features/concurrency/keepConflictHold";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getEvent } from "./api";
import { useCenterBodyHandoff } from "@/features/codex/components/useCenterBodyHandoff";
import {
  isCenterBodyClaimed,
  isCenterBodyTakenOver,
  registerDetailBodySave,
} from "@/features/editor/centerBodyClaims";
import { watchOpenedTabs } from "@/features/editor/centerOpenSaveFailure";
import { keepMineInStandaloneEditor } from "@/features/editor/standaloneKeepMine";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import { toast } from "sonner";
import type { ChronicleWriteOptions } from "@/application/chronicle/chronicleCommands";

/** 中央が閉じた後、手元の版より古い行が返った時に読み直す回数。 */
const MAX_BODY_RELOADS = 3;

/** 同じ本文か。保存した文字列は、書き手や既定の属性の有無で変わるので、文書で比べる。 */
function isSameDetail(a: string, b: string): boolean {
  if (a === b) return true;
  const schema = getSchema(getDetailEditorExtensions());
  const [x, y] = [a, b].map((raw) => {
    const read = readDetailContent(raw);
    return read.readable ? createDocument(read.content, schema) : null;
  });
  return !!x && !!y && x.eq(y);
}

interface ChronicleDetailFieldProps {
  event: EventRow;
  /** Event title input and composition starts in the owning inspector. */
  readTitleActivity?: () => number;
  /** 詳細を patch 保存する（ChroniclePanel.handlePatch 経由の tracked-write）。 */
  onPatchDetail: (
    detail: string,
    baseVersion: number,
    options?: ChronicleWriteOptions,
  ) => Promise<{ version: number }>;
  /** Seed the owning Event aggregate queue before paused peer drafts resume. */
  onResolveExternalVersion?: (version: number) => void;
}

/**
 * 出来事インスペクタの「詳細」欄。Codex 説明欄と同じ TipTap ミニエディタ
 * （Codex ハイライト・ProseMirror JSON 保存）を再利用する。右上「エディタで開く」
 * で本文用 EditorPane タブに展開できる。
 *
 * `content` prop は初期値のみで、以後の反映は CodexContentEditor 内の live-sync
 * （sceneContentStore）が担う。親は `key={event.id}` で出来事切替時に remount し、
 * 初期 content を更新すること。
 */
export function ChronicleDetailField({
  event,
  readTitleActivity,
  onPatchDetail,
  onResolveExternalVersion,
}: ChronicleDetailFieldProps) {
  const { t } = useTranslation();
  // CodexContentEditor は labelable な form control でないため htmlFor では結べない。
  // role=group + aria-labelledby でラベル「詳細」をエディタ領域全体に関連付ける。
  const labelId = useId();
  // 最新のシリアライズ済み content を保持し、autosave が stale を書かないようにする。
  const contentRef = useRef(event.detail ?? "");
  // 下書きの土台：読んだ詳細か、最後に保存した詳細。
  const savedDetailRef = useRef(event.detail ?? "");
  const retiredRef = useRef(false);
  /** 戻した下書きを、まだ 1 回も保存していない（保存先と比べてから書く）。 */
  const verifyBaseRef = useRef(false);
  /** 保存先を読み直している数。読み直す間は下書きを移さない。 */
  const reloadingRef = useRef(0);
  const loadedVersionRef = useRef(event.version);
  const rowVersionRef = useRef(event.version);
  rowVersionRef.current = event.version;
  const detailDirtyRef = useRef(false);
  const editGenerationRef = useRef(0);
  const compositionGenerationRef = useRef(0);
  const composingRef = useRef(false);
  /** 「保持」で書く間は、押した時の編集の世代と、選ぶ前に読んだ詳細。 */
  const keepRef = useRef<{
    generation: number;
    detail: string;
    held: ReturnType<typeof holdConflict>;
    /** 外の書込みが分かり、書かずに取りやめた。 */
    stopped: boolean;
  } | null>(null);
  const editorInstanceIdRef = useRef(createEditorInstanceId("event-mini"));
  /** 中央がこの本文を持つ間と、その後の読み直しまで true。受け渡しの hook が設定する。 */
  const bodyBlockedRef = useRef(false);
  const [reloadToken, setReloadToken] = useState(0);
  const documentKey = useMemo<DocumentKey>(
    () => ({ kind: "chronicle-event", id: event.id }),
    [event.id],
  );
  const documentStateKey = externalDocumentStateKey(documentKey);
  const externalReloadNonce = useExternalWriteStore(
    (state) => state.reloadNonce[documentStateKey] ?? 0,
  );
  const hasExternalConflict = useExternalWriteStore((state) =>
    state.conflicts.some(
      (conflict) =>
        externalDocumentStateKey(conflict.documentKey ?? conflict.sceneId) ===
        documentStateKey,
    ),
  );
  const seenExternalReloadRef = useRef(externalReloadNonce);

  const applyPersistedReload = useCallback(
    (version: number, detail: string | null) => {
      loadedVersionRef.current = version;
      contentRef.current = detail ?? "";
      savedDetailRef.current = detail ?? "";
      detailDirtyRef.current = false;
      composingRef.current = false;
      verifyBaseRef.current = false;
      setReloadToken((token) => token + 1);
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
      useExternalWriteStore.getState().shiftConflict(documentKey);
    },
    [documentKey],
  );

  const markDirty = useCallback(() => {
    editGenerationRef.current += 1;
    detailDirtyRef.current = true;
    useEditorSessionStore
      .getState()
      .setDocumentDirty(documentKey, true, editorInstanceIdRef.current);
  }, [documentKey]);

  useEffect(() => {
    const instanceId = editorInstanceIdRef.current;
    const handlePeerSave = (binding: LoadedEditorBinding) => {
      if (binding.kind === "chronicle-event" && binding.id === event.id) {
        loadedVersionRef.current = Math.max(
          loadedVersionRef.current,
          binding.loadedVersion,
        );
      }
    };
    registerPersistedBindingHandler(documentKey, instanceId, handlePeerSave);
    return () => {
      unregisterPersistedBindingHandler(
        documentKey,
        instanceId,
        handlePeerSave,
      );
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, instanceId);
    };
  }, [documentKey, event.id]);

  useEffect(() => {
    if (seenExternalReloadRef.current === externalReloadNonce) return;
    seenExternalReloadRef.current = externalReloadNonce;
    let cancelled = false;
    reloadingRef.current += 1;
    void getEvent(getCurrentProjectId(), event.id)
      .then((latest) => {
        if (!latest) {
          if (!cancelled) {
            detailDirtyRef.current = false;
            useEditorSessionStore
              .getState()
              .setDocumentDirty(
                documentKey,
                false,
                editorInstanceIdRef.current,
              );
            useExternalWriteStore.getState().shiftConflict(documentKey);
          }
          return;
        }
        if (!cancelled) applyPersistedReload(latest.version, latest.detail);
      })
      .catch((error) => {
        if (cancelled) return;
        debugLog.warn(
          "ChronicleDetail",
          "persisted reload failed",
          errorDetail(error),
        );
        toast.error(
          t("autoSave.failed", {
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
      })
      .finally(() => {
        reloadingRef.current -= 1;
      });
    return () => {
      cancelled = true;
    };
  }, [applyPersistedReload, documentKey, event.id, externalReloadNonce, t]);

  /** 読む間に打った・変換中なら、何も書かず帯を残す。 */
  const assertUntouchedSince = useCallback((generation: number) => {
    if (editGenerationRef.current !== generation || composingRef.current) {
      throw new AlreadyNotifiedSaveError(
        "Chronicle detail was edited while it was being kept",
      );
    }
  }, []);

  // 読み直しの間も欄は残る。打っていない欄には新しい版を取り込む（打った欄は保存が照合する）。
  useEffect(() => {
    if (
      event.version <= loadedVersionRef.current ||
      detailDirtyRef.current ||
      composingRef.current ||
      bodyBlockedRef.current ||
      hasExternalConflict
    ) {
      return;
    }
    if (isSameDetail(event.detail ?? "", savedDetailRef.current)) {
      loadedVersionRef.current = event.version;
    } else applyPersistedReload(event.version, event.detail);
  }, [applyPersistedReload, event.detail, event.version, hasExternalConflict]);

  const save = useCallback(
    async (options?: AutoSaveSaveOptions) => {
      // 変換中の読みは保存しない（背景の保存は少し後にやり直す）。
      if (options?.background && composingRef.current) {
        throw new SaveDeferredError();
      }
      // 中央が読んだ後は本文を書かない（中央が読む前の保存は通す）。
      if (isCenterBodyTakenOver("chronicle-event", event.id)) return;
      const saveGeneration = editGenerationRef.current;
      const detail = contentRef.current;
      const baseVersion = loadedVersionRef.current;
      const keep = keepRef.current;
      // 欄が外れた後のやり直し、戻した下書き、触らず「保持」した後の最初の保存、手元より
      // 新しい版の行を見た後の保存は、土台の詳細が変わっていたら書かない。パネルは版を
      // 大きい方で書くので、版の衝突では上書きが止まらない。読みと書きは順番待ちの中で行う。
      const verifiedBaseVersion = async () => {
        const latest = await getEvent(getCurrentProjectId(), event.id);
        if (!latest) throw new Error(`Event '${event.id}' no longer exists`);
        const currentDetail = latest.detail ?? "";
        if (keep !== null) {
          assertUntouchedSince(keep.generation);
          keep.held.assertCurrent(() => {
            keep.stopped = true;
          });
          // 保持が読んだ後に、外の書込みが詳細を替えた。
          if (currentDetail !== keep.detail) {
            keep.stopped = true;
            throw new KeepInterruptedError(
              "Chronicle detail changed while it was being kept",
            );
          }
          // 保持を選んだ時の詳細を、外れた後の比較の土台にする。
          savedDetailRef.current = currentDetail;
        } else if (
          currentDetail !== savedDetailRef.current &&
          currentDetail !== detail
        ) {
          if (retiredRef.current) {
            // 帯は出せないので、版の衝突と同じ文で知らせる（内部の文は画面に出さない）。
            toast.error(t("codex.detail.editConflict"));
            throw new AlreadyNotifiedSaveError(
              "Chronicle detail changed while its editor was detached",
            );
          }
          // 出ている欄は帯で選んでもらう。
          useExternalWriteStore.getState().pushConflict({
            documentKey,
            sceneId: event.id,
            domain: "event",
            opType: "event.update",
            entityId: event.id,
          });
          throw new AlreadyNotifiedSaveError(
            "Chronicle detail changed before its restored draft was saved",
          );
        }
        return latest.version;
      };
      const writeOptions: ChronicleWriteOptions = {
        ...(options?.preexistingDraft === true
          ? { preexistingDraft: true }
          : {}),
        ...(keep !== null ||
        retiredRef.current ||
        verifyBaseRef.current ||
        rowVersionRef.current > loadedVersionRef.current
          ? { resolveBaseVersion: verifiedBaseVersion }
          : {}),
      };
      const result =
        Object.keys(writeOptions).length > 0
          ? await onPatchDetail(detail, baseVersion, writeOptions)
          : await onPatchDetail(detail, baseVersion);
      loadedVersionRef.current = result.version;
      savedDetailRef.current = detail;
      verifyBaseRef.current = false;
      announcePersistedBinding(documentKey, editorInstanceIdRef.current, {
        kind: "chronicle-event",
        id: event.id,
        loadedVersion: result.version,
      });
      if (editGenerationRef.current === saveGeneration) {
        detailDirtyRef.current = false;
        useEditorSessionStore
          .getState()
          .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
      }
    },
    [assertUntouchedSince, documentKey, event.id, onPatchDetail, t],
  );

  const autoSave = useAutoSave(save, 2000, {
    detachedOwner: () => `chronicle-event:${event.id}`,
    onActivate: () => {
      retiredRef.current = false;
    },
    onRetire: () => {
      retiredRef.current = true;
    },
  });
  const { schedule, cancel, pause, resume, flush } = autoSave;

  useEffect(() => {
    if (hasExternalConflict) pause();
    else resume();
  }, [hasExternalConflict, pause, resume]);

  useDetachedDraft<string>(`chronicle-event:${event.id}:detail`, autoSave, {
    read: () => ({ value: contentRef.current, base: savedDetailRef.current }),
    canRestore: () =>
      reloadingRef.current === 0 &&
      !bodyBlockedRef.current &&
      !isCenterBodyClaimed("chronicle-event", event.id),
    isEdited: () => editGenerationRef.current > 0,
    restore: (draft) => {
      contentRef.current = draft.value;
      savedDetailRef.current = draft.base;
      verifyBaseRef.current = true;
      setReloadToken((token) => token + 1);
      markDirty();
      schedule();
      void flush().catch(() => {});
    },
  });

  const keepOwnerRef = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    keepOwnerRef.current = Symbol();
    return () => {
      keepOwnerRef.current = null;
    };
  }, [event.id, event.projectId]);

  const handleKeepMine = useCallback(async () => {
    const owner = keepOwnerRef.current;
    const authority = captureMutationAuthority(
      getCurrentProjectId(),
      getCurrentProjectId,
    );
    const held = holdConflict(documentKey);
    const generation = editGenerationRef.current;
    const compositionGeneration = compositionGenerationRef.current;
    const titleActivity = readTitleActivity?.();
    const assertCurrentOwner = () => {
      if (
        owner === null ||
        keepOwnerRef.current !== owner ||
        !isCurrentMutationAuthority(authority)
      ) {
        throw new AlreadyNotifiedSaveError("Chronicle detail owner changed");
      }
    };
    let latest: EventRow | null;
    try {
      latest = await getEvent(authority.projectId, event.id);
      await held.confirmRead();
    } catch (error) {
      assertCurrentOwner();
      throw error;
    }
    assertCurrentOwner();
    if (!latest) throw new Error(`Event '${event.id}' no longer exists`);
    assertUntouchedSince(generation);
    // 確定せずに取り消した変換も、読取り待ちの間に入力したものとして扱う。
    if (compositionGenerationRef.current !== compositionGeneration) {
      throw new AlreadyNotifiedSaveError(
        "Chronicle detail composition started while it was being kept",
      );
    }
    if (readTitleActivity?.() !== titleActivity) {
      throw new AlreadyNotifiedSaveError(
        "Chronicle title was edited while its detail was being kept",
      );
    }
    loadedVersionRef.current = latest.version;
    onResolveExternalVersion?.(latest.version);
    if (
      detailDirtyRef.current &&
      !isSameDetail(contentRef.current, savedDetailRef.current)
    ) {
      const keep = {
        generation,
        detail: latest.detail ?? "",
        held,
        stopped: false,
      };
      keepRef.current = keep;
      try {
        resume();
        schedule();
        await flush();
      } catch (error) {
        // 保持を取りやめた時は帯を残し、自動で書かない（pause の effect は走り直さない）。
        if (
          editGenerationRef.current !== generation ||
          composingRef.current ||
          keep.stopped
        ) {
          pause();
        }
        throw error;
      } finally {
        keepRef.current = null;
      }
    } else {
      // 触っていない本文は書かず、外の変更を残す。土台は動かさず、次の保存は照合する。
      verifyBaseRef.current = true;
      if (detailDirtyRef.current) {
        cancel();
        detailDirtyRef.current = false;
        useEditorSessionStore
          .getState()
          .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
      }
    }
    try {
      held.assertCurrent();
      if (bodyBlockedRef.current) {
        // 詳細の保存を待つ間に、帯の出ない書込みが通り過ぎたかもしれない。
        await held.confirmRead();
        assertCurrentOwner();
        assertUntouchedSince(generation);
      }
      // 本文は中央が持つ。中央に版を取り直させて保存させる。
      if (bodyBlockedRef.current) await keepMineInStandaloneEditor(documentKey);
    } catch (error) {
      assertCurrentOwner();
      // 照合の間に中央の帯で解決されていれば、再開の合図はもう来ない。
      // 中央の保持が取りやめた時も、帯が残るなら自動保存は止めたままにする。
      if (hasExternalEditConflictForStateKey(documentStateKey)) pause();
      throw error;
    }
  }, [
    assertUntouchedSince,
    cancel,
    documentKey,
    documentStateKey,
    event.id,
    flush,
    onResolveExternalVersion,
    pause,
    readTitleActivity,
    resume,
    schedule,
  ]);

  const handleReload = useCallback(() => {
    cancel();
  }, [cancel]);

  const handleContentChange = useCallback(
    (content: string) => {
      contentRef.current = content;
      markDirty();
      schedule();
    },
    [markDirty, schedule],
  );

  /** 中央が DB を読む前の保存。本文が保存できなければ reject する。 */
  const flushOwnDrafts = async () => {
    await flush();
    if (detailDirtyRef.current) {
      throw new Error("chronicle detail is still unsaved");
    }
  };
  const flushOwnDraftsRef = useRef(flushOwnDrafts);
  flushOwnDraftsRef.current = flushOwnDrafts;
  // 中央が読む前に待つ口。欄が外れた後の保存も、決着まで残る。useAutoSave より後に
  // 宣言する（外れる時に、AutoSave の保存が先に始まる）。
  useEffect(() => {
    // この保存に失敗した中央が戻り方を決めるので、タブを開く操作を記録する。
    watchOpenedTabs();
    return registerDetailBodySave("chronicle-event", event.id, () =>
      flushOwnDraftsRef.current(),
    );
  }, [event.id]);

  const { bodyReadOnly, openInCentralTab, bodyWriteBlocked } =
    useCenterBodyHandoff({
      kind: "chronicle-event",
      entryId: event.id,
      center: "none",
      reloadToken: externalReloadNonce,
      flushOwnDrafts,
      loadBodyAfterCenter: async () => {
        // 手元の版より古い行は当てずに読み直す。
        let latest: Awaited<ReturnType<typeof getEvent>>;
        for (let attempt = 1; ; attempt += 1) {
          latest = await getEvent(getCurrentProjectId(), event.id);
          if (!latest || latest.version >= loadedVersionRef.current) break;
          if (attempt === MAX_BODY_RELOADS) {
            throw new Error("chronicle event stayed behind the editor version");
          }
        }
        return () => {
          // 書けていない下書きがあれば残し、版も進めない（保存は衝突になる）。
          if (!latest || detailDirtyRef.current) return;
          loadedVersionRef.current = latest.version;
          contentRef.current = latest.detail ?? "";
          savedDetailRef.current = latest.detail ?? "";
          setReloadToken((token) => token + 1);
        };
      },
    });
  bodyBlockedRef.current = bodyWriteBlocked;

  // EditorPane タブ側の編集を contentRef に反映（次回 autosave での巻き戻し防止）。
  const handleExternalSync = useCallback((content: string) => {
    contentRef.current = content;
  }, []);

  return (
    <div
      role="group"
      aria-labelledby={labelId}
      onCompositionStart={() => {
        compositionGenerationRef.current += 1;
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
        // 変換の後で、保存までの時間を数え直す。
        if (detailDirtyRef.current) schedule();
      }}
      className="flex flex-col gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2.5"
    >
      <ExternalEditConflictBanner
        nodeId={event.id}
        documentKey={documentKey}
        editorInstanceId={editorInstanceIdRef.current}
        onKeepMine={handleKeepMine}
        onReload={handleReload}
      />
      <div className="flex items-center justify-between">
        <span id={labelId} className="text-xs font-medium text-foreground">
          {t("chronicle.detail.label", "詳細")}
        </span>
        <button
          type="button"
          onClick={() =>
            openEditorDocument(
              {
                target: {
                  kind: "chronicle-event",
                  documentId: event.id,
                  label: event.title,
                },
                mode: "pinned",
                revealEditor: true,
                focusEditor: false,
                syncSceneContext: false,
              },
              defaultEditorNavigationPorts,
            )
          }
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent"
          title={t("chronicle.detail.openInEditor", "エディタで開く")}
        >
          <ExternalLink className="h-3 w-3" />
          {t("chronicle.detail.openInEditor", "エディタで開く")}
        </button>
      </div>
      {openInCentralTab && (
        <p
          role="status"
          data-testid="chronicle-body-center-notice"
          className="text-[11px] text-muted-foreground"
        >
          {t("codex.detail.bodyOpenInCentralEditor")}
        </p>
      )}
      <CodexContentEditor
        key={`${event.id}-${reloadToken}`}
        content={contentRef.current}
        onContentChange={handleContentChange}
        entryId={event.id}
        entryKind="chronicle_event"
        onExternalSync={handleExternalSync}
        readOnly={bodyReadOnly}
        writeBlocked={bodyWriteBlocked}
        centerClaimEntryId={event.id}
        centerClaimKind="chronicle-event"
      />
    </div>
  );
}
