import type { Editor } from "@tiptap/core";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { getProject } from "@/features/project/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import {
  buildCodexSummaries,
  type CodexSummarySources,
} from "@/features/codex/context/codexSummaryLines";
import {
  codexLeafTextForAi,
  codexMentionIds,
  codexMentionIdsBetween,
  codexMentionText,
  isCodexMentionAttrs,
} from "@/features/codex/context/codexMentionText";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
// NOTE: findBeatById must come from "./insertBeatStream" — generateBeatOnce's
// tests mock that module and assert the call goes through the mock.
import { findBeatById } from "./insertBeatStream";
import { extractBeatMentions } from "./extractBeatMentions";
import { extractBeatTextFromNode, mentionToText } from "./listPlacedBeats";
import type { BeatType } from "./beatTypes";

type TreeNode = ReturnType<typeof useTreeStore.getState>["nodes"][number];
type CodexEntries = ReturnType<typeof useCodexStore.getState>["entries"];

export interface BeatGenerationContext {
  beatPos: number;
  instructions: string;
  beatType: BeatType;
  beatModel: string | null;
  /** 送信先プロバイダ override（null = 設定のアクティブプロバイダへ継承）。 */
  beatModelProvider: string | null;
  /** 別プロバイダ送信時の解決済み API 経路（variant）。 */
  beatModelVariant: string | null;
  /** OpenAI 互換で別エンドポイントを選んでいるときの endpoint id。 */
  beatModelEndpointId: string | null;
  projectTitle: string;
  sceneTitle: string;
  sceneTextSoFar: string;
  povName: string | null;
  lang: string;
  /** 検出 codex の `- name: summary` 行（inline AI の codexSummaries と同形式）。 */
  codexSummaries: string;
  /**
   * 指示と場面本文の言及の名前を送る文に出した時の、送信の直前の照合の材料。名前を出さなければ null。
   * 送信の経路は、この材料を文の先頭メッセージに付けてから送る。
   */
  codexSources: CodexSummarySources | null;
  alternative: {
    sources: CodexSummarySources;
    without: (
      ids: ReadonlySet<string>,
    ) => Pick<
      BeatGenerationContext,
      "instructions" | "sceneTextSoFar" | "povName" | "codexSummaries"
    >;
  };
  /** Scene tree node — useBeatGeneration needs it for the pending-beats section. */
  node: TreeNode | undefined;
  codexEntries: CodexEntries;
}

export function buildBeatCodexSummaries(
  matchedIds: readonly string[],
  entries: ReadonlyArray<{ id: string; name: string; summary: string | null }>,
  /** Phase 解決後の要約（id 単位）。あれば entries の base の要約より優先する。 */
  resolvedSummaries?: ReadonlyMap<string, string | null>,
  unreadable?: ReadonlySet<string>,
  lang?: string,
): string {
  return buildCodexSummaries(matchedIds, entries, resolvedSummaries, {
    unreadable,
    lang,
  });
}

export type BuildBeatContextResult =
  | { ok: true; ctx: BeatGenerationContext }
  | { ok: false; reason: "no-beat" | "empty-instructions" };

/**
 * Resolve the shared generation context for a beat: instructions and attrs
 * from the beat node, scene/project titles, POV name, language, and the doc
 * text preceding the beat. Shared by the three generation paths
 * (useBeatGeneration / generateBeatOnce / generateBeatAlternative).
 *
 * Returns a discriminated result instead of throwing so each caller keeps
 * its own failure behavior (silent return vs. error state) — only
 * useBeatGeneration surfaces "empty-instructions" as an error.
 */
