import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { MutableRefObject } from "react";
import type { Editor, EditorEvents } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { isEditorViewReady } from "@/features/editor/isEditorViewReady";
import { registerDiscardPreparation } from "@/lib/closePreparation";
import { getLoadedProjectId } from "@/application/project/currentProjectAuthority";
import type { CliInputRecoveryResult } from "@/application/chat/chatStoreTypes";
import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  getCurrentWorkspaceIdentity,
  isCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { useChatStore } from "../chatStore";
import { CHAT_COMMANDS } from "../extensions/chatCommands";
import { getChatInputDraftPurges } from "../chatInputDraftPurge";
import {
  clearQueuedInput,
  draftScopeSlot,
  flushUnboundChatInputReturn,
  getQueuedInput,
  hasPendingQueueHead,
  putChatInputReturn,
  receiveChatInputReturns,
  stageReturnedDraft,
  subscribeChatInputReturns,
  type QueueHead,
} from "../chatInputReturns";
import {
  chatInputDraftKey,
  hasChatInputDraft,
  isChatInputDraftPurged,
  readChatInputDraft,
  removeChatInputDraft,
  stageChatInputDraft,
  writeChatInputDraft,
  type ChatInputDraftContent,
  type ChatInputDraftTarget,
  type ChatInputDraftWriteResult,
} from "../chatInputDraftStorage";

const historyCutDraftWriters = new WeakMap<
  Editor,
  (doc: ProseMirrorNode) =>
    | {
        isStored: () => boolean;
        apply: () => void;
        rollback: () => void;
      }
    | ChatInputDraftWriteResult
>();

export function getHistoryCutDraftWriter(editor: Editor) {
  return historyCutDraftWriters.get(editor);
}

/** 入力が止まってから保存するまでの待ち（ms）。 */
export const CHAT_INPUT_DRAFT_DEBOUNCE_MS = 1000;

// 欄が閉じている間や、別の会話に退避中の未保存稿も終了時に確認する。
registerDiscardPreparation(() => {
  let notified = false;
  return () => {
    if (!hasPendingQueueHead()) return true;
    if (!notified) toast.error(i18next.t("closeSaveFailure.chatDraftNotSaved"));
    notified = true;
    return false;
  };
});

interface DraftBinding {
  key: string;
  target: ChatInputDraftTarget;
  /** bind した時点の削除記録の長さ。これより後の削除と照合する。 */
  purgeIndex: number;
  /** 持ち越し後の未編集稿。送信受付後は入力欄を空にする update まで区別する。 */
  carry: "untouched" | "sent" | null;
  /** 未保存の変化があるか。 */
  pending: boolean;
  /** 入力欄の今の内容が、この鍵に保存済みか（"saved"）を表す直近の結果。 */
  lastResult: ChatInputDraftWriteResult | "restored" | null;
  /** 送信のために作られた session へ、新しいチャットの内容を引き継いだ bind か。 */
  carriedFromSend: boolean;
  /**
   * 保存できない内容（上限超過など）を、保存済みの下書きがある鍵へ持ち越した bind か。
   * 上限超過のときに移り先の保存を消さない。
   */
  protectStored: boolean;
  returned?: boolean;
  /** 空欄を経て打ち直すこともあるので、削除の予約中は最後の保存版を覚えておく。 */
  stored?: ChatInputDraftContent;
  /** 編集で後続が本文に入った後も、先頭を含む稿が保存できるまで守る。 */
  unsavedHead?: QueueHead;
  queued?: {
    text: string;
    base: ProseMirrorNode;
    commandId: string | null;
  };
  submission?: symbol;
  /** 変換中などで、まだ返却を欄に反映できていない先頭。 */
  returning?: CheckingDraft;
}

// 欄の再 mount をまたいで、保存した一つの稿のうち追記だけを編集する。
interface CheckingDraft {
  head: ChatInputDraftContent;
  tail: ChatInputDraftContent | null;
  stored: ChatInputDraftContent | null;
  current?: () =>
    | { binding: DraftBinding; flush: () => void; save: () => void }
    | undefined;
}
const checkingDrafts = new Map<string, CheckingDraft>();

function withHead(
  head: ChatInputDraftContent,
  tail: ChatInputDraftContent | null,
) {
  if (!tail) return head;
  return {
    doc: {
      type: "doc",
      content: [...(head.doc.content ?? []), ...(tail.doc.content ?? [])],
    },
    commandId: tail.commandId ?? head.commandId,
  };
}

