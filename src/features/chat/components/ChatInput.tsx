import { PROFILE_ACTIVATION_UI_ENABLED } from "@/features/profile-egress/profileActivationAvailability";
import {
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useMemo,
} from "react";
import { createPortal } from "react-dom";
import type { MutableRefObject } from "react";
import {
  Send,
  Square,
  ChevronDown,
  Sparkles,
  Bot,
  BotOff,
  Lightbulb,
  LightbulbOff,
  X,
  Columns2,
} from "lucide-react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { useEditor, EditorContent, useEditorState } from "@tiptap/react";
import type { ChainedCommands, Editor } from "@tiptap/core";
import { Button } from "@/components/ui/button";
import { notifyAiSaveFailure, useAiSettingsStore } from "../store";
import { useChatStore } from "../chatStore";
import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import {
  captureAgentRunEntryAuthority,
  checkAgentRunEntry,
  type AgentRunSendOptions,
} from "@/application/chat/agentRunInterruptionEntry";
import {
  admitConversationEdit,
  isEditTargetCurrent,
  registerPendingCommandReader,
  snapshotEditTarget,
} from "../chatEgressClosure";
import { editChatHistoryCut } from "../chatEditHistoryCut";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { resolveModelCapabilities } from "../agent/modelLimits";
import {
  parseRoleProviders,
  resolveRolePathConfig,
  resolveRoleModel,
  roleSettingKey,
  ROLE_PROVIDERS_KEY,
} from "../modelRouting";
import { resolveAinoveristApiVariant } from "../aiNovelist";
import { PageRevisionNotice } from "../page/PageRevisionNotice";
import { getChatInputExtensions } from "../extensions/chatInputExtensions";
import { useCodexHighlight } from "@/features/editor/useCodexHighlight";
import { CodexPopover } from "@/features/editor/CodexPopover";
import { isEditorViewReady } from "@/features/editor/isEditorViewReady";
import { useEditorViewReady } from "@/features/editor/useEditorViewReady";
import type { MentionPopupState } from "../extensions/ChatMentionExtension";
import type { CommandPopupState } from "../extensions/ChatSlashCommandExtension";
import {
  MentionPopup,
  MENTION_LISTBOX_ID,
  mentionOptionId,
} from "./MentionPopup";
import {
  ChatCommandPopup,
  CHAT_COMMAND_LISTBOX_ID,
  chatCommandOptionId,
} from "./ChatCommandPopup";
import { ExcludedSceneNoteNotice } from "./ExcludedSceneNoteNotice";
import { ReasoningEffortChip } from "./ReasoningEffortChip";
import type { ReasoningEffortValue } from "./ReasoningEffortChip";
import { useAnchoredPopover } from "@/components/ui/useAnchoredPopover";
import { ChatModelMenu } from "./ChatModelMenu";
import { motion, AnimatePresence } from "motion/react";
import {
  VARIANTS,
  DURATIONS,
  EASINGS,
  useReducedMotion,
} from "@/lib/animation";
import { useChatModelCatalog } from "../useChatModelCatalog";
import { getProviderLabel } from "../providerLabels";
import { getOpenaiCompatibleEndpoints } from "../types";
import {
  applyModelWhitelist,
  applyModelWhitelistToModels,
} from "../chatModelCatalog";
import type { CatalogModel } from "../chatModelCatalog";
import type { MentionItem } from "@/features/codex/CodexMentionExtension";
import { useTreeStore } from "@/features/tree/treeStore";
import { shouldSuggestAgentMode } from "../agentSuggestion";
import { PromptTemplatePicker } from "@/features/prompt-library/PromptTemplatePicker";
import { usePromptLibraryStore } from "@/features/prompt-library/promptLibraryStore";
import type { PromptTemplate } from "@/features/prompt-library/api";
import { AbChatDialog } from "@/features/ab-test/AbChatDialog";
import {
  getCurrentProjectId,
  getCurrentProjectLanguage,
} from "@/features/project/projectStore";
import { buildChatCommandInstruction } from "../extensions/chatCommandInstruction";
import {
  useChatInputDraftPersistence,
  type ChatInputDraftController,
} from "./useChatInputDraftPersistence";

interface ChatSendOptions {
  _onSendCheck?: AgentRunSendOptions["_onSendCheck"];
  _onCliNoResponse?: AgentRunSendOptions["_onCliNoResponse"];
  overrideAgentMode?: boolean;
  /** @ で指定された場面・ノートの ID（送信準備で木の種類を確認する） */
  mentionedSceneIds?: string[];
  /** @ で指定された人物(codex) ID 一覧（作中年表スナップショットの人物 seed） */
  mentionedCodexIds?: string[];
  /** スラッシュコマンド由来の一回限りの指示 (L6 へ注入)。例: /brainstorm の VS。 */
  commandInstruction?: string;
}

interface ChatInputProps {
  onSend: (markdown: string, options?: ChatSendOptions) => Promise<boolean>;
  disabled?: boolean;
  /** AIポリシーまたはプロバイダ未設定により送信不可の場合 true */
  policyDisabled?: boolean;
  editorRef?: MutableRefObject<Editor | null>;
  onDetectedEntries?: (entryIds: string[]) => void;
  /** 入力欄にテキストがあるかどうかを親に通知（QuickActionStrip の表示制御用） */
  onHasTextChange?: (hasText: boolean) => void;
  /** 編集して再送の入口を閉じる（restricted の場面でない会話。DR-DA2B-R6） */
  editDisabled?: boolean;
}

interface ChatInputEditorState {
  hasText: boolean;
  text: string;
  hasMentions: boolean;
}

const EMPTY_CHAT_INPUT_EDITOR_STATE: ChatInputEditorState = {
  hasText: false,
  text: "",
  hasMentions: false,
};

/** Read editor state without touching a TipTap view that is being detached. */
export function readChatInputEditorState(editor: Editor): ChatInputEditorState {
  if (!isEditorViewReady(editor)) return EMPTY_CHAT_INPUT_EDITOR_STATE;
  try {
    const text = editor.getText().trim();
    let hasMentions = false;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "mention") hasMentions = true;
    });
    return { hasText: text.length > 0, text, hasMentions };
  } catch {
    // useEditorState may run once more while TipTap tears down its schema.
    return EMPTY_CHAT_INPUT_EDITOR_STATE;
  }
}

/** 場面・ノートは木の ID としてまとめ、年表の人物 seed とは分ける。 */
function collectMentionIds(editor: Editor) {
  // 編集で各チップに戻せるよう、重複は本文を選ぶ段階で除く。
  const tree: string[] = [];
  const codex = new Set<string>();
  editor.state.doc.descendants((node) => {
    if (node.type.name !== "mention") return;
    const { id, kind } = node.attrs;
    if (typeof id !== "string" || !id) return;
    if (kind === "scene") tree.push(id);
    if (kind === "codex") codex.add(id);
  });
  return {
    mentionedSceneIds: tree.length ? tree : undefined,
    mentionedCodexIds: codex.size ? [...codex] : undefined,
  };
}