export async function buildBeatContextForGeneration(
  editor: Editor,
  beatId: string,
  sceneId: string,
  projectId: string,
): Promise<BuildBeatContextResult> {
  const beat = findBeatById(editor, beatId);
  if (!beat) return { ok: false, reason: "no-beat" };

  const doc = editor.state.doc;
  const beatNode = doc.nodeAt(beat.beatPos);
  if (!beatNode) return { ok: false, reason: "no-beat" };

  if (extractBeatTextFromNode(beatNode).trim().length === 0) {
    return { ok: false, reason: "empty-instructions" };
  }
  // 指示の言及の id は、この同期の時点の節から取る（判定の間に文書が変わっても、この節のものだけを使う）。
  const beatMentionIds = codexMentionIds(beatNode);
  // 場面本文（この beat より前）の Codex の言及の id。同じ同期の文書から取る（送る文の範囲と一致させる）。
  const sceneMentionIds = codexMentionIdsBetween(doc, 0, beat.beatPos);

  const beatType = (beatNode.attrs.beatType ?? "free") as BeatType;
  const beatPov = (beatNode.attrs.pov ?? null) as string | null;
  const beatModel = (beatNode.attrs.model as string | null) ?? null;
  const beatModelProvider =
    (beatNode.attrs.modelProvider as string | null) ?? null;
  const beatModelVariant =
    (beatNode.attrs.modelVariant as string | null) ?? null;
  const beatModelEndpointId =
    (beatNode.attrs.modelEndpointId as string | null) ?? null;

  const node = useTreeStore.getState().nodes.find((n) => n.id === sceneId);
  const projectTitle = useWorkspaceStore.getState().activeWorkspaceName ?? "";
  const sceneTitle = node?.title ?? "";
  const codexEntries = useCodexStore.getState().entries;
  // 名前は全件の一覧から引く（絞り込みの結果の entries には無い項目も、見せてよければ名前を出す）。
  const nameTargets = useCodexStore.getState().completionTargets;
  let project;
  try {
    project = await getProject(projectId);
  } catch {
    // ignore
  }
  const lang = project?.language ?? "ja";

  const povCharId = beatPov ?? node?.povCharacterId ?? null;

  // 検出 codex = シーン本文の自動検出 (inline AI と同じソース) ∪ この beat の
  // @mention（mention は atom で本文検出に乗らないため明示的に拾う）。
  const matchedIds = new Set(useCodexHighlightStore.getState().matchedEntryIds);
  for (const mention of extractBeatMentions(doc)) {
    if (mention.beatId === beatId) matchedIds.add(mention.codexId);
  }
  // 作者が hidden（AI に秘匿）と印した Codex は、検出・@mention のどちらでも要約を渡さない。
  // Phase で hidden を解除された Codex は、base ではなく Phase 解決後の要約を渡す。
  // 指示と場面本文の言及の名前も、この 1 回の判定の結果で決める。
  const visible = await visibleCodexForAi(
    [...new Set([...matchedIds, ...beatMentionIds, ...sceneMentionIds])],
    { projectId, sceneId },
  );
  const visibleIds = new Set(visible.ids);
  const targetNames = new Map<string, string>(
    (nameTargets ?? []).map((target) => [target.id, target.name]),
  );
  const names = new Map<string, string>();
  for (const id of new Set([...beatMentionIds, ...sceneMentionIds])) {
    const name = visibleIds.has(id) ? targetNames.get(id) : undefined;
    if (name) names.set(id, name);
  }
  // 指示の言及は、見せてよい Codex の今の名前だけを出す（ほかは空文字）。
  const renderInstructions = (visibleNames: Map<string, string>) =>
    extractBeatTextFromNode(beatNode, (attrs) =>
      isCodexMentionAttrs(attrs)
        ? codexMentionText(String(attrs?.id ?? ""), visibleNames)
        : mentionToText(attrs),
    );
  const instructions = renderInstructions(names);
  // 名前を組み立てた後の指示が空なら（隠した言及だけの指示など）、生成も再生成も始めない。
  // 送らないので、再生成で今の生成文が置き換わることも無い。言及の無い指示は、ここまでと同じ。
  if (instructions.trim().length === 0) {
    return { ok: false, reason: "empty-instructions" };
  }
  // 場面本文（この beat より前）の言及も、同じ名前の決まりで出す。ルビは元の語だけ。
  const renderScene = (visibleNames: Map<string, string>) =>
    doc.textBetween(
      0,
      beat.beatPos,
      "\n",
      codexLeafTextForAi(" ", visibleNames),
    );
  const sceneTextSoFar = renderScene(names);
  const codexSources: CodexSummarySources | null =
    names.size > 0
      ? {
          summaries: new Map(),
          mentionIds: [...names.keys()],
          projectId,
          sceneId,
        }
      : null;
  const summaries = new Map<string, string>();
  const linesById = new Map<string, string>();
  const codexSummaries = buildCodexSummaries(
    visible.ids.filter((id) => matchedIds.has(id)),
    codexEntries ?? [],
    visible.summaries,
    { unreadable: visible.unreadable, lang, included: summaries, linesById },
  );

  let povName: string | null = null;
  if (povCharId) {
    const pov = await visibleCodexForAi([povCharId], { projectId, sceneId });
    if (pov.ids.includes(povCharId)) {
      povName = codexEntries.find((e) => e.id === povCharId)?.name ?? null;
    }
  }

  return {
    ok: true,
    ctx: {
      beatPos: beat.beatPos,
      instructions,
      beatType,
      beatModel,
      beatModelProvider,
      beatModelVariant,
      beatModelEndpointId,
      projectTitle,
      sceneTitle,
      sceneTextSoFar,
      povName,
      lang,
      codexSummaries,
      codexSources,
      alternative: {
        sources: {
          summaries,
          projectId,
          sceneId,
          lang,
          released: new Set(visible.summaries.keys()),
          mentionIds: [
            ...names.keys(),
            ...(povCharId && povName ? [povCharId] : []),
          ],
        },
        without(ids) {
          const keep = new Map([...names].filter(([id]) => !ids.has(id)));
          return {
            instructions: renderInstructions(keep),
            sceneTextSoFar: renderScene(keep),
            povName: povCharId && ids.has(povCharId) ? null : povName,
            codexSummaries: [...linesById]
              .filter(([id]) => !ids.has(id))
              .map(([, line]) => line)
              .join("\n"),
          };
        },
      },
      node,
      codexEntries,
    },
  };
}
