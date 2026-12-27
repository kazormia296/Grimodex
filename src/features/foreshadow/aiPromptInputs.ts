import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { foreshadowSetups } from "@/db/schema";
import { useCodexStore } from "@/features/codex/codexStore";
import {
  intentForAi,
  mentionIdsInHtml,
  visibleMentionNames,
} from "@/features/codex/context/codexMentionAi";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { EvaluateStrengthRequest, ProposeRequest } from "./api";
import type { ChapterAuditRequest } from "./types";

function getForeshadowCustomInstruction(): string {
  return useSettingsStore.getState().get("aiPrompt.custom.foreshadow", "");
}

function intentNames(ids: string[], sceneIds: (string | null)[]) {
  return visibleMentionNames(
    ids,
    useCodexStore.getState().entries,
    useTreeStore.getState().projectId,
    sceneIds,
  );
}

export async function proposalInput(req: ProposeRequest) {
  const sceneSummary = req.pastScenes
    .slice(0, 30)
    .map(
      (scene) =>
        `- sceneId=${scene.sceneId}, title=${scene.title}, order=${scene.orderIndex}\n  excerpt: ${scene.excerpt}`,
    )
    .join("\n");
  const codexSummary = req.relatedCodex
    .slice(0, 20)
    .map((entry) => `- ${entry.name}: ${entry.summary}`)
    .join("\n");

  return {
    intent: intentForAi(
      req.intent,
      await intentNames(mentionIdsInHtml(req.intent), [req.payoffSceneId]),
    ),
    payoffSceneId: req.payoffSceneId,
    payoffExcerpt: req.payoffExcerpt,
    sceneSummary,
    codexSummary,
    customInstruction: getForeshadowCustomInstruction(),
  };
}

async function setupIntentNames(req: EvaluateStrengthRequest) {
  const ids = mentionIdsInHtml(req.foreshadowIntent);
  if (ids.length) {
    try {
      const [setup] = await db
        .select({ sceneId: foreshadowSetups.sceneId })
        .from(foreshadowSetups)
        .where(eq(foreshadowSetups.id, req.setupId));
      if (setup) return intentNames(ids, [setup.sceneId || null]);
    } catch {
      // 設置の場面が確認できない時は名前を付けない。
    }
  }
  return new Map<string, string>();
}

export async function strengthInput(req: EvaluateStrengthRequest) {
  return {
    foreshadowIntent: intentForAi(
      req.foreshadowIntent,
      await setupIntentNames(req),
    ),
    setupExcerpt: req.setupExcerpt,
    customInstruction: getForeshadowCustomInstruction(),
  };
}

export async function auditInput(
  req: ChapterAuditRequest,
  nonEmptyScenes: ChapterAuditRequest["scenes"],
) {
  const sceneTexts = nonEmptyScenes
    .map(
      (s) =>
        `--- sceneId=${s.sceneId}, title=${s.title}, order=${s.orderIndex} ---\n${s.bodyText}`,
    )
    .join("\n\n");

  const names = await intentNames(
    req.existingForeshadows.flatMap((f) => mentionIdsInHtml(f.intent ?? "")),
    req.scenes.map((s) => s.sceneId),
  );
  const existingList =
    req.existingForeshadows.length > 0
      ? req.existingForeshadows
          .map(
            (f) =>
              `- id=${f.id}, title=${f.title}, intent=${intentForAi(f.intent ?? "(未設定)", names)}`,
          )
          .join("\n")
      : "(なし)";

  const codexList =
    req.relatedCodex.length > 0
      ? req.relatedCodex.map((e) => `- ${e.name}: ${e.summary}`).join("\n")
      : "(なし)";

  return {
    existingList,
    codexList,
    sceneTexts,
    customInstruction: getForeshadowCustomInstruction(),
  };
}
