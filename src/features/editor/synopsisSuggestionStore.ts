import { create } from "zustand";
import { toast } from "sonner";
import i18next from "i18next";
import {
  findTreeNodeSummary,
  updateTreeSynopsis,
} from "@/features/tree/treeProjection";
import { loadSceneContent } from "@/features/tree/api";
import { blockHiddenNote } from "@/features/tree/noteAiVisibility";
import { blockHiddenNoteNow } from "./inlineAi/inlineAiPhaseBody";
import { generateSynopsisFromContent } from "@/features/chat/chatApi";
import {
  captureSynopsisOwner,
  isCurrentSynopsisOwner,
  type SynopsisContentOwner,
} from "@/features/chat/synopsisContentOwner";
import {
  blockIfPolicyOff,
  isAiFeatureBlockedByPolicy,
} from "@/features/ai-policy/policyGuard";
import { blockIfUnlicensed } from "@/features/license/gate";

interface Proposal {
  toastId: string;
  sceneId: string;
  owner: SynopsisContentOwner;
}

interface SynopsisSuggestionState {
  pending: Proposal | null;
  /** Show a synopsis-empty suggestion for the given scene, replacing any
   *  prior pending suggestion (only one at a time per design). */
  propose: (sceneId: string) => void;
  /** User dismissed without acting. */
  dismiss: (proposal: Proposal) => void;
  /** User accepted: run the AI generation. */
  generate: (proposal: Proposal) => Promise<void>;
}

export const useSynopsisSuggestionStore = create<SynopsisSuggestionState>(
  (set, get) => ({
    pending: null,
    propose(sceneId) {
      // Synopsis generation is on-demand AI body-write; when bodyWrite is off
      // don't even offer the prompt (silent — blockIfPolicyOff would toast on
      // every status transition). generate() keeps the hard gate as defense.
      if (isAiFeatureBlockedByPolicy("bodyWrite")) return;
      const node = findTreeNodeSummary(sceneId);
      if (!node) return;
      const previous = get().pending;
      if (previous) toast.dismiss(previous.toastId);
      const proposal = {
        toastId: crypto.randomUUID(),
        sceneId,
        owner: captureSynopsisOwner(node.projectId),
      };
      set({ pending: proposal });
      toast(i18next.t("editor.status.synopsisEmpty"), {
        id: proposal.toastId,
        description: i18next.t("editor.status.synopsisPrompt"),
        duration: 10000,
        action: {
          label: "Generate",
          onClick: () => get().generate(proposal),
        },
        cancel: {
          label: "Dismiss",
          onClick: () => get().dismiss(proposal),
        },
      });
    },
    dismiss(proposal) {
      if (get().pending !== proposal) return;
      set({ pending: null });
      toast.dismiss(proposal.toastId);
    },
    async generate(proposal) {
      if (get().pending !== proposal) return;
      get().dismiss(proposal);
      const { sceneId: id, owner } = proposal;
      if ((await blockHiddenNote(id)) || !isCurrentSynopsisOwner(owner)) return;
      if (blockIfPolicyOff("bodyWrite")) return;
      if (blockIfUnlicensed()) return;
      const node = findTreeNodeSummary(id);
      if (!node || node.projectId !== owner.projectId) return;
      let hidden = false;
      try {
        // 平文化の module を待つ間に本文が古くならないよう、読み込んでから本文を読む。
        const { prosemirrorToSceneText } = await import("@/lib/prosemirror");
        const rawContent = await loadSceneContent(id);
        const content = prosemirrorToSceneText(rawContent);
        if (!content?.trim()) {
          toast.warning(i18next.t("editor.status.emptySceneWarning"));
          return;
        }
        const generated = await generateSynopsisFromContent(
          node.title,
          content,
          owner,
          () => {
            hidden = blockHiddenNoteNow(id);
            return !hidden;
          },
        );
        if (blockIfPolicyOff("bodyWrite")) return;
        await updateTreeSynopsis(id, generated.trim());
        toast.success(i18next.t("editor.status.synopsisGenerated"));
      } catch {
        if (!hidden && !blockIfPolicyOff("bodyWrite"))
          toast.error(i18next.t("editor.status.synopsisGenerateFailed"));
      }
    },
  }),
);