function ownsStoredDraft(
  checking: CheckingDraft,
  stored: ChatInputDraftContent | null,
) {
  return (
    !!checking.stored &&
    JSON.stringify(stored) === JSON.stringify(checking.stored)
  );
}

function draftCommand(binding: DraftBinding, current: string | null) {
  return binding.queued ? binding.queued.commandId : current;
}

/** 送信の直前の保存先と、そのときに既にあった session の id。 */
export interface ChatInputDraftSendCapture {
  submission: symbol;
  key: string;
  commandId: string | null;
  sessionIds: ReadonlySet<string>;
  onCliNoResponse: (sessionId: string) => CliInputRecoveryResult;
  returnInput: (sessionId: string, text: string) => boolean;
  waitForAcceptance: (
    sessionId: string,
    text: string,
  ) => (accepted: boolean) => void;
}

export interface ChatInputDraftController {
  editor: Editor | null;
  isChecking: () => boolean;
  /** 送信の直前に、いまの保存先と既存の session を捕まえる。 */
  captureForSend: () => ChatInputDraftSendCapture | null;
  /**
   * 送信が受け付けられた後、捕まえた保存先の下書きを消す。今の保存先も、それが捕まえた
   * 保存先か送信のために作られた session（引き継ぎ先）のときだけ消す。入力欄を空にして
   * よい（入力欄が送った内容のままである）とき true。
   */
  discardAfterSend: (capture: ChatInputDraftSendCapture | null) => boolean;
  /** 入力欄を空にした後（A/B の採用など）、今の保存先の下書きを消す。 */
  discardCurrent: () => void;
  /** editor の update 以外の変化（保留中の slash command）を保存の予約に載せる。 */
  scheduleSave: () => void;
  receive: () => void;
}

function isDraftDocEmpty(doc: ProseMirrorNode): boolean {
  if (doc.textContent.trim() !== "") return false;
  let hasMention = false;
  doc.descendants((node) => {
    if (node.type.name === "mention") hasMention = true;
    return !hasMention;
  });
  return !hasMention;
}

/** 送った・空にした内容の保存を消し、bind を初期の状態に戻す。 */
function resetBinding(binding: DraftBinding, keepStored = false): void {
  if (!keepStored) removeChatInputDraft(binding.key);
  if (binding.queued) clearQueuedInput(binding.key);
  binding.queued = undefined;
  binding.pending = false;
  binding.carry = null;
  binding.carriedFromSend = false;
  binding.protectStored = false;
  binding.lastResult = "removed";
  binding.stored = undefined;
  binding.unsavedHead = undefined;
  binding.returned = false;
}

function isCurrentTarget(target: ChatInputDraftTarget) {
  const chat = useChatStore.getState();
  return (
    !chat.isLoadingSessions &&
    !chat.isLoadingMessages &&
    getCurrentWorkspaceIdentity()?.path === target.workspacePath &&
    (chat.activeProjectId ?? getLoadedProjectId()) === target.projectId &&
    chat.activeSessionId === target.sessionId &&
    (target.sessionId !== null ||
      draftScopeSlot(chat.chatScope, chat.activeSceneId, chat.scopeAnchorId) ===
        target.scopeSlot)
  );
}

function isKnownCommand(id: string | null): id is string {
  return id !== null && CHAT_COMMANDS.some((command) => command.id === id);
}

function restoredCommandId(id: string | null): string | null {
  return isKnownCommand(id) ? id : null;
}

function matchesStoredDraft(
  key: string,
  doc: ProseMirrorNode,
  commandId: string | null,
): boolean {
  const stored = readChatInputDraft(key);
  if (!stored || restoredCommandId(stored.commandId) !== commandId)
    return false;
  try {
    return doc.type.schema.nodeFromJSON(stored.doc).eq(doc);
  } catch {
    return false;
  }
}

/**
 * チャット入力の書きかけを project／session ごとに保存し、再起動・再 mount 後に戻す。
 *
 * - 入力の後 1 秒の debounce、blur／visibilitychange（hidden）／pagehide／beforeunload／
 *   unmount で flush する。空になったら保存を消す。
 * - 復元は入力欄が空のときだけ。先に打ち始めた内容は上書きしない。
 * - 別の session へ移ったら、今の内容は元の session に残して入力欄を入れ替える。
 *   新しいチャット（session 未作成）で打った内容は、送信のために作られた session へ引き継ぐ。
 * - AI の文脈（`registerInputDraftProvider`）・監査・ログには関与しない。
 */
