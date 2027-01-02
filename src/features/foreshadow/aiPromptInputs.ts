import type { JSONContent } from "@tiptap/core";
import { mentionIdsInDocs, prosemirrorToSceneText } from "@/lib/prosemirror";
import { withoutSceneBeats } from "@/lib/withoutSceneBeats";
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

type SetupPart = { marked: boolean; node: JSONContent };

// 段落や入れ子を残したまま、対象の印が切り替わる所だけで doc を分ける。
function splitSetup(node: JSONContent, setupId: string): SetupPart[] {
  if (
    !node.content?.length ||
    node.type === "mention" ||
    node.type === "ruby"
  ) {
    const marked = node.marks?.some(
      (mark) =>
        mark.type === "foreshadowSetup" && mark.attrs?.setupId === setupId,
    );
    return [{ marked: !!marked, node }];
  }
  const parts: SetupPart[] = [];
  for (const child of node.content) {
    for (const part of splitSetup(child, setupId)) {
      const last = parts.at(-1);
      if (last?.marked === part.marked) last.node.content!.push(part.node);
      else
        parts.push({
          marked: part.marked,
          node: { ...node, content: [part.node] },
        });
    }
  }
  return parts;
}

async function setupExcerpt(
  req: EvaluateStrengthRequest,
  names: ReadonlyMap<string, string>,
  lang: string,
) {
  const doc: JSONContent = JSON.parse(await withoutSceneBeats(req.content));
  if (doc.type !== "doc") throw new Error("invalid-setup-document");
  const parts = splitSetup(doc, req.setupId);
  // 改行だけの部分は空とみなす。文のある部分は、変換が終端に補った改行だけを外す。
  const read = ({ node }: SetupPart) => {
    const text = prosemirrorToSceneText(JSON.stringify(node), names);
    return /[^\n]/.test(text) ? text.replace(/\n$/, "") : "";
  };
  let marked = "";
  let skipped = false;
  for (const part of parts) {
    const text = read(part);
    if (!part.marked) skipped ||= text.length > 0;
    else if (text) {
      // 空の段落や改行だけを挟む印の間には、省略の印を入れない。
      if (marked) marked += skipped ? "\n…\n" : "\n";
      marked += text;
      skipped = false;
    }
  }
  if (!marked) throw new Error("missing-setup-text");
  const first = parts[0];
  const last = parts.at(-1)!;
  const before = first.marked
    ? ""
    : Array.from(read(first)).slice(-500).join("");
  const after = last.marked
    ? ""
    : Array.from(read(last)).slice(0, 500).join("");
  const texts = [before, marked, after];
  const headings =
    lang === "en"
      ? ["Text before", "Setup text", "Text after"]
      : ["前の文", "Setup の文", "後の文"];
  let width = 3;
  for (const text of texts) {
    for (const [run] of text.matchAll(/<+|>+/g))
      width = Math.max(width, run.length + 1);
  }
  return texts
    .flatMap((text, i) =>
      text
        ? [`${"<".repeat(width)}${headings[i]}${">".repeat(width)}`, text]
        : [],
    )
    .join("\n");
}

export async function strengthInput(
  req: EvaluateStrengthRequest,
  lang: string,
) {
  const names = await intentNames(
    [
      ...mentionIdsInHtml(req.foreshadowIntent),
      ...mentionIdsInDocs([req.content]),
    ],
    [req.sceneId],
  );
  return {
    foreshadowIntent: intentForAi(req.foreshadowIntent, names),
    setupExcerpt: await setupExcerpt(req, names, lang),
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
