import { useTreeStore } from "@/features/tree/treeStore";
import { blockHiddenNote } from "@/features/tree/noteAiVisibility";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import { getProject } from "@/features/project/api";
import { streamInlineAiText } from "./streamInlineAiText";
import {
  isUnplacedBeatLoading,
  pendingUnplacedBeatLoad,
  keepBeatsThroughLoad,
} from "./unplacedBeatLoad";
import { bindInlineAiPrompt } from "../inlineAi/inlineAiPhaseBody";
import { documentKeyForEditor } from "../document/documentKey";
import { blockIfPolicyOff } from "@/features/ai-policy/policyGuard";
import { isBeatType, type BeatType } from "./beatTypes";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts/index";
import i18next from "@/lib/i18n";
import {
  blockUnplacedBeatEditing,
  waitForUnplacedBeatUnlock,
} from "../inlineAi/inlineAiPeerGuard";
import {
  assertAiOperationAuthorityCurrent,
  captureAiOperationAuthority,
} from "@/features/ai-audit/projectScope";

interface GenerateBeatsCallbacks {
  onStart?: () => void;
  onDone?: () => void;
  onError?: (message: string) => void;
}

interface RawBeat {
  beatType?: unknown;
  instructions?: unknown;
}

function extractJsonString(raw: string): string {
  // Strip markdown code fences: ```json ... ``` or ``` ... ```
  const fenceMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) return fenceMatch[1].trim();
  // Extract first {...} block in case of leading prose
  const braceMatch = raw.match(/\{[\s\S]*\}/);
  if (braceMatch) return braceMatch[0];
  return raw;
}

function parseBeatJson(raw: string): RawBeat[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonString(raw));
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as Record<string, unknown>).beats)
  ) {
    return null;
  }
  return (parsed as { beats: unknown[] }).beats as RawBeat[];
}

function toBeatType(value: unknown): BeatType {
  return isBeatType(value) ? value : "free";
}

/**
 * Ask AI to propose beats from the current scene synopsis.
 * The AI must return strict JSON: {"beats": [{"beatType": "...", "instructions": "..."}]}.
 * On success, each beat is added to useUnplacedBeatsStore as an unplaced beat.
 */
export async function generateBeatsFromSynopsis(
  sceneId: string,
  callbacks?: GenerateBeatsCallbacks,
): Promise<void> {
  const state = useTreeStore.getState();
  const treeNode = state.nodes.find((n) => n.id === sceneId);
  const synopsis = treeNode?.synopsis?.trim() ?? "";
  if (!synopsis) return;
  // 生成したビートは場面の文書に保存されるので、本文の提案（bodyWrite）の門を通す。
  // 読込みと生成の待ちの間にオフになり得るため、呼び出し前と保存前にも読む。
  const stopped = () => {
    if (!blockIfPolicyOff("bodyWrite")) return false;
    callbacks?.onDone?.();
    return true;
  };
  if (stopped()) return;
  // 分割表示で AI の差分が出ている間は始めない。
  if (blockUnplacedBeatEditing(sceneId)) {
    callbacks?.onDone?.();
    return;
  }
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

  const messages = bindInlineAiPrompt(
    getPromptCatalog(lang).beatGenerate.buildGenerateBeatsMessages(
      projectTitle,
      sceneTitle,
      synopsis,
    ),
    documentKeyForEditor("scene", sceneId),
  );

  if (await blockHiddenNote(sceneId)) {
    callbacks?.onDone?.();
    return;
  }
  if (stopped()) return;
  callbacks?.onStart?.();

  const result = await streamInlineAiText(messages, {
    usageSurface: "beat",
    projectId: auditAuthority.projectId,
    auditExpectedWorkspacePath: auditAuthority.expectedWorkspacePath,
    auditOperationId: auditAuthority.operationId,
    auditMetadata: { operationScopeId: auditAuthority.resourceId },
    auditPathId: "beats_from_synopsis",
  });
  if (!result.ok) {
    if (result.phaseBodyBlocked) callbacks?.onDone?.();
    else callbacks?.onError?.(result.error);
    return;
  }

  const rawBeats = parseBeatJson(result.text.trim());
  if (!rawBeats) {
    callbacks?.onError?.(i18next.t("beat.generateBeats.parseError"));
    return;
  }

  // 生成の間に差分が出たら、結果を捨てずに差分が終わってから足す。
  await waitForUnplacedBeatUnlock(sceneId);
  assertAiOperationAuthorityCurrent(
    auditAuthority,
    useTreeStore.getState().projectId,
  );
  if (stopped()) return;
  const store = useUnplacedBeatsStore.getState();
  const added: Parameters<typeof store.addBeat>[1][] = [];
  for (const rb of rawBeats) {
    const instructions =
      typeof rb?.instructions === "string" ? rb.instructions.trim() : "";
    if (!instructions) continue;
    added.push({
      id: crypto.randomUUID(),
      beatType: toBeatType(rb.beatType),
      pov: null,
      collapsed: false,
      content: [{ type: "text", text: instructions }],
    });
  }

  // 読込み中でもすぐ足し、読込みが列を置き換えても残す（Grid の書込みが一緒に運べる）。
  const loading = isUnplacedBeatLoading(sceneId);
  const release = keepBeatsThroughLoad(added);
  try {
    for (const beat of added) store.addBeat(sceneId, beat);
    if (loading) {
      // 一方を待つ間にもう一方が始まっても、差分と読込みの両方が終わるまで待つ。
      for (;;) {
        await waitForUnplacedBeatUnlock(sceneId);
        const pending = pendingUnplacedBeatLoad(sceneId);
        if (!pending) break;
        await pending;
      }
      // 読込み中に足した分は未保存の印が無いので付ける。
      try {
        assertAiOperationAuthorityCurrent(
          auditAuthority,
          useTreeStore.getState().projectId,
        );
        for (const beat of added) store.updateBeat(sceneId, beat.id, {});
      } catch {
        // 読込み待ちの間に作品を離れた。切替先には何もしない。
      }
    }
  } finally {
    release();
  }

  callbacks?.onDone?.();
}