export function useChatInputDraftPersistence(
  editor: Editor | null,
  pendingCommandRef: MutableRefObject<string | null>,
  /** 送信の受付中か。送信のために作られた session へだけ、新しいチャットの内容を引き継ぐ。 */
  submittingRef: MutableRefObject<boolean>,
): ChatInputDraftController {
  const activeProjectId = useChatStore((s) => s.activeProjectId);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const chatScope = useChatStore((s) => s.chatScope);
  const activeSceneId = useChatStore((s) => s.activeSceneId);
  const scopeAnchorId = useChatStore((s) => s.scopeAnchorId);
  const loading = useChatStore((s) => s.isLoadingSessions);
  const loadingMessages = useChatStore((s) => s.isLoadingMessages);
  const workspacePath = useSyncExternalStore(
    subscribeCurrentWorkspaceIdentity,
    () => getCurrentWorkspaceIdentity()?.path ?? null,
  );

  // 会話一覧の取得中は保存先を待つ。選択した会話の履歴取得中は移り先の鍵を使う。
  const projectId = activeProjectId ?? getLoadedProjectId();
  const target = useMemo<ChatInputDraftTarget | null>(() => {
    if (loading || !projectId || workspacePath === null) return null;
    return {
      workspacePath,
      projectId,
      sessionId: activeSessionId,
      scopeSlot: draftScopeSlot(chatScope, activeSceneId, scopeAnchorId),
    };
  }, [
    loading,
    projectId,
    workspacePath,
    activeSessionId,
    chatScope,
    activeSceneId,
    scopeAnchorId,
  ]);
  const targetKey = target ? chatInputDraftKey(target) : null;

  const bindingRef = useRef<DraftBinding | null>(null);
  const latestDocRef = useRef<ProseMirrorNode | null>(null);
  const timerRef = useRef<number | null>(null);
  const sendCaptureRef = useRef<ChatInputDraftSendCapture | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const save = useCallback(
    (replaceKey?: string): void => {
      clearTimer();
      const binding = bindingRef.current;
      const doc = binding?.queued?.base ?? latestDocRef.current;
      if (!binding || !doc) return;
      binding.pending = false;
      // 予約後に届いた稿も保護する。削除記録の照合は通常の保存と同じにする。
      if (
        binding.carry &&
        !isChatInputDraftPurged(binding.target, binding.purgeIndex) &&
        hasChatInputDraft(binding.key)
      ) {
        binding.protectStored = true;
        binding.lastResult = null;
        return;
      }
      const checking = binding.returning ?? checkingDrafts.get(binding.key);
      const tail = isDraftDocEmpty(doc)
        ? null
        : {
            doc: doc.toJSON(),
            commandId: draftCommand(binding, pendingCommandRef.current),
          };
      const write = (content: ChatInputDraftContent | null) =>
        writeChatInputDraft(
          binding.key,
          binding.target,
          binding.purgeIndex,
          content,
          Date.now(),
          !!checking ||
            binding.protectStored ||
            !!binding.carry ||
            !!binding.unsavedHead ||
            !!getQueuedInput(binding.key)?.queueHead,
          binding.carry ? { replaceKey } : undefined,
        );
      let content = checking ? withHead(checking.head, tail) : tail;
      let result = write(content);
      if (checking) {
        checking.tail = tail;
        if (result === "saved") checking.stored = content;
        else if (result === "too-large" && binding.returning) {
          // 先頭は返却待ちが持つ。一緒に保存できないときは、追記だけを保存する。
          content = tail;
          result = write(content);
        }
      }
      if (result === "purged") {
        // 履歴の全消去で消えた分は、すぐには書き戻さない。新しいチャット（n:）の入力欄に
        // 残った文は、次の flush（blur・別の会話へ移る前など）で保存する。全消去で session は
        // すべて消えるので、s: の鍵へは書き戻さない（移り先へ持ち越す）。session／project の
        // 削除は恒久の記録なので、引き続き書かない。
        binding.purgeIndex = getChatInputDraftPurges().length;
        binding.pending =
          content !== null &&
          binding.target.sessionId === null &&
          !isChatInputDraftPurged(binding.target, binding.purgeIndex);
      }
      if (result === "saved" || result === "removed" || result === "purged") {
        binding.stored = result === "saved" && content ? content : undefined;
        binding.unsavedHead = undefined;
      }
      binding.lastResult = result;
    },
    [clearTimer, pendingCommandRef],
  );

  const flush = useCallback(() => {
    if (bindingRef.current?.pending) save();
  }, [save]);

  const bindChecking = useCallback(
    (checking: CheckingDraft, binding: DraftBinding) => {
      checking.current = () =>
        bindingRef.current === binding &&
        isEditorViewReady(editor) &&
        editor.view.dom.isConnected
          ? { binding, flush, save }
          : undefined;
    },
    [editor, flush, save],
  );

  const scheduleSave = useCallback(
    (carried = false) => {
      const binding = bindingRef.current;
      if (!binding) return;
      binding.carry = carried ? "untouched" : null;
      binding.pending = true;
      clearTimer();
      timerRef.current = window.setTimeout(save, CHAT_INPUT_DRAFT_DEBOUNCE_MS);
    },
    [clearTimer, save],
  );

  useEffect(() => {
    if (!AGENT_RUN_NOTIFY_ENABLED || !editor || !targetKey || !target) return;
    historyCutDraftWriters.set(editor, (doc) => {
      const binding = bindingRef.current;
      const isBound = () =>
        bindingRef.current === binding &&
        getCurrentWorkspaceIdentity()?.path === target.workspacePath &&
        getLoadedProjectId() === target.projectId &&
        useChatStore.getState().activeSessionId === target.sessionId;
      if (
        !binding ||
        binding.key !== targetKey ||
        target.sessionId === null ||
        !isBound() ||
        isDraftDocEmpty(doc)
      )
        return "unavailable";
      flush();
      const previous = editor.state.doc;
      const selection = editor.state.selection;
      const previousBinding = { ...binding };
      const commandId = pendingCommandRef.current;
      const content = { doc: doc.toJSON(), commandId };
      const staged = stageChatInputDraft(binding, content);
      if (typeof staged === "string") return staged;
      let applied: ProseMirrorNode | undefined;
      return {
        isStored: staged.isStored,
        apply: () => {
          editor.commands.setContent(doc.toJSON());
          applied = editor.state.doc;
          clearTimer();
          binding.pending = false;
          binding.carry = null;
          binding.protectStored = false;
          binding.lastResult = "saved";
          binding.stored = content;
          binding.unsavedHead = undefined;
          editor.commands.focus("end");
        },
        rollback: () => {
          staged.rollback();
          if (
            editor.isDestroyed ||
            !isBound() ||
            editor.state.doc !== applied ||
            pendingCommandRef.current !== commandId
          )
            return;
          clearTimer();
          editor.commands.setContent(previous.toJSON(), { emitUpdate: false });
          editor.commands.setTextSelection({
            from: selection.from,
            to: selection.to,
          });
          latestDocRef.current = editor.state.doc;
          Object.assign(binding, previousBinding);
        },
      };
    });
    return () => {
      historyCutDraftWriters.delete(editor);
    };
  }, [editor, targetKey, target, pendingCommandRef, clearTimer, flush]);

  const receive = useCallback(
    (mode?: "pagehide" | "loading") => {
      const binding = bindingRef.current;
      if (!binding || !isEditorViewReady(editor)) return;
      const pending = getQueuedInput(binding.key);
      const head = pending?.queueHead;
      const draft = binding.queued?.base ?? editor.state.doc;
      const busy = submittingRef.current || editor.view.composing;
      receiveChatInputReturns({
        key: binding.key,
        mode: mode === "pagehide" ? mode : undefined,
        busy: busy || mode === "loading",
        read: () =>
          isDraftDocEmpty(draft)
            ? null
            : {
                doc: draft.toJSON(),
                text: draft.textBetween(0, draft.content.size, "\n\n"),
                commandId: draftCommand(binding, pendingCommandRef.current),
                submission: binding.submission,
              },
        write: ({ doc, commandId }, receivedHead) => {
          binding.returning = undefined;
          binding.queued = undefined;
          editor.commands.setContent(doc);
          pendingCommandRef.current = restoredCommandId(commandId);
          latestDocRef.current = editor.state.doc;
          binding.returned = true;
          if (receivedHead) binding.unsavedHead = receivedHead;
          save();
        },
      });
      // 大き過ぎて見送った返却は欄が空くのを待つ。今の欄は追記だけの稿として扱う。
      if (!mode && !busy && binding.returning) {
        binding.returning = undefined;
        save();
      }
      if (mode || busy || !isCurrentTarget(binding.target)) return;
      const queued = pending?.text;
      if (!queued || binding.queued?.text === queued) return;
      // 次の手入力まで、通常稿と保存しない返却分を分けておく。
      const base = binding.queued?.base ?? editor.state.doc;
      const commandId = draftCommand(binding, pendingCommandRef.current);
      // 順番待ちだけを Markdown として読み、一件目と書きかけはノードのまま残す。
      editor
        .chain()
        .setContent(queued, { emitUpdate: false })
        .command(({ tr }) => {
          let rest = base.content;
          if (head) {
            const first = editor.schema.nodeFromJSON(head.doc).content;
            if (rest.cut(0, first.size).eq(first)) {
              tr.insert(0, first);
              rest = rest.cut(first.size);
            }
          }
          if (!isDraftDocEmpty(base)) tr.insert(tr.doc.content.size, rest);
          tr.setSelection(Selection.atEnd(tr.doc));
          return true;
        })
        .run();
      latestDocRef.current = editor.state.doc;
      binding.queued = { text: queued, base, commandId };
    },
    [editor, pendingCommandRef, save, submittingRef],
  );

  const parkReturn = useCallback(() => {
    const binding = bindingRef.current;
    const doc = binding?.queued?.base ?? latestDocRef.current;
    if (!binding?.returned || !doc || isDraftDocEmpty(doc)) return;
    if (binding.lastResult === "purged") return;
    const { target, purgeIndex } = binding;
    const content = {
      doc: doc.toJSON(),
      commandId: draftCommand(binding, pendingCommandRef.current),
    };
    const queueHead =
      binding.unsavedHead ?? getQueuedInput(binding.key)?.queueHead;
    putChatInputReturn({
      target,
      purgeIndex,
      ...content,
      queueHead,
      replaces: queueHead ? binding.stored : undefined,
      text: doc.textBetween(0, doc.content.size, "\n\n"),
      staged:
        binding.lastResult === "saved"
          ? stageReturnedDraft(binding, content)
          : undefined,
    });
  }, [pendingCommandRef]);

  // 入力の変化と flush の契機。
  useEffect(() => {
    if (!editor) return;
    const onUpdate = ({
      editor: updated,
      transaction,
    }: EditorEvents["update"]) => {
      // setEditable だけでも update が来る。持ち越しを移り先の編集にしない。
      if (!transaction.docChanged) return;
      latestDocRef.current = updated.state.doc;
      const binding = bindingRef.current;
      if (!binding) return;
      binding.submission = undefined;
      if (binding.queued) {
        binding.unsavedHead ??= getQueuedInput(binding.key)?.queueHead;
        clearQueuedInput(binding.key);
        binding.queued = undefined;
      }
      const empty = isDraftDocEmpty(updated.state.doc);
      if (empty) {
        binding.unsavedHead = undefined;
        binding.returned = false;
        binding.protectStored = false;
        // 受付時に送った稿だけを処理済み。欄を空にするための削除は予約しない。
        if (binding.carry === "sent") {
          binding.carry = null;
          return;
        }
      }
      scheduleSave();
      if (empty) receive();
    };
    const onPageHide = () => {
      flush();
      receive("pagehide");
    };
    const onCompositionEnd = () => queueMicrotask(receive);
    const dom = isEditorViewReady(editor) ? editor.view.dom : null;
    dom?.addEventListener("compositionend", onCompositionEnd);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    editor.on("update", onUpdate);
    editor.on("blur", flush);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", flush);
    const unregister = registerDiscardPreparation(() => {
      const binding = bindingRef.current;
      const workspace = getCurrentWorkspaceIdentity();
      const confirmed = () => {
        if (
          !isEditorViewReady(editor) ||
          editor.view.composing ||
          binding !== bindingRef.current
        )
          return false;
        const doc = binding?.queued?.base ?? editor.state.doc;
        const empty = isDraftDocEmpty(doc);
        if (
          !binding ||
          !workspace ||
          !isCurrentWorkspaceIdentity(workspace) ||
          !isCurrentTarget(binding.target) ||
          !latestDocRef.current?.eq(editor.state.doc) ||
          isChatInputDraftPurged(binding.target, binding.purgeIndex)
        )
          return empty;
        // 入力の予約だけを処理する。空なら削除の成否にかかわらず失う稿はない。
        flush();
        const checking = checkingDrafts.get(binding.key);
        if (checking)
          return (
            binding.lastResult !== "too-large" &&
            binding.lastResult !== "unavailable" &&
            ownsStoredDraft(checking, readChatInputDraft(binding.key))
          );
        if (empty) return true;
        if (binding.lastResult !== "saved" && binding.lastResult !== "restored")
          return false;
        return matchesStoredDraft(
          binding.key,
          doc,
          draftCommand(binding, pendingCommandRef.current),
        );
      };
      let notified = false;
      return () => {
        if (confirmed()) return true;
        if (
          !notified &&
          isEditorViewReady(editor) &&
          !isDraftDocEmpty(editor.state.doc)
        ) {
          notified = true;
          toast.error(i18next.t("closeSaveFailure.chatDraftNotSaved"));
        }
        return false;
      };
    });
    return () => {
      unregister();
      flush();
      clearTimer();
      editor.off("update", onUpdate);
      editor.off("blur", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      dom?.removeEventListener("compositionend", onCompositionEnd);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", flush);
    };
  }, [editor, flush, clearTimer, scheduleSave, pendingCommandRef, receive]);

  // 保存先の bind と、保存先が変わったときの入れ替え・復元。
  useLayoutEffect(() => {
    if (!isEditorViewReady(editor) || !target || !targetKey) return;
    const previous = bindingRef.current;
    if (previous?.key === targetKey) return;
    if (previous?.queued) {
      editor.commands.setContent(previous.queued.base.toJSON(), {
        emitUpdate: false,
      });
      latestDocRef.current = editor.state.doc;
      pendingCommandRef.current = previous.queued.commandId;
      previous.queued = undefined;
    }
    // 前の保存先へ flush する。保存の後に削除があったなら一度照合し、履歴の全消去で
    // 消えただけなら入力欄の内容を保存し直す（入れ替えで入力欄から消すため）。
    if (
      previous &&
      (previous.pending ||
        isChatInputDraftPurged(
          previous.target,
          // 保存不能の稿は恒久削除だけを照合し、履歴全消去後も再予約しない。
          previous.lastResult === "unavailable"
            ? Number.MAX_SAFE_INTEGER
            : previous.purgeIndex,
        ))
    ) {
      save();
    }
    if (previous?.pending) save();

    const next: DraftBinding = {
      key: targetKey,
      target,
      purgeIndex: getChatInputDraftPurges().length,
      carry: null,
      pending: false,
      lastResult: null,
      carriedFromSend: false,
      protectStored: false,
    };
    const doc = editor.state.doc;
    latestDocRef.current = doc;
    if (!isDraftDocEmpty(doc)) {
      // 送信の直前に新しいチャットだった保存先から、そのときに無かった session
      // （送信のために作られた session）へ移ったときだけ引き継ぐ。既存の session を
      // 選んだときは引き継がない。
      const sendCapture = sendCaptureRef.current;
      const carriesToCreatedSession =
        previous !== null &&
        submittingRef.current &&
        sendCapture !== null &&
        sendCapture.key === previous.key &&
        previous.target.sessionId === null &&
        target.sessionId !== null &&
        !sendCapture.sessionIds.has(target.sessionId) &&
        previous.target.projectId === target.projectId &&
        previous.target.workspacePath === target.workspacePath;
      // 履歴の全消去で消えた session（s:）の内容は、どこにも残っていないので持ち越す。
      // session の削除（恒久の記録）なら、削除した会話と一緒に入力欄からも消す。
      const clearedSession =
        previous !== null &&
        previous.lastResult === "purged" &&
        previous.target.sessionId !== null &&
        !isChatInputDraftPurged(previous.target, Number.MAX_SAFE_INTEGER);
      const storedUnderPrevious =
        previous !== null &&
        !clearedSession &&
        (checkingDrafts.has(previous.key) ||
          previous.returning ||
          previous.lastResult === "saved" ||
          previous.lastResult === "restored" ||
          previous.lastResult === "purged");
      if (previous?.returned && !clearedSession && !carriesToCreatedSession)
        parkReturn();
      else if (carriesToCreatedSession || !storedUnderPrevious) {
        bindingRef.current = next;
        // 最初の bind 前に打った内容は、この会話の入力として保存する。
        if (!previous) {
          scheduleSave();
          return;
        }
        next.returned = previous.returned;
        next.submission = previous.submission;
        next.carry = "untouched";
        next.carriedFromSend = carriesToCreatedSession;
        if (carriesToCreatedSession) {
          // 送信の引継ぎはその場で書き、同じ稿が残っている旧い鍵だけを後で消す。
          const replaceKey =
            storedUnderPrevious &&
            matchesStoredDraft(previous.key, doc, pendingCommandRef.current)
              ? previous.key
              : undefined;
          save(replaceKey);
          if (
            replaceKey &&
            (next.lastResult === "saved" || next.lastResult === "too-large")
          )
            removeChatInputDraft(replaceKey);
        } else {
          next.protectStored = hasChatInputDraft(targetKey);
          if (!next.protectStored) scheduleSave(true);
        }
        return;
      }
      // 別の会話へ移った。今の内容は前の保存先に残っている（削除済みなら消えている）ので、
      // 入力欄を空にしてから移り先の下書きを入れる。
      editor.commands.setContent("", { emitUpdate: false });
      pendingCommandRef.current = null;
      latestDocRef.current = editor.state.doc;
    }
    bindingRef.current = next;

    const stored = readChatInputDraft(targetKey);
    const checking = checkingDrafts.get(targetKey);
    if (checking) bindChecking(checking, next);
    const draft =
      checking && (!stored || ownsStoredDraft(checking, stored))
        ? checking.tail
        : stored;
    if (!draft) return;
    try {
      // schema に合わない保存値は捨てる（TipTap の警告に本文を出させない）。
      editor.schema.nodeFromJSON(draft.doc).check();
    } catch {
      removeChatInputDraft(targetKey);
      return;
    }
    editor.commands.setContent(draft.doc, { emitUpdate: false });
    pendingCommandRef.current = restoredCommandId(draft.commandId);
    latestDocRef.current = editor.state.doc;
    next.stored = {
      doc: editor.state.doc.toJSON(),
      commandId: pendingCommandRef.current,
    };
    next.lastResult = "restored";
  }, [
    editor,
    target,
    targetKey,
    bindChecking,
    save,
    scheduleSave,
    pendingCommandRef,
    submittingRef,
    parkReturn,
  ]);

  useLayoutEffect(() => {
    // 読込中も欄の鍵を購読し、未接続の下書きとして書き出さない。完了時に再購読する。
    const key = targetKey ?? (loading ? bindingRef.current?.key : null);
    if (!editor || !key) return;
    return subscribeChatInputReturns(
      key,
      loading || loadingMessages ? () => receive("loading") : receive,
    );
  }, [editor, targetKey, receive, loading, loadingMessages]);
  useEffect(() => () => parkReturn(), [editor, parkReturn]);

  const captureForSend = useCallback((): ChatInputDraftSendCapture | null => {
    const binding = bindingRef.current;
    if (!binding || !editor) {
      sendCaptureRef.current = null;
      return null;
    }
    const doc = editor.state.doc;
    const commandId = pendingCommandRef.current;
    const { target } = binding;
    // 今の欄の内容を送る。欄を開いた後に履歴を消していても、その前の稿としては扱わない。
    const purgeIndex = getChatInputDraftPurges().length;
    const content = { doc: doc.toJSON(), commandId };
    const submission = Symbol();
    binding.submission = submission;
    // 429 の返却と再送を取り消した回も、後続の有無にかかわらず先頭稿を守る。
    const queueHead = { doc: content.doc, overflow: false };
    const returnInput = (
      sessionId: string,
      text: string,
      staged?: ReturnType<typeof stageReturnedDraft>,
    ) =>
      putChatInputReturn({
        staged,
        target: { ...target, sessionId },
        purgeIndex,
        text,
        submission,
        queueHead,
        ...content,
      });
    const capture: ChatInputDraftSendCapture = {
      submission,
      key: binding.key,
      commandId,
      sessionIds: new Set(
        useChatStore.getState().sessions.map((session) => session.id),
      ),
      returnInput,
      waitForAcceptance: (sessionId, text) => {
        const destination = { ...target, sessionId };
        const key = chatInputDraftKey(destination);
        const result = writeChatInputDraft(
          key,
          destination,
          purgeIndex,
          content,
        );
        const checking: CheckingDraft = {
          head: content,
          tail: null,
          stored: result === "saved" ? content : null,
        };
        checkingDrafts.set(key, checking);
        if (bindingRef.current?.key === key)
          bindChecking(checking, bindingRef.current);
        return (accepted) => {
          if (checkingDrafts.get(key) !== checking) return;
          const current = checking.current?.();
          current?.flush();
          checkingDrafts.delete(key);
          if (isChatInputDraftPurged(destination, purgeIndex)) return;
          const ownsStored = () =>
            ownsStoredDraft(checking, readChatInputDraft(key));
          const saveTail = () => {
            if (!ownsStored() && hasChatInputDraft(key)) return;
            // 合算時の上限超過を引き継がず、欄にも追記だけの保存結果を残す。
            const bound = checking.current?.();
            if (bound) bound.save();
            else
              writeChatInputDraft(key, destination, purgeIndex, checking.tail);
          };
          if (accepted) return saveTail();
          // 合算で上限を超えたときも、追記と返却待ちの先頭を別々に守る。
          if (!ownsStoredDraft(checking, withHead(content, checking.tail)))
            saveTail();
          else if (current && checking.stored)
            // 合わせた文を保存できず退避するときも、保存済みのこの稿と重ねない。
            current.binding.stored = checking.stored;
          if (current) current.binding.returning = checking;
          returnInput(sessionId, text, {
            // 元の欄は追記だけ、新たに開いた欄は返却分を含む保存稿を読んでいる。
            isStored: () => !checking.current?.() && ownsStored(),
            rollback: saveTail,
          });
          flushUnboundChatInputReturn(key);
        };
      },
      onCliNoResponse: (sessionId) => {
        const destination = { ...target, sessionId };
        const key = chatInputDraftKey(destination);
        if (isChatInputDraftPurged(destination, purgeIndex)) return false;
        const current = bindingRef.current;
        const visible =
          isCurrentTarget(destination) &&
          isEditorViewReady(editor) &&
          editor.view.dom.isConnected;
        if (
          visible &&
          sendCaptureRef.current === capture &&
          editor.state.doc === doc &&
          pendingCommandRef.current === commandId
        ) {
          // 欄そのものが送った内容を持つので、保存値とは照合しない（保存は debounce で書かれる）。
          return true;
        }
        if (getQueuedInput(key)) {
          const returned = returnInput(
            sessionId,
            doc.textBetween(0, doc.content.size, "\n\n"),
          );
          flushUnboundChatInputReturn(key);
          if (returned && queueHead.overflow) return "overflow";
          return returned;
        }
        if (hasChatInputDraft(key)) return false;
        if (!visible || current?.key !== key) {
          return (
            writeChatInputDraft(
              key,
              destination,
              purgeIndex,
              content,
              Date.now(),
              true,
              {},
            ) === "saved"
          );
        }
        if (
          !editor.isEmpty ||
          editor.view.composing ||
          pendingCommandRef.current !== null
        )
          return false;
        if (!editor.commands.setContent(content.doc)) return false;
        pendingCommandRef.current = commandId;
        return true;
      },
    };
    sendCaptureRef.current = capture;
    return capture;
  }, [editor, bindChecking, pendingCommandRef]);

  const discardAfterSend = useCallback(
    (capture: ChatInputDraftSendCapture | null): boolean => {
      if (sendCaptureRef.current === capture) sendCaptureRef.current = null;
      const binding = bindingRef.current;
      if (!capture) return true;
      const carried = binding?.carry === "untouched";
      const doc = latestDocRef.current;
      const matches = (key: string) =>
        doc && matchesStoredDraft(key, doc, capture.commandId);
      if (!carried || (capture.key !== binding.key && matches(capture.key)))
        removeChatInputDraft(capture.key);
      const ownsComposer =
        binding !== null &&
        (binding.key === capture.key ||
          (binding.carriedFromSend &&
            binding.submission === capture.submission));
      if (ownsComposer) {
        clearTimer();
        const keepStored =
          carried && (binding.lastResult !== "saved" || !matches(binding.key));
        resetBinding(binding, keepStored);
        binding.carry = "sent";
      }
      return ownsComposer;
    },
    [clearTimer],
  );

  const discardCurrent = useCallback(() => {
    clearTimer();
    const binding = bindingRef.current;
    if (binding) resetBinding(binding);
  }, [clearTimer]);

  return useMemo(
    () => ({
      editor,
      isChecking: () =>
        !!bindingRef.current &&
        (!!bindingRef.current.returning ||
          checkingDrafts.has(bindingRef.current.key)),
      captureForSend,
      discardAfterSend,
      discardCurrent,
      scheduleSave,
      receive,
    }),
    [
      editor,
      captureForSend,
      discardAfterSend,
      discardCurrent,
      scheduleSave,
      receive,
    ],
  );
}