/**
 * 編集再開時の chip 再構築ヘルパー。
 *
 * metadata の場面・ノートの ID で現在の題を引く。木から消えた ID は無視する。
 * `@Title` は最初の一致だけ、Markdown の `[mention]` は数が合う時だけ復元する。
 */
export function restoreSceneMentionChips(
  editor: Editor,
  sceneIds: string[],
  chain?: ChainedCommands,
): void {
  const { scenes, nodes } = useTreeStore.getState();
  const idToTitle = new Map(scenes.map((s) => [s.id, s.title]));
  for (const node of nodes) {
    if (node.nodeType === "note") idToTitle.set(node.id, node.title);
  }
  const mentionType = editor.schema.nodes.mention;
  if (!mentionType) return;

  const restore = (chain ?? editor.chain()).command(({ tr, commands }) => {
    // html: false の tiptap-markdown では種類も題も残らない。人物の分が混じれば推測しない。
    const slots: number[] = [];
    tr.doc.descendants((node, pos) => {
      if (!node.text) return;
      for (const match of node.text.matchAll(/\[mention\]/g))
        slots.push(pos + match.index);
    });
    if (slots.length === sceneIds.length) {
      for (let i = slots.length - 1; i >= 0; i--) {
        const id = sceneIds[i];
        const label = idToTitle.get(id);
        if (!label) continue;
        tr.replaceWith(
          slots[i],
          slots[i] + "[mention]".length,
          mentionType.create({ id, label, kind: "scene", role: "mentioned" }),
        );
      }
      return true;
    }
    for (const id of sceneIds) {
      const title = idToTitle.get(id);
      if (!title) continue;
      const needle = `@${title}`;

      // 最初に見つかった範囲を、メンションと直後のスペースに置換する。
      let replaced = false;
      tr.doc.descendants((node, pos) => {
        if (replaced || !node.isText || !node.text) return;
        const idx = node.text.indexOf(needle);
        if (idx < 0) return;
        const from = pos + idx;
        const to = from + needle.length;
        if (!chain) commands.focus();
        commands.insertContentAt({ from, to }, [
          {
            type: "mention",
            attrs: { id, label: title, kind: "scene", role: "mentioned" },
          },
          { type: "text", text: " " },
        ]);
        replaced = true;
      });
    }
    return true;
  });
  if (!chain) restore.run();
}

