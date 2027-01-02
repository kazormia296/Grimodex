import type { Editor } from "@tiptap/core";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { streamInlineAiText } from "./streamInlineAiText";
import { beatEditorOwner } from "./beatOperations";
import { extractBeatTextFromNode } from "./listPlacedBeats";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts/index";
import { getProject } from "@/features/project/api";
import i18next from "@/lib/i18n";
import {
  assertAiOperationAuthorityCurrent,
  captureAiOperationAuthority,
} from "@/features/ai-audit/projectScope";

interface GenerateSynopsisCallbacks {
  onStart?: () => void;
  onDone?: () => void;
  onError?: (message: string) => void;
}

/**
 * Collect all placed beat instructions, send to AI, and write the result
 * back to the scene's synopsis field via useTreeStore.updateSynopsis.
 */
export async function generateSynopsisFromBeats(
  editor: Editor,
  sceneId: string,
  callbacks?: GenerateSynopsisCallbacks,
): Promise<void> {
  if (editor.isDestroyed || !beatEditorOwner(editor, sceneId)) return;
  const beatInstructions: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "sceneBeat") {
      const text = extractBeatTextFromNode(node, () => "").trim();
      if (text) beatInstructions.push(text);
      return false;
    }
    return true;
  });

  if (beatInstructions.length === 0) return;

  const state = useTreeStore.getState();
  const treeNode = state.nodes.find((n) => n.id === sceneId);
  const auditAuthority = captureAiOperationAuthority(state.projectId, sceneId);
  const projectTitle = useWorkspaceStore.getState().activeWorkspaceName ?? "";
  const sceneTitle = treeNode?.title ?? "";
  let project;
  try {
    project = await getProject(auditAuthority.projectId);
  } catch {
    // ignore
  }
  const lang = project?.language ?? "ja";
  try {
    await ensurePromptsForLanguage(lang);
  } catch {
    callbacks?.onError?.(
      i18next.t(
        lang === "en"
          ? "chat.englishPromptsUnavailable"
          : "inlineAi.generateFailed",
      ),
    );
    return;
  }

  const beatList = beatInstructions
    .map((instr, i) => `${i + 1}. ${instr}`)
    .join("\n");

  const messages = getPromptCatalog(
    lang,
  ).beatGenerate.buildGenerateSynopsisMessages(
    projectTitle,
    sceneTitle,
    beatList,
  );

  callbacks?.onStart?.();

  const result = await streamInlineAiText(messages, {
    usageSurface: "synopsis",
    projectId: auditAuthority.projectId,
    auditExpectedWorkspacePath: auditAuthority.expectedWorkspacePath,
    auditOperationId: auditAuthority.operationId,
    auditMetadata: { operationScopeId: auditAuthority.resourceId },
    auditPathId: "synopsis_from_beats",
  });
  if (!result.ok) {
    callbacks?.onError?.(result.error);
    return;
  }
  const synopsis = result.text.trim();
  if (!synopsis) {
    callbacks?.onError?.(i18next.t("beat.generateSynopsis.emptyResponse"));
    return;
  }
  try {
    assertAiOperationAuthorityCurrent(
      auditAuthority,
      useTreeStore.getState().projectId,
    );
    await useTreeStore.getState().updateSynopsis(sceneId, synopsis);
    callbacks?.onDone?.();
  } catch {
    callbacks?.onError?.(i18next.t("beat.generateSynopsis.saveFailed"));
  }
}
