import type { CodexEntityReviewProposal } from "../codexStructureExtractionStore";

/**
 * 一覧の行に出す場面の注記。同じ名前の提案が 2 件以上ある時だけ付く
 * （場面で分かれた提案を、名前だけの行から見分けるため。利用者の確認 問 113・117）。
 * `title` は根拠の場面のうち最初の場面名、`more` はそれ以外の場面の数。
 */
export interface ProposalSceneNote {
  readonly title: string;
  readonly more: number;
}

function namedScenes(proposal: CodexEntityReviewProposal): string[] {
  const seen = new Set<string>();
  const titles: string[] = [];
  for (const evidence of proposal.evidence) {
    const title = evidence.sceneTitle?.trim();
    if (!title) continue;
    const key = evidence.sceneId ?? `title:${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    titles.push(title);
  }
  return titles;
}

/** 提案の ID ごとの場面の注記。同じ名前が 1 件だけの提案と、場面名が無い提案は載らない。 */
export function computeProposalSceneNotes(
  proposals: readonly CodexEntityReviewProposal[],
): ReadonlyMap<string, ProposalSceneNote> {
  const countByName = new Map<string, number>();
  for (const proposal of proposals) {
    const name = proposal.displayTitle.trim();
    countByName.set(name, (countByName.get(name) ?? 0) + 1);
  }
  const notes = new Map<string, ProposalSceneNote>();
  for (const proposal of proposals) {
    if ((countByName.get(proposal.displayTitle.trim()) ?? 0) < 2) continue;
    const titles = namedScenes(proposal);
    if (titles.length === 0) continue;
    notes.set(proposal.proposalId, {
      title: titles[0]!,
      more: titles.length - 1,
    });
  }
  return notes;
}