export function ChatInput({
  onSend,
  disabled,
  policyDisabled,
  editorRef,
  onDetectedEntries,
  onHasTextChange,
  editDisabled,
}: ChatInputProps) {
  const { t } = useTranslation();
  const reduced = useReducedMotion();
  const hasQueuedSend = useChatStore((s) => s.hasQueuedSend);
  const isStreaming = !!disabled || hasQueuedSend;
  const canQueue = useChatStore(
    (s) =>
      s.isStreaming &&
      !!s.activeSessionId &&
      !s.isRateLimitRetryPending &&
      !s.isLoadingSessions &&
      !s.isLoadingMessages,
  );
  const inputBlocked = isStreaming && !canQueue;
  const queued = useChatStore((s) => s.queuedMessages);
  const cancelQueued = useChatStore((s) => s.cancelQueuedMessage);

  const stopGeneration = useChatStore((s) => s.stopGeneration);
  const retryWaiting = useChatStore((s) => s.isRateLimitRetryPending);
  const buildPromptForCopy = useChatStore((s) => s.buildPromptForCopy);
  const appendAdoptedAbTurn = useChatStore((s) => s.appendAdoptedAbTurn);
  const registerInputDraftProvider = useChatStore(
    (s) => s.registerInputDraftProvider,
  );
  const agentMode = useChatStore((s) => s.agentMode);
  const messages = useChatStore((s) => s.messages);
  const editUserMessage = useChatStore((s) => s.editUserMessage);
  const setAgentMode = useChatStore((s) => s.setAgentMode);
  const pendingLookupText = useChatStore((s) => s.pendingLookupText);
  const setPendingLookupText = useChatStore((s) => s.setPendingLookupText);
  const chatScope = useChatStore((s) => s.chatScope);
  const threadFocus = useChatStore((s) => s.threadFocusOverride);

  const aiSettings = useAiSettingsStore((s) => s.settings);
  const saveSettings = useAiSettingsStore((s) => s.saveSettings);
  const chatModelOverride = useAiSettingsStore((s) => s.chatModelOverride);
  const chatProviderOverride = useAiSettingsStore(
    (s) => s.chatProviderOverride,
  );
  const chatModelVariantOverride = useAiSettingsStore(
    (s) => s.chatModelVariantOverride,
  );
  const chatEndpointIdOverride = useAiSettingsStore(
    (s) => s.chatEndpointIdOverride,
  );
  const setChatModelOverride = useAiSettingsStore(
    (s) => s.setChatModelOverride,
  );
  const allModels = useAiSettingsStore((s) => s.models);
  const loadModels = useAiSettingsStore((s) => s.loadModels);
  // 動的 capability レジストリ更新時に caps を再計算する
  useAiSettingsStore((s) => s.modelCapsRevision);
  const modelWhitelistRaw = useSettingsStore((s) => s.get("ai.modelWhitelist"));
  // Agent role/provider overrides change the actual route even when the chat
  // composer model is unchanged. Subscribe to both raw authorities so the
  // toggle capability follows the same precedence as sendMessage.
  useSettingsStore((s) => s.get(roleSettingKey("agent"), ""));
  const roleProvidersRaw = useSettingsStore((s) =>
    s.get(ROLE_PROVIDERS_KEY, ""),
  );
  const models = (() => {
    try {
      const whitelist: string[] = JSON.parse(modelWhitelistRaw || "[]");
      return applyModelWhitelistToModels(allModels, whitelist);
    } catch {
      return allModels;
    }
  })();

  // 非 CLI のチャットモデルは「一時オーバーライド(その場限り) → 既定チャットモデル」
  // の順で解決する。チャットパネルでの選択は一時オーバーライドにのみ反映し、保存される
  // 既定(settings.model)は書き換えない。別プロバイダ一時送信中は、そのモデルが正(active が
  // cli でも cli.model でなく override モデルを表示する)。
  const currentModel = chatProviderOverride
    ? (chatModelOverride ?? "")
    : aiSettings?.provider === "cli"
      ? (aiSettings.cli?.model ?? "")
      : (chatModelOverride ?? aiSettings?.model ?? "");
  // 別プロバイダ override 中は選択時に確定済みの variant を使う(active provider の models に
  // 依存して再解決すると誤った経路になる)。同一プロバイダは従来どおりモデル一覧から解決。
  const selectedApiVariant = chatProviderOverride
    ? (chatModelVariantOverride ?? undefined)
    : resolveAinoveristApiVariant(
        currentModel,
        models,
        aiSettings?.modelApiVariant,
      );
  const capabilitySettings =
    aiSettings && chatProviderOverride
      ? {
          ...aiSettings,
          provider: chatProviderOverride,
          model: currentModel,
          ...(chatEndpointIdOverride
            ? { activeOpenaiCompatibleEndpointId: chatEndpointIdOverride }
            : {}),
        }
      : aiSettings;
  const caps = resolveModelCapabilities(
    currentModel,
    capabilitySettings,
    selectedApiVariant,
  );
  const agentRole = chatModelOverride
    ? undefined
    : resolveRolePathConfig("chat_agent_main", undefined, aiSettings?.provider);
  const agentCapabilityModel =
    chatModelOverride ?? agentRole?.model ?? aiSettings?.model ?? "";
  const agentCapabilityProvider = chatModelOverride
    ? (chatProviderOverride ?? aiSettings?.provider)
    : (agentRole?.provider ?? aiSettings?.provider);
  const agentCapabilitySettings =
    aiSettings && agentCapabilityProvider
      ? {
          ...aiSettings,
          provider: agentCapabilityProvider,
          model: agentCapabilityModel,
          ...(chatEndpointIdOverride
            ? { activeOpenaiCompatibleEndpointId: chatEndpointIdOverride }
            : {}),
        }
      : aiSettings;
  const agentCaps = resolveModelCapabilities(
    agentCapabilityModel,
    agentCapabilitySettings,
    agentRole?.provider ? agentRole.variant : selectedApiVariant,
  );
  const rawAgentRoleModel = chatModelOverride ? "" : resolveRoleModel("agent");
  const rawAgentRoleProvider = rawAgentRoleModel
    ? (parseRoleProviders(roleProvidersRaw).agent?.provider ??
      aiSettings?.provider)
    : null;

  const [modelOpen, setModelOpen] = useState(false);
  // 複数プロバイダ横断のモデルカタログ(ピッカーを開いたら設定済みプロバイダを取得)。
  const { sections: modelSections, loading: catalogLoading } =
    useChatModelCatalog(modelOpen);
  // 保存先はグローバルだが、チェック操作はプロバイダ単位。各セクションに一致する保存値が
  // あるときだけ絞り込み、別プロバイダの選択でセクション全体が消えないようにする。
  const displaySections = useMemo(() => {
    let whitelist: string[];
    try {
      const parsed: unknown = JSON.parse(modelWhitelistRaw || "[]");
      whitelist = Array.isArray(parsed) ? (parsed as string[]) : [];
    } catch {
      whitelist = [];
    }
    return applyModelWhitelist(modelSections, whitelist);
  }, [modelSections, modelWhitelistRaw]);
  // A/B 比較 (③): 現在の下書きプロンプトを 2 構成へ並列送信する専用モーダル。
  // ライブストリーム描画には一切触れない。採用時は会話履歴へ積むため、表示用の
  // 下書き本文 (userDraft) とメンション情報も保持しておく。
  const [abChat, setAbChat] = useState<{
    basePrompt: string;
    userDraft: string;
    promptOptions: NonNullable<Parameters<typeof buildPromptForCopy>[1]>;
    projectId: string;
    isConversationCurrent: () => boolean;
    draftDoc: Editor["state"]["doc"];
    commandId: string | null;
  } | null>(null);
  const abOpening = useRef({ generation: 0, open: false });
  useLayoutEffect(() => {
    const gate = abOpening.current;
    gate.open = abChat !== null;
    return () => {
      gate.generation++;
    };
  }, [abChat]);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  // モデルメニューは入力欄上部に開く。チャットパネル内の stacking context に
  // 埋もれないよう document.body へ portal する。
  const modelPopover = useAnchoredPopover(
    modelTriggerRef,
    modelOpen,
    () => setModelOpen(false),
    "top-start",
  );

  // ポップアップ状態
  const [mentionPopup, setMentionPopup] = useState<MentionPopupState | null>(
    null,
  );
  const [mentionIndex, setMentionIndex] = useState(0);
  const [commandPopup, setCommandPopup] = useState<CommandPopupState | null>(
    null,
  );
  const [commandIndex, setCommandIndex] = useState(0);

  // G18: ↑キーで直前ユーザーメッセージを入力欄に復帰
  const editLastFnRef = useRef<() => void>(() => {});

  const placeholder = isStreaming
    ? t("chat.placeholderStreaming")
    : threadFocus
      ? t("chat.placeholderThread", { title: threadFocus.title })
      : chatScope === "codex"
        ? t("chat.placeholderCodex")
        : chatScope === "snippet"
          ? t("chat.placeholderSnippet")
          : chatScope === "project"
            ? t("chat.placeholderGlobal")
            : chatScope === "folder"
              ? t("chat.placeholderFolder", { kind: t("chat.scope.chapter") })
              : t("chat.placeholderScene");

  // /コマンド選択後の「次の送信」に対して一回限りの指示 (L6) を作る。
  // 送信先の保存・authority 検証が成功するまでは消費せず、失敗時に
  // composer 本文と一緒に再送できるよう保持する。
  const pendingCommandRef = useRef<string | null>(null);
  const activeSessionId = useChatStore((state) => state.activeSessionId);
  const pendingSubmissions = useRef(new Set<string | null>());
  const [submittedIds, setSubmittedIds] = useState<ReadonlySet<string | null>>(
    new Set(),
  );
  // 新しいチャットの送信中は、そのために作られた会話でも編集と二重送信を止める。
  const [knownSessions, setKnownSessions] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const isSubmitting =
    submittedIds.has(activeSessionId) ||
    (submittedIds.has(null) &&
      activeSessionId !== null &&
      !knownSessions.has(activeSessionId));
  const submissionPendingRef = useRef(false);
  // 書きかけの保存先。送信の受付で消せるよう、submitDraft から参照する。
  const draftDiscardRef = useRef<ChatInputDraftController | null>(null);
  const buildPendingCommandInstruction = useCallback(
    (commandId: string | null = pendingCommandRef.current) => {
      const lang = getCurrentProjectLanguage().startsWith("en") ? "en" : "ja";
      return buildChatCommandInstruction(commandId, lang, {
        cot: aiSettings?.provider !== "cli",
      });
    },
    [aiSettings?.provider],
  );
  const submitDraft = useCallback(
    async (
      markdown: string,
      options?: Omit<ChatSendOptions, "commandInstruction">,
    ): Promise<void> => {
      const sessionId = useChatStore.getState().activeSessionId;
      if (
        inputBlocked ||
        isSubmitting ||
        pendingSubmissions.current.has(sessionId) ||
        draftDiscardRef.current?.isChecking()
      )
        return;
      const editor = draftDiscardRef.current?.editor;
      if (
        useChatStore.getState().isStreaming &&
        (pendingCommandRef.current ||
          (editor && readChatInputEditorState(editor).hasMentions))
      )
        return;
      pendingSubmissions.current.add(sessionId);
      submissionPendingRef.current = true;
      setSubmittedIds((ids) => new Set(ids).add(sessionId));
      if (sessionId === null)
        setKnownSessions(
          new Set(useChatStore.getState().sessions.map(({ id }) => id)),
        );
      const unlock = () =>
        setSubmittedIds((ids) => {
          const next = new Set(ids);
          next.delete(sessionId);
          return next;
        });
      const commandId = pendingCommandRef.current;
      const commandInstruction = buildPendingCommandInstruction(commandId);
      const draftCapture = draftDiscardRef.current?.captureForSend() ?? null;
      const clearSentDraft = () => {
        if (
          !draftCapture &&
          useChatStore.getState().activeSessionId !== sessionId
        )
          return;
        const controller = draftDiscardRef.current;
        if (
          controller?.discardAfterSend(draftCapture) &&
          isEditorViewReady(controller.editor)
        ) {
          if (pendingCommandRef.current === commandId)
            pendingCommandRef.current = null;
          controller.editor.commands.clearContent();
        }
      };
      let failed = false;
      let accepted = false;
      let finishCheck: ((accepted: boolean) => void) | undefined;
      try {
        const cancelled = useChatStore.getState().cancelRateLimitRetry();
        accepted = await onSend(markdown, {
          ...options,
          ...(editor && collectMentionIds(editor)),
          commandInstruction,
          _onSendCheck: (id) => {
            if (!draftCapture || finishCheck) return;
            clearSentDraft();
            finishCheck = draftCapture.waitForAcceptance(id, markdown);
            unlock();
          },
          _onCliNoResponse: (sessionId, returnAs) => {
            if (!draftCapture) return false;
            if (returnAs)
              return draftCapture.returnInput(sessionId, returnAs.text);
            failed = true;
            const result = draftCapture.onCliNoResponse(sessionId);
            if (result !== false || !cancelled) return result;
            return draftCapture.returnInput(sessionId, markdown);
          },
        });
        if (accepted && !failed && !finishCheck) clearSentDraft();
      } catch {
        return;
      } finally {
        pendingSubmissions.current.delete(sessionId);
        submissionPendingRef.current = pendingSubmissions.current.size > 0;
        if (finishCheck) finishCheck(accepted);
        else unlock();
        draftDiscardRef.current?.receive();
      }
    },
    [buildPendingCommandInstruction, inputBlocked, isSubmitting, onSend],
  );

  // キーマップは editor 作成時のままなので、送信先と入力可否は最新の回を使う。
  const submitRef = useRef(submitDraft);
  useLayoutEffect(() => {
    submitRef.current = submitDraft;
  }, [submitDraft]);

  const handleStop = () => {
    stopGeneration("author_stop", "author_button");
  };

  const editor = useEditor({
    extensions: getChatInputExtensions({
      placeholder,
      onSubmit: (markdown) => submitRef.current(markdown),
      onStop: handleStop,
      onEditLast: () => editLastFnRef.current(),
      setMentionPopup: (state) => {
        setMentionPopup(state);
        setMentionIndex(0);
      },
      setCommandPopup: (state) => {
        setCommandPopup(state);
        setCommandIndex(0);
      },
    }),
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        class: "chat-input-prosemirror",
      },
    },
  });
  const editorViewReady = useEditorViewReady(editor);
  const mountedEditor =
    editorViewReady && isEditorViewReady(editor) ? editor : null;

  // 書きかけを project／session ごとに端末へ保存し、再起動・再 mount 後に戻す。
  const draftPersistence = useChatInputDraftPersistence(
    mountedEditor,
    pendingCommandRef,
    submissionPendingRef,
  );
  useEffect(() => {
    draftDiscardRef.current = draftPersistence;
  }, [draftPersistence]);

  // editorRef を親に公開
  useEffect(() => {
    if (editorRef) editorRef.current = editor;
  }, [editor, editorRef]);

  // a11y: 補完ポップアップ(listbox)と入力欄の combobox 的な aria 配線。
  // editorProps.attributes は生成時固定のため、開閉・選択の変化は
  // contenteditable の DOM 属性を直接同期する（aria 属性のみ、挙動不変）。
  useEffect(() => {
    // React may reconnect passive effects after TipTap has detached a view.
    // Re-probe here instead of trusting the render-time readiness snapshot.
    if (!isEditorViewReady(mountedEditor)) return;
    const dom = mountedEditor.view.dom;
    // popup オブジェクトは extension の onUpdate 毎に新規参照になるため、
    // 実際に値が変わったときだけ DOM を書き換える
    const sync = (name: string, value: string | null) => {
      if (value === null) {
        if (dom.hasAttribute(name)) dom.removeAttribute(name);
      } else if (dom.getAttribute(name) !== value) {
        dom.setAttribute(name, value);
      }
    };
    const mentionOpen = mentionPopup !== null && mentionPopup.items.length > 0;
    const commandOpen = commandPopup !== null && commandPopup.items.length > 0;
    if (mentionOpen || commandOpen) {
      // items 縮小に index の追従が一瞬遅れても存在しない option id を指さない
      const clamp = (index: number, length: number) =>
        Math.max(0, Math.min(index, length - 1));
      sync("aria-expanded", "true");
      sync(
        "aria-controls",
        mentionOpen ? MENTION_LISTBOX_ID : CHAT_COMMAND_LISTBOX_ID,
      );
      sync(
        "aria-activedescendant",
        mentionOpen && mentionPopup !== null
          ? mentionOptionId(clamp(mentionIndex, mentionPopup.items.length))
          : commandPopup !== null
            ? chatCommandOptionId(
                clamp(commandIndex, commandPopup.items.length),
              )
            : null,
      );
    } else {
      sync("aria-expanded", "false");
      sync("aria-controls", null);
      sync("aria-activedescendant", null);
    }
  }, [mountedEditor, mentionPopup, mentionIndex, commandPopup, commandIndex]);

  // G18: editLastFnRef を最新の messages/editor に合わせて更新
  useEffect(() => {
    editLastFnRef.current = () => {
      if (!editor || (PROFILE_ACTIVATION_UI_ENABLED && editDisabled)) return;
      const userMessages = messages.filter((m) => m.role === "user");
      const last = userMessages[userMessages.length - 1];
      if (!last) return;
      if (AGENT_RUN_NOTIFY_ENABLED) {
        if (editor.isEmpty)
          void editChatHistoryCut(
            last.id,
            () => editor,
            restoreSceneMentionChips,
          );
        return;
      }
      // 再送が capture に入らないときは、定数に依らず状態を読む（DR-DA2B-R17、R29）。
      const target = snapshotEditTarget(useChatStore.getState(), last.id, {
        // 保留中の slash command は再送に付く（R32）。
        commandInstruction: buildPendingCommandInstruction(),
      });
      void admitConversationEdit({
        target,
        // 削除の前提：editor が生きていて、空のまま（ArrowUp は空の入力欄でだけ発火する。
        // 読取の間に打った文字を上書きしない。DR-DA2B-R20、R21）。
        isCurrent: () =>
          !editor.isDestroyed &&
          editor.isEmpty &&
          isEditTargetCurrent(target, useChatStore.getState()),
        proceed: () => {
          const { content, mentionedSceneIds } = editUserMessage(last.id);
          if (content) {
            editor.commands.setContent(content);
            // Markdown に残らない場面・ノートの ID を metadata から戻す。
            if (mentionedSceneIds && mentionedSceneIds.length > 0) {
              restoreSceneMentionChips(editor, mentionedSceneIds);
            }
            editor.commands.focus("end");
          }
        },
      });
    };
  }, [
    editor,
    editDisabled,
    messages,
    editUserMessage,
    buildPendingCommandInstruction,
  ]);

  // menu の編集（ChatInput の外）が、この入力欄の保留中の command を読めるようにする（R32）。
  useEffect(() => {
    if (!editor) return;
    return registerPendingCommandReader(editor, () =>
      buildPendingCommandInstruction(),
    );
  }, [editor, buildPendingCommandInstruction]);

  // C: エディタ「チャットで調べる」から渡されたテキストを入力欄に pre-fill
  useEffect(() => {
    if (!editor || !pendingLookupText) return;
    editor.commands.setContent(pendingLookupText);
    editor.commands.focus("end");
    setPendingLookupText(null);
  }, [editor, pendingLookupText, setPendingLookupText]);

  // Codexハイライト有効化（チャット入力はCodexQuickに影響させない）
  useCodexHighlight(mountedEditor, { skipMatchedIds: true });

  // codexHighlightResult トランザクションを監視して検出エントリIDを通知
  useEffect(() => {
    if (!editor || !onDetectedEntries) return;
    const handler = ({
      transaction,
    }: {
      transaction: { getMeta: (key: string) => unknown };
    }) => {
      const result = transaction.getMeta("codexHighlightResult") as
        | Array<{ entryId: string }>
        | undefined;
      if (result !== undefined) {
        const ids = [...new Set(result.map((m) => m.entryId))];
        onDetectedEntries(ids);
      }
    };
    editor.on("transaction", handler);
    return () => {
      editor.off("transaction", handler);
    };
  }, [editor, onDetectedEntries]);

  // エディタのテキスト有無 + @メンション有無をリアクティブに購読
  const editorState = useEditorState({
    editor,
    selector: (ctx) => readChatInputEditorState(ctx.editor),
  });
  const hasText = editorState?.hasText ?? false;

  useEffect(() => {
    onHasTextChange?.(hasText);
  }, [hasText, onHasTextChange]);

  // Agent mode サジェスト: 入力が安定して 500ms 経過してから判定 (チップ点滅防止)
  const [suggestAgent, setSuggestAgent] = useState(false);
  const [suggestionDismissed, setSuggestionDismissed] = useState(false);
  useEffect(() => {
    if (!editorState) return;
    const handle = window.setTimeout(() => {
      setSuggestAgent(
        shouldSuggestAgentMode({
          text: editorState.text,
          hasMentions: editorState.hasMentions,
        }),
      );
    }, 500);
    return () => window.clearTimeout(handle);
  }, [editorState]);
  // 入力空になったら却下フラグもリセット
  useEffect(() => {
    if (!hasText) setSuggestionDismissed(false);
  }, [hasText]);

  // 保存 preflight 中とストリーミング中は編集不可。成功後だけ本文を消すため、
  // preflight 中の追加入力・二重送信で別 draft を巻き込まない。
  useEffect(() => {
    if (!isEditorViewReady(mountedEditor)) return;
    mountedEditor.setEditable(!inputBlocked && !isSubmitting);
  }, [mountedEditor, inputBlocked, isSubmitting]);

  const modelLabel = (() => {
    if (!currentModel) {
      if (aiSettings?.provider === "cli") {
        return aiSettings.cli?.kind ?? "cli";
      }
      return t("chat.noModel");
    }
    const parts = currentModel.split("/");
    const name = parts[parts.length - 1];
    // 別プロバイダ一時送信中はどのプロバイダ宛てかひと目で分かるよう接頭する。
    if (chatProviderOverride) {
      // OpenAI 互換で別エンドポイントを選んでいる場合はエンドポイントのラベルを見せる
      // (どのサーバ宛てか区別できるように)。ラベル未設定なら baseUrl で代用。
      if (
        chatProviderOverride === "openai-compatible" &&
        chatEndpointIdOverride &&
        aiSettings
      ) {
        const ep = getOpenaiCompatibleEndpoints(aiSettings).find(
          (e) => e.id === chatEndpointIdOverride,
        );
        const epLabel = ep ? ep.label || ep.baseUrl : null;
        if (epLabel) return `${epLabel}: ${name}`;
      }
      return `${getProviderLabel(chatProviderOverride, t)}: ${name}`;
    }
    return name;
  })();

  const handleOpenModelMenu = () => {
    if (!modelOpen) loadModels();
    setModelOpen((v) => !v);
  };

  const handleSelectModel = async (model: CatalogModel) => {
    if (!aiSettings) return;
    const isActiveProvider = model.provider === aiSettings.provider;
    // active が CLI かつ CLI のモデルを選んだ場合のみ、CLI モデルを永続化する
    // (CLI は subprocess 経路で settings.cli.model を読むため一時 override では効かない)。
    if (isActiveProvider && aiSettings.provider === "cli") {
      const cli = aiSettings.cli ?? {
        kind: "claude" as const,
        binaryPath: "",
        model: "",
      };
      const saved = await saveSettings({
        ...aiSettings,
        cli: { ...cli, model: model.id },
      }).catch(notifyAiSaveFailure);
      if (saved) setModelOpen(false);
      return;
    }
    // OpenAI 互換は provider が同じでも「どのエンドポイントのモデルか」で送信先が変わる。
    // active エンドポイント以外を選んだら、同一プロバイダでも endpoint override を糸通しする
    // (これを落とすと黙って active エンドポイントへフォールバックする = 別サーバ選択が無効化)。
    const isCompat = model.provider === "openai-compatible";
    const activeEndpointId =
      aiSettings.activeOpenaiCompatibleEndpointId ?? undefined;
    const selectedEndpointId = model.endpointId ?? undefined;
    const isCrossEndpoint =
      isCompat &&
      selectedEndpointId !== undefined &&
      selectedEndpointId !== activeEndpointId;

    if (isActiveProvider && !isCrossEndpoint) {
      // 同一プロバイダ・同一エンドポイント: その場限りの一時オーバーライド。保存される
      // 既定チャットモデル(settings.model)は書き換えない(切替がインライン AI / Beat /
      // 校閲など他経路へ漏れない)。既定モデルそのものを選んだ場合はオーバーライドを
      // 解除して既定追従に戻す。
      setChatModelOverride(model.id === aiSettings.model ? null : model.id);
    } else {
      // 別プロバイダ、または同一互換プロバイダの別エンドポイント: provider + 解決済み
      // variant + endpointId を一緒に持たせ、その 1 送信だけ別宛先へ。
      setChatModelOverride(model.id, {
        provider: model.provider,
        variant: model.variant,
        endpointId: model.endpointId,
      });
    }
    setModelOpen(false);
  };

  const handleToggleThinking = async () => {
    if (!aiSettings) return;
    // 常時推論モデルは thinkingEnabled:false を書かせない（トグルは ON 固定）。
    if (caps.supportsReasoning && caps.canDisableReasoning === false) return;
    await saveSettings({
      ...aiSettings,
      thinkingEnabled: !aiSettings.thinkingEnabled,
    }).catch(notifyAiSaveFailure);
  };

  const handleChangeReasoningEffort = async (
    value: ReasoningEffortValue | null,
  ) => {
    if (!aiSettings) return;
    await saveSettings({ ...aiSettings, reasoningEffortOverride: value }).catch(
      notifyAiSaveFailure,
    );
  };

  // @メンション選択: エントリを入力 doc に挿入するだけにする。
  // Codex は CodexHighlight / mentionedCodexIds 経由で現在ターン候補になり、
  // Spotlight への昇格は ContextBar の明示操作だけが担当する。
  const handleMentionSelect = useCallback(
    (item: MentionItem) => {
      mentionPopup?.command?.(item);
      setMentionPopup(null);
    },
    [mentionPopup],
  );

  // /コマンド選択
  const handleCommandSelect = useCallback(
    (cmd: import("../extensions/chatCommands").ChatCommand) => {
      commandPopup?.command?.(cmd);
      // コマンド本文 (/brainstorm) はエディタから削除されるため、次の送信に
      // 適用する指示として id を保持する (consume 時に解決)。
      pendingCommandRef.current = cmd.id;
      draftPersistence.scheduleSave();
      setCommandPopup(null);
    },
    [commandPopup, draftPersistence],
  );

  // プロンプトテンプレート挿入: 本文を入力エディタのカーソル位置にテキストとして
  // 差し込む。markdown 記法はそのまま（tiptap-markdown が再描画する）。挿入後に
  // usageCount を 1 増やす。
  const incrementTemplateUsage = usePromptLibraryStore((s) => s.incrementUsage);
  const handleTemplateSelect = useCallback(
    (template: PromptTemplate) => {
      if (!editor) return;
      editor.chain().focus().insertContent(template.content).run();
      void incrementTemplateUsage(template.id);
    },
    [editor, incrementTemplateUsage],
  );

  // プレビュー(ContextBar)が seed / 表示に使う入力中テキストを on-demand 提供する。
  useEffect(() => {
    registerInputDraftProvider(() => {
      if (!editor)
        return {
          markdown: "",
          mentionedSceneIds: [],
          mentionedCodexIds: [],
          commandInstruction: buildPendingCommandInstruction(),
        };
      const markdownStorage = editor.storage as unknown as Record<
        string,
        { getMarkdown?: () => string } | undefined
      >;
      const text = editor.getText().trim();
      const markdown = markdownStorage.markdown?.getMarkdown?.() ?? text;
      const mentions = collectMentionIds(editor);
      return {
        markdown,
        mentionedSceneIds: mentions.mentionedSceneIds ?? [],
        mentionedCodexIds: mentions.mentionedCodexIds ?? [],
        commandInstruction: buildPendingCommandInstruction(),
      };
    });
    return () => registerInputDraftProvider(null);
  }, [editor, registerInputDraftProvider, buildPendingCommandInstruction]);

  const handleSendClick = async (options?: {
    overrideAgentMode?: boolean;
  }): Promise<void> => {
    if (!editor || inputBlocked || isSubmitting) return;
    const text = editor.getText().trim();
    if (!text) return;
    const markdownStorage = editor.storage as unknown as Record<
      string,
      { getMarkdown?: () => string } | undefined
    >;
    const markdown: string = markdownStorage.markdown?.getMarkdown?.() ?? text;
    await submitDraft(markdown, options);
  };

  const handleSendWithAgent = () => {
    handleSendClick({ overrideAgentMode: true });
  };

  const handleSendContextMenu = useCallback(
    async (e: React.MouseEvent) => {
      e.preventDefault();
      if (!editor) return;
      const markdownStorage = editor.storage as unknown as Record<
        string,
        { getMarkdown?: () => string } | undefined
      >;
      const text = editor.getText().trim();
      const markdown: string =
        markdownStorage.markdown?.getMarkdown?.() ?? text;
      try {
        const prompt = await buildPromptForCopy(markdown, {
          ...collectMentionIds(editor),
          commandInstruction: buildPendingCommandInstruction(),
        });
        await navigator.clipboard.writeText(prompt);
        toast.success(t("chat.promptCopied"));
      } catch {
        toast.error(t("chat.copyFailed"));
      }
    },
    [editor, buildPromptForCopy, buildPendingCommandInstruction, t],
  );

  // A/B 比較を起動: 現在の下書き + 文脈から buildPromptForCopy で基底プロンプトを
  // 組み立て、専用モーダルを開く。ライブ送信 (onSend) は呼ばない。
  const handleOpenAbCompare = useCallback(async () => {
    const gate = abOpening.current;
    if (!editor || isStreaming || gate.open) return;
    const generation = ++gate.generation;
    const markdownStorage = editor.storage as unknown as Record<
      string,
      { getMarkdown?: () => string } | undefined
    >;
    const text = editor.getText().trim();
    if (!text) {
      toast.error(t("abTest.emptyPrompt"));
      return;
    }
    const markdown: string = markdownStorage.markdown?.getMarkdown?.() ?? text;
    const projectId = getCurrentProjectId();
    const { isConversationCurrent } = captureAgentRunEntryAuthority(
      useChatStore.getState,
    );
    const draftDoc = editor.state.doc;
    const commandId = pendingCommandRef.current;
    try {
      const promptOptions = {
        ...collectMentionIds(editor),
        commandInstruction: buildPendingCommandInstruction(commandId),
      };
      const prompt = await buildPromptForCopy(markdown, promptOptions);
      if (generation !== gate.generation) return;
      gate.open = true;
      setAbChat({
        basePrompt: prompt,
        userDraft: markdown,
        promptOptions,
        projectId,
        isConversationCurrent,
        draftDoc,
        commandId,
      });
    } catch {
      if (generation === gate.generation)
        toast.error(t("abTest.buildPromptFailed"));
    }
  }, [
    editor,
    isStreaming,
    buildPromptForCopy,
    buildPendingCommandInstruction,
    t,
  ]);

  // A/B 採用: 採用列の応答を、そのチャットの会話履歴へ 1 往復として積む
  // (下書き = user / 採用応答 = assistant)。clipboard コピーの置き換え。
  // 保存を待つ間に入力し直した下書きや、別の会話の下書きは残す。
  const handleAdoptAb = useCallback(
    async ({ text, model }: { text: string; model: string | null }) => {
      const current = abChat;
      if (!current) return;
      const { isConversationCurrent } = captureAgentRunEntryAuthority(
        useChatStore.getState,
      );
      const ok = await appendAdoptedAbTurn({
        userDraft: current.userDraft,
        basePrompt: current.basePrompt,
        mentionedSceneIds: current.promptOptions.mentionedSceneIds ?? [],
        assistantText: text,
        model,
      });
      if (!ok) return;
      if (
        editor &&
        !editor.isDestroyed &&
        isConversationCurrent() &&
        editor.state.doc === current.draftDoc &&
        pendingCommandRef.current === current.commandId
      ) {
        editor.commands.clearContent();
        draftPersistence.discardCurrent();
        onHasTextChange?.(false);
      }
      setAbChat((latest) => (latest === current ? null : latest));
      toast.success(t("abTest.adoptedToConversation"));
    },
    [abChat, appendAdoptedAbTurn, draftPersistence, editor, onHasTextChange, t],
  );

  const canUseTools = agentCaps.supportsTools;
  // Ollama tags can be replaced in place. A cached no-tools observation must
  // not permanently lock the only UI path that performs the authoritative
  // selected-model `/api/show` re-probe.
  const canAttemptAgentTools =
    canUseTools ||
    agentCapabilityProvider === "ollama" ||
    rawAgentRoleProvider === "ollama";
  const canThink =
    caps.supportsThinking ||
    caps.supportsAdaptiveThinking ||
    caps.supportsReasoning;
  // 常時推論モデル（o-series / pre-5.1 gpt-5 等）はトグルを ON 固定・操作不可にする。
  const reasoningLockedOn =
    caps.supportsReasoning && caps.canDisableReasoning === false;
  const effectiveThinkingEnabled =
    reasoningLockedOn || (aiSettings?.thinkingEnabled ?? true);

  return (
    <div
      data-testid="chat-input-region"
      className="border-t border-border px-3 pb-2 pt-3"
    >
      {queued?.some((item) => item.sessionId === activeSessionId) && (
        <div className="mb-2 text-xs" aria-live="polite">
          <p className="font-medium">{t("chat.sendQueue")}</p>
          <ol className="max-h-32 overflow-y-auto">
            {queued.map(
              (item) =>
                item.sessionId === activeSessionId && (
                  <li key={item.id} className="flex items-center gap-2">
                    <span
                      className="min-w-0 flex-1 truncate"
                      title={item.content}
                    >
                      {item.content}
                    </span>
                    <button
                      type="button"
                      className="shrink-0 py-1 underline"
                      onClick={() => cancelQueued(item.id)}
                    >
                      {t("chat.cancelQueuedMessage")}
                    </button>
                  </li>
                ),
            )}
          </ol>
        </div>
      )}
      {/* @メンション補完ポップアップ */}
      {mentionPopup && (
        <MentionPopup
          items={mentionPopup.items}
          selectedIndex={mentionIndex}
          onSelect={handleMentionSelect}
          onChangeIndex={setMentionIndex}
          clientRect={mentionPopup.clientRect}
        />
      )}

      {/* /コマンド補完ポップアップ */}
      {commandPopup && (
        <ChatCommandPopup
          items={commandPopup.items}
          selectedIndex={commandIndex}
          onSelect={handleCommandSelect}
          onChangeIndex={setCommandIndex}
          clientRect={commandPopup.clientRect}
        />
      )}

      {/* Codex ハイライトポップオーバー（入力エリア用） */}
      <CodexPopover editor={mountedEditor} />

      {/* Agent mode サジェストチップ (探索系の問いを検出した時のみ) */}
      {suggestAgent &&
        !agentMode &&
        canAttemptAgentTools &&
        !suggestionDismissed &&
        !isStreaming && (
          <div className="mb-1.5 flex items-center justify-between gap-2 rounded-md border border-border bg-accent/30 px-2.5 py-1 text-xs">
            <button
              type="button"
              onClick={handleSendWithAgent}
              className="inline-flex flex-1 items-center gap-1.5 text-left text-foreground hover:text-foreground/80"
              title={t("chat.agentSuggestTitle")}
            >
              <Sparkles className="h-3 w-3 shrink-0 text-primary" />
              <span>{t("chat.agentSuggestLabel")}</span>
            </button>
            <button
              type="button"
              onClick={() => setSuggestionDismissed(true)}
              aria-label={t("chat.agentSuggestDismiss")}
              className="inline-flex h-4 w-4 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

      {/* 場面の範囲で開いているノートが AI から除外なら、送られない旨を 1 行出す */}
      <ExcludedSceneNoteNotice />
      <PageRevisionNotice />

      {/* 1px border + 8px inset + 16px action radius = 25px. The shell and
          Send/Stop arcs therefore share the same bottom-right centre. */}
      <div
        data-testid="chat-input-shell"
        className="rounded-[25px] border border-input bg-background shadow-sm transition-colors focus-within:ring-1 focus-within:ring-ring"
      >
        {/* TipTap エディタ */}
        <div className="chat-input-editor" data-testid="chat-input">
          <EditorContent editor={editor} />
        </div>

        {/* 下段ツール列（カード内）。狭い幅では chip を縦に割らず次の行へ折り返す。 */}
        <div
          data-testid="chat-input-toolbar"
          className="flex flex-wrap items-center gap-1 p-2"
        >
          {/* Agent mode chip: 非対応モデルでも ON から OFF へ戻す操作は許可する。 */}
          <button
            type="button"
            data-testid="agent-mode-toggle"
            onClick={() => setAgentMode(!agentMode)}
            disabled={!canAttemptAgentTools && !agentMode}
            aria-pressed={agentMode}
            title={
              !canAttemptAgentTools
                ? t("chat.agentUnavailable")
                : t("chat.agentMode")
            }
            className={[
              "flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs transition-colors",
              !canAttemptAgentTools && !agentMode
                ? "cursor-not-allowed text-muted-foreground/40"
                : agentMode
                  ? "bg-primary/10 text-primary hover:bg-primary/15"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
            ].join(" ")}
          >
            {agentMode ? (
              <Bot className="h-3 w-3 shrink-0" />
            ) : (
              <BotOff className="h-3 w-3 shrink-0" />
            )}
            <span>{t("chat.agentMode")}</span>
          </button>

          {/* Thinking chip: 非対応は disabled、常時推論は ON 固定 + 理由ツールチップ */}
          <button
            type="button"
            onClick={handleToggleThinking}
            disabled={!canThink || reasoningLockedOn}
            aria-pressed={effectiveThinkingEnabled}
            title={
              !canThink
                ? t("chat.thinkingUnavailable")
                : reasoningLockedOn
                  ? t("chat.thinkingAlwaysOn")
                  : t("chat.thinkingMode")
            }
            className={[
              "flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs transition-colors",
              !canThink
                ? "cursor-not-allowed text-muted-foreground/40"
                : reasoningLockedOn
                  ? "cursor-not-allowed bg-primary/10 text-primary"
                  : effectiveThinkingEnabled
                    ? "bg-primary/10 text-primary hover:bg-primary/15"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
            ].join(" ")}
          >
            {effectiveThinkingEnabled ? (
              <Lightbulb className="h-3 w-3 shrink-0" />
            ) : (
              <LightbulbOff className="h-3 w-3 shrink-0" />
            )}
            <span>{t("chat.thinkingMode")}</span>
          </button>

          {/* Reasoning effort chip: reasoning モデルのみ。設定ページと同じ
              reasoningEffortOverride を読み書きする。
              cli は送信経路 (sendCliChatStream) が thinking/effort パラメータを
              渡さないため、表示してもデッドコントロールになる → 出さない */}
          {aiSettings?.provider !== "cli" && caps.supportsReasoning && (
            <ReasoningEffortChip
              value={aiSettings?.reasoningEffortOverride ?? null}
              options={caps.reasoningEffortValues ?? ["low", "medium", "high"]}
              thinkingEnabled={effectiveThinkingEnabled}
              onChange={handleChangeReasoningEffort}
            />
          )}

          {/* プロンプトテンプレート挿入ピッカー */}
          <PromptTemplatePicker
            onSelect={handleTemplateSelect}
            disabled={isStreaming}
          />

          {/* モデル選択 chip */}
          <div className="relative shrink-0">
            <button
              ref={modelTriggerRef}
              type="button"
              onClick={handleOpenModelMenu}
              className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground active:scale-[0.97] transition-transform duration-75"
              title={t("chat.changeModel")}
            >
              <span className="max-w-[120px] truncate">{modelLabel}</span>
              <ChevronDown className="h-3 w-3 shrink-0" />
            </button>

            {createPortal(
              // spotlight (CodexCommandPalette) と同じ dropdown(fade + 下スライド)で
              // 開閉する。退場アニメのため AnimatePresence は常時マウントしておく。
              <AnimatePresence>
                {modelOpen && modelPopover.style && (
                  <motion.div
                    key="chat-model-menu"
                    ref={modelPopover.popoverRef}
                    style={modelPopover.style}
                    className="z-[100] overflow-hidden rounded-md border border-border bg-popover shadow-md"
                    variants={VARIANTS.dropdown}
                    initial="initial"
                    animate="animate"
                    exit="exit"
                    transition={{
                      duration: reduced ? 0 : DURATIONS.fast,
                      ease: EASINGS.easeOut,
                    }}
                  >
                    <ChatModelMenu
                      sections={displaySections}
                      loading={catalogLoading}
                      maxHeight={modelPopover.maxHeight ?? undefined}
                      current={{
                        provider: chatProviderOverride ?? aiSettings?.provider,
                        modelId: currentModel,
                        // override 無しのときは active エンドポイントが現在値
                        // (互換以外は両方 undefined で従来どおり)。
                        endpointId:
                          chatEndpointIdOverride ??
                          aiSettings?.activeOpenaiCompatibleEndpointId,
                      }}
                      onSelect={(model) => void handleSelectModel(model)}
                    />
                  </motion.div>
                )}
              </AnimatePresence>,
              document.body,
            )}
          </div>

          {/* A/B 比較 chip (③): 現在の下書きを 2 構成で並列生成して見比べる */}
          <button
            type="button"
            onClick={() => void handleOpenAbCompare()}
            disabled={!editor || !hasText || isStreaming || isSubmitting}
            title={t("abTest.chatMenuLabel")}
            className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:text-muted-foreground/40"
          >
            <Columns2 className="h-3 w-3 shrink-0" />
            <span>A/B</span>
          </button>

          {/* 右端: Send / Stop 円形ボタン */}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {(isStreaming || retryWaiting) && (
              <Button
                type="button"
                data-testid="chat-stop"
                variant="destructive"
                size="icon"
                onClick={() => {
                  stopGeneration("author_stop", "author_button");
                  editor?.commands.focus();
                }}
                aria-label={t("chat.stopAriaLabel")}
                title={t("chat.stopTitle")}
                className="size-8 rounded-full active:scale-95 transition-transform duration-75"
              >
                <Square className="h-4 w-4" />
              </Button>
            )}
            {(!isStreaming || (canQueue && hasText)) && (
              <Button
                type="button"
                data-testid="chat-send"
                size="icon"
                onClick={() => void handleSendClick()}
                onContextMenu={handleSendContextMenu}
                disabled={
                  !editor ||
                  !hasText ||
                  isSubmitting ||
                  (policyDisabled ?? false)
                }
                aria-label={t("chat.sendAriaLabel")}
                title={t("chat.sendTitle")}
                className="size-8 rounded-full active:scale-95 transition-transform duration-75"
              >
                <Send className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>
      </div>

      {abChat && (
        <AbChatDialog
          open
          onOpenChange={(next) => {
            if (!next) setAbChat(null);
          }}
          projectId={abChat.projectId}
          basePrompt={abChat.basePrompt}
          rebuildPrompt={() =>
            buildPromptForCopy(abChat.userDraft, abChat.promptOptions)
          }
          isConversationCurrent={abChat.isConversationCurrent}
          beforeAdopt={
            AGENT_RUN_NOTIFY_ENABLED
              ? (targetIsCurrent) => {
                  if (!abChat.isConversationCurrent()) {
                    // 文言は旗の裏の専用の訳に置き、起動時の辞書を太らせない。
                    void import("@/application/chat/agentRunInterruptTranslations").then(
                      ({ ensureAgentRunInterruptTranslations }) => {
                        ensureAgentRunInterruptTranslations();
                        toast.error(
                          t("agentRunInterrupt.adoptConversationChanged"),
                        );
                      },
                    );
                    return {
                      isCurrent: () => false,
                      decision: Promise.resolve(false),
                    };
                  }
                  const { isCurrent } = captureAgentRunEntryAuthority(
                    useChatStore.getState,
                  );
                  const canAdopt = () => isCurrent() && targetIsCurrent();
                  return {
                    isCurrent: canAdopt,
                    decision: checkAgentRunEntry(
                      "adopt",
                      useChatStore.getState,
                      canAdopt,
                    ),
                  };
                }
              : undefined
          }
          onAdopt={handleAdoptAb}
        />
      )}
    </div>
  );
}
