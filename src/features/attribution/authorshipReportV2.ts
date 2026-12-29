import {
  authorshipTotal,
  countDoc,
  countJsonOrPlain,
  type AuthorshipCounts,
} from "@/../electron/shared/authorshipCount";
import { countJsonHtmlOrPlain } from "@/../electron/shared/authorshipCountHtml";
import type { AuthorshipTotals } from "./projectAuthorship";

type SavedText = string | null;

interface SceneInput {
  id: string;
  title: string;
  content: SavedText;
}

export interface AuthorshipReportV2Input {
  projectId: string;
  projectTitle: string;
  generatedAt: string;
  chapters: readonly {
    id: string;
    title: string;
    scenes: readonly SceneInput[];
  }[];
  unparentedScenes: readonly SceneInput[];
  knowledge: {
    codexContents: readonly SavedText[];
    codexSummaries: readonly SavedText[];
    snippets: readonly SavedText[];
  };
}

type Totals = AuthorshipTotals & AuthorshipCounts;

type UncountedRow = { index: number; reason: "invalid-json" };
type UncountedScene = { sceneIndex: number; reason: UncountedRow["reason"] };
type UncountedBody = UncountedScene &
  ({ chapterIndex: number } | { unparented: true });
type WithUncounted<T> = Totals & { uncounted?: T[] };
type TextTotals = WithUncounted<UncountedRow>;

interface SceneReport {
  id: string;
  title: string;
  totals: TextTotals;
}

export interface AuthorshipReportV2 {
  schema: "grimodex/ai-use-authorship-report/v2";
  basis: "authorship-mark";
  unit: "utf16-code-unit";
  scope: "body-text-only";
  projectId: string;
  projectTitle: string;
  generatedAt: string;
  totals: WithUncounted<UncountedBody>;
  chapters: {
    id: string;
    title: string;
    totals: WithUncounted<UncountedScene>;
    scenes: SceneReport[];
  }[];
  unparentedScenes: SceneReport[];
  knowledge: {
    codexContent: TextTotals;
    codexSummary: TextTotals;
    snippets: TextTotals;
  };
}

const body = (text: SavedText): SavedText => (text === "{}" ? null : text);

function sum<T>(
  items: readonly (T | null)[],
  count: (item: T, index: number) => AuthorshipCounts | null,
): Totals {
  const counts: AuthorshipCounts = {
    human: 0,
    ai: 0,
    unknown: 0,
    unmarked: 0,
    aiByModel: Object.create(null) as Record<string, number>,
  };
  for (const [index, item] of items.entries()) {
    if (item === null) continue;
    const part = count(item, index);
    if (part === null) continue;
    counts.human += part.human;
    counts.ai += part.ai;
    counts.unknown += part.unknown;
    counts.unmarked += part.unmarked;
    for (const [model, length] of Object.entries(part.aiByModel)) {
      if (length > 0)
        counts.aiByModel[model] = (counts.aiByModel[model] ?? 0) + length;
    }
  }
  const total = authorshipTotal(counts);
  return {
    ...counts,
    total,
    humanRatio: total === 0 ? 0 : (counts.human + counts.unmarked) / total,
  };
}

function withUncounted<T>(totals: Totals, uncounted: T[]): WithUncounted<T> {
  return uncounted.length ? { ...totals, uncounted } : totals;
}

function sumText(
  items: readonly SavedText[],
  count = countJsonOrPlain,
): TextTotals {
  const uncounted: UncountedRow[] = [];
  const totals = sum(items, (text, index) => {
    if (/^\p{White_Space}*\{/u.test(text)) {
      let parsed: { type?: unknown };
      try {
        parsed = JSON.parse(text);
      } catch {
        uncounted.push({ index, reason: "invalid-json" });
        return null;
      }
      if (parsed.type === "doc") return countDoc(parsed);
    }
    return count(text);
  });
  return withUncounted(totals, uncounted);
}

function uncountedScenes(scenes: SceneReport[]): UncountedScene[] {
  const uncounted: UncountedScene[] = [];
  for (const [sceneIndex, scene] of scenes.entries()) {
    for (const { reason } of scene.totals.uncounted ?? []) {
      uncounted.push({ sceneIndex, reason });
    }
  }
  return uncounted;
}

function reportScene({ id, title, content }: SceneInput): SceneReport {
  return { id, title, totals: sumText([body(content)]) };
}

/**
 * 本文の列の既定値 "{}" は0文字。概要の列には既定値が無いので、そのまま数える。
 * codexContents には Phase の本文、codexSummaries には Phase の概要も呼び手が入れる。
 */
export function buildAuthorshipReportV2(
  input: AuthorshipReportV2Input,
): AuthorshipReportV2 {
  const uncounted: UncountedBody[] = [];
  const chapters = input.chapters.map(({ id, title, scenes }, chapterIndex) => {
    const reports = scenes.map(reportScene);
    const skipped = uncountedScenes(reports);
    for (const scene of skipped) uncounted.push({ chapterIndex, ...scene });
    const totals = sum(reports, (s) => s.totals);
    return {
      id,
      title,
      totals: withUncounted(totals, skipped),
      scenes: reports,
    };
  });
  const unparentedScenes = input.unparentedScenes.map(reportScene);
  for (const scene of uncountedScenes(unparentedScenes)) {
    uncounted.push({ unparented: true, ...scene });
  }
  const totals = sum([...chapters, ...unparentedScenes], (s) => s.totals);
  const { codexContents, codexSummaries, snippets } = input.knowledge;
  return {
    schema: "grimodex/ai-use-authorship-report/v2",
    basis: "authorship-mark",
    unit: "utf16-code-unit",
    scope: "body-text-only",
    projectId: input.projectId,
    projectTitle: input.projectTitle,
    generatedAt: input.generatedAt,
    totals: withUncounted(totals, uncounted),
    chapters,
    unparentedScenes,
    knowledge: {
      codexContent: sumText(codexContents.map(body)),
      codexSummary: sumText(codexSummaries),
      snippets: sumText(snippets.map(body), countJsonHtmlOrPlain),
    },
  };
}
