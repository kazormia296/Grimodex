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
type TextTotals = Totals & { uncounted?: UncountedRow[] };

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
  totals: Totals;
  chapters: {
    id: string;
    title: string;
    totals: Totals;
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
  return uncounted.length ? { ...totals, uncounted } : totals;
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
  const chapters = input.chapters.map(({ id, title, scenes }) => {
    const reports = scenes.map(reportScene);
    return {
      id,
      title,
      totals: sum(reports, (s) => s.totals),
      scenes: reports,
    };
  });
  const unparentedScenes = input.unparentedScenes.map(reportScene);
  const { codexContents, codexSummaries, snippets } = input.knowledge;
  return {
    schema: "grimodex/ai-use-authorship-report/v2",
    basis: "authorship-mark",
    unit: "utf16-code-unit",
    scope: "body-text-only",
    projectId: input.projectId,
    projectTitle: input.projectTitle,
    generatedAt: input.generatedAt,
    totals: sum([...chapters, ...unparentedScenes], (entry) => entry.totals),
    chapters,
    unparentedScenes,
    knowledge: {
      codexContent: sumText(codexContents.map(body)),
      codexSummary: sumText(codexSummaries),
      snippets: sumText(snippets.map(body), countJsonHtmlOrPlain),
    },
  };
}
