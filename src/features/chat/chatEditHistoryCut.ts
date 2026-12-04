import type { ChainedCommands, Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { useChatStore } from "./chatStore";
import { getHistoryCutDraftWriter } from "./components/useChatInputDraftPersistence";
import {
  admitConversationEdit,
  readPendingCommand,
  snapshotEditTarget,
} from "./chatEgressClosure";

export function editChatHistoryCut(
  messageId: string,
  getEditor: () => Editor | null,
  restoreMentions: (
    editor: Editor,
    ids: string[],
    chain: ChainedCommands,
  ) => void,
): Promise<void> | undefined {
  const editor = getEditor();
  if (!editor || editor.isDestroyed) return;
  const writeDraft = getHistoryCutDraftWriter(editor);
  if (!writeDraft) return;
  const doc = editor.state.doc;
  let staged: Exclude<ReturnType<typeof writeDraft>, string> | undefined;
  const command = readPendingCommand(editor)?.commandInstruction;
  const isCurrent = () =>
    getEditor() === editor &&
    !editor.isDestroyed &&
    editor.isEditable &&
    getHistoryCutDraftWriter(editor) === writeDraft &&
    editor.state.doc === doc &&
    readPendingCommand(editor)?.commandInstruction === command &&
    (staged?.isStored() ?? true);
  const currentTarget = () =>
    snapshotEditTarget(
      useChatStore.getState(),
      messageId,
      readPendingCommand(editor),
    );

  return useChatStore.getState().deleteMessage(messageId, {
    isCurrent,
    canEdit: async () => {
      const target = currentTarget();
      let allowed = false;
      await admitConversationEdit({
        target,
        isCurrent: () =>
          isCurrent() &&
          currentTarget().captureEligible === target.captureEligible,
        proceed: () => {
          allowed = true;
        },
      });
      return (
        allowed &&
        isCurrent() &&
        currentTarget().captureEligible === target.captureEligible
      );
    },
    stageDraft: (content, mentionedSceneIds) => {
      let recovered: ProseMirrorNode | undefined;
      let missingMention = false;
      // 回収できるか調べる間は、入力欄の下書きをそのまま残す。
      editor.chain().command(({ commands, chain, tr }) => {
        if (!commands.setContent(content)) return false;
        restoreMentions(editor, mentionedSceneIds, chain());
        const restored = new Set<string>();
        tr.doc.descendants((node) => {
          if (node.type.name === "mention" && typeof node.attrs.id === "string")
            restored.add(node.attrs.id);
        });
        // 復元できないメンションの情報も元の発言に残す。
        missingMention = mentionedSceneIds.some((id) => !restored.has(id));
        if (!missingMention) recovered = tr.doc;
        return !missingMention;
      });
      const result = recovered && writeDraft(recovered);
      staged = typeof result === "object" ? result : undefined;
      if (!staged) {
        const reason = missingMention
          ? "agentRunInterrupt.historyCutDraftMentionMissing"
          : result === "too-large"
            ? "agentRunInterrupt.historyCutDraftTooLarge"
            : "agentRunInterrupt.historyCutDraftUnavailable";
        void import("@/application/chat/agentRunInterruptTranslations").then(
          ({ ensureAgentRunInterruptTranslations }) => {
            ensureAgentRunInterruptTranslations();
            toast.error(i18next.t(reason));
          },
          () => toast.error(i18next.t("chat.saveMessageFailed")),
        );
      }
      return staged;
    },
  });
}
