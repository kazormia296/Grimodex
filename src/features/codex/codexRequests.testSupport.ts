import { getPromptCatalog } from "@/prompts/index";

export const CANDIDATES = [
  {
    surface: "円明",
    lemma: "円明",
    count: 5,
    context: "円明は剣を抜き、敵に向かって駆け出した。",
  },
  {
    surface: "帝都アルカディア",
    lemma: "帝都アルカディア",
    count: 3,
    context: "一行は帝都アルカディアの城門をくぐった。",
  },
  {
    surface: "星辰剣",
    lemma: "星辰剣",
    count: 2,
    context: "彼は星辰剣を鞘から抜き放った。",
  },
  {
    surface: "田中",
    lemma: "田中",
    count: 2,
    context: "「田中、置いていくぞ」と隊長が呼びかけた。",
  },
];
export const EXISTING = [
  { id: "e-tanaka", name: "田中太郎", aliases: ["太郎"] },
];
export const ENTRIES = [
  { id: "e-setsuna", category: "人物", surfaces: ["刹那"] },
  { id: "e-teito", category: "場所", surfaces: ["帝都"] },
];

export function judgmentPrompt() {
  return getPromptCatalog("ja").codexJudgment.buildCandidateJudgmentPrompt({
    candidates: CANDIDATES,
    existingEntries: EXISTING,
  });
}

export function yomiPrompt() {
  return getPromptCatalog("ja").codexYomi.buildYomiEstimationPrompt({
    entries: ENTRIES,
  });
}
