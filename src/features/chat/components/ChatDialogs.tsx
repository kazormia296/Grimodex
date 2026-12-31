import type { ComponentProps } from "react";
import { CodexExtractionDialog } from "@/features/codex/CodexExtractionDialog";
import { SnippetExtractionDialog } from "@/features/snippets/SnippetExtractionDialog";
import { SessionsPanel } from "./SessionsPanel";
import { ChatMessageContextMenu } from "./ChatMessageContextMenu";
import { PromptPreviewModal } from "./PromptPreviewModal";
import { useChatStore } from "../chatStore";
import { regenerationSourceUser } from "../chatMessageRows";
import { resolveModelCapabilities } from "../agent/modelLimits";
import { useAiSettingsStore } from "../store";
import type { AiProvider } from "../types";
import type {
  ChatExtractionDialogState,
  ChatSnippetDialogState,
} from "../useChatMessageActions";
import type { MessagePromptSnapshot } from "../chatApi";

export interface ChatContextMenuState {
  messageId: string;
  messageRole: "user" | "assistant";
  messageContent: string;
  selectedText: string | null;
  x: number;
  y: number;
}

interface ChatDialogsProps {
  extractionDialog: ChatExtractionDialogState;
  snippetDialog: ChatSnippetDialogState;
  onSaveCodex: ComponentProps<typeof CodexExtractionDialog>["onSave"];
  onCloseCodex: ComponentProps<typeof CodexExtractionDialog>["onClose"];
  onSaveSnippet: ComponentProps<typeof SnippetExtractionDialog>["onSave"];
  onCloseSnippet: ComponentProps<typeof SnippetExtractionDialog>["onClose"];
  sessionsPanelOpen: boolean;
  sceneTitle: string;
  activeSceneId: string | null;
  onCloseSessions: () => void;
  contextMenu: ChatContextMenuState | null;
  contextMutationsDisabled: boolean;
  onCloseContextMenu: () => void;
  contextActions: Pick<
    ComponentProps<typeof ChatMessageContextMenu>,
    | "onInsert"
    | "onExtractCodexQuick"
    | "onExtractCodexDetailed"
    | "onSaveSnippetQuick"
    | "onSaveSnippetDetailed"
    | "onCopy"
    | "onEdit"
    | "onDelete"
    | "onRegenerate"
  >;
  promptViewOpen: boolean;
  promptViewSnapshot: MessagePromptSnapshot | null;
  /** Best available provider namespace for legacy snapshots without provider. */
  promptProvider?: AiProvider | null;
  onClosePrompt: () => void;
}

export function ChatDialogs({
  extractionDialog,
  snippetDialog,
  onSaveCodex,
  onCloseCodex,
  onSaveSnippet,
  onCloseSnippet,
  sessionsPanelOpen,
  sceneTitle,
  activeSceneId,
  onCloseSessions,
  contextMenu,
  contextMutationsDisabled,
  onCloseContextMenu,
  contextActions,
  promptViewOpen,
  promptViewSnapshot,
  promptProvider = null,
  onClosePrompt,
}: ChatDialogsProps) {
  const aiSettings = useAiSettingsStore((state) => state.settings);
  useAiSettingsStore((state) => state.modelCapsRevision);
  const canRegenerateContextMessage = useChatStore(
    (state) =>
      !contextMenu ||
      contextMenu.messageRole !== "assistant" ||
      regenerationSourceUser(state.messages, contextMenu.messageId) !== null,
  );
  const sessionsLoading = useChatStore(
    (state) => state.isLoadingSessions || state.isLoadingMessages,
  );
  const resolvedPromptProvider = promptViewSnapshot?.provider ?? promptProvider;
  const promptContextWindow = promptViewSnapshot?.model
    ? (promptViewSnapshot.contextWindow ??
      resolveModelCapabilities(
        promptViewSnapshot.model,
        aiSettings && resolvedPromptProvider
          ? {
              ...aiSettings,
              provider: resolvedPromptProvider,
              model: promptViewSnapshot.model,
            }
          : aiSettings,
      ).contextWindow)
    : 0;

  return (
    <>
      <CodexExtractionDialog
        open={extractionDialog.open}
        messageId={extractionDialog.messageId}
        initialContent={extractionDialog.content}
        messageRole={extractionDialog.messageRole}
        onSave={onSaveCodex}
        onClose={onCloseCodex}
      />
      <SnippetExtractionDialog
        open={snippetDialog.open}
        initialContent={snippetDialog.initialContent}
        messageId={snippetDialog.messageId}
        messageRole={snippetDialog.messageRole}
        onSave={onSaveSnippet}
        onClose={onCloseSnippet}
      />
      {sessionsPanelOpen && (
        <SessionsPanel
          sceneTitle={sceneTitle}
          activeSceneId={activeSceneId ?? ""}
          onClose={onCloseSessions}
          mutationsDisabled={sessionsLoading}
        />
      )}
      {contextMenu && (
        <ChatMessageContextMenu
          {...contextMenu}
          mutationsDisabled={contextMutationsDisabled}
          canRegenerate={canRegenerateContextMessage}
          onClose={onCloseContextMenu}
          {...contextActions}
        />
      )}
      {promptViewOpen && promptViewSnapshot && (
        <PromptPreviewModal
          systemPrompt={promptViewSnapshot.systemPrompt}
          layers={promptViewSnapshot.layers}
          totalTokens={promptViewSnapshot.totalTokens ?? 0}
          model={promptViewSnapshot.model ?? undefined}
          provider={resolvedPromptProvider}
          contextWindow={promptContextWindow}
          onClose={onClosePrompt}
        />
      )}
    </>
  );
}
