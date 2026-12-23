import { summaryLineForAi } from "@/../electron/shared/summaryReadSafety";
import i18next from "@/lib/i18n";
import { useCodexStore } from "../codexStore";
import { isEntryExclusionPending, isEntryUnverified } from "../entryExclusion";
import { isPhaseExclusionPending, isPhaseUnverified } from "../phaseExclusion";
import { usePhaseStore } from "../phaseStore";
import { readAiPhaseModeValue } from "./aiPhaseResolution";
import { visibleCodexForAi } from "./codexHiddenFromAi";
import type { CodexSummarySources } from "./codexSummaryLines";
import { isCodexContextModeHiddenFromAi } from "./codexVisibilityPolicy";

/**
 * AI に見せてよいかを送信の直前に確かめられなかった時の停止（項目を「AI に見せない」に変えた直後、
 * または設定を読み直せなかった時）。文言では見分けず、この型と印で見分ける。
 */
export class AiVisibilityUnconfirmedError extends Error {
  /** 遅延の境界をまたいで class を import せず、型の印だけで見分けるための印。 */
  readonly aiVisibilityUnconfirmed = true;

  constructor() {
    super(i18next.t("aiVisibility.unconfirmed"));
    this.name = "AiVisibilityUnconfirmedError";
  }
}

/** 公開の設定だけを比較する。ID の指定がない場合は読込済みの全項目が対象。 */
export function codexSettingsStamp(ids?: readonly string[]): string | null {
  const state = usePhaseStore.getState();
  const modes = new Map(
    useCodexStore
      .getState()
      .completionTargets.map(({ id, contextMode }) => [id, contextMode]),
  );
  const targets =
    ids ??
    [...new Set([...modes.keys(), ...Object.keys(state.phasesByEntry)])].sort();
  const entries = [];
  for (const id of targets) {
    if (isEntryExclusionPending(id) || isEntryUnverified(id)) return null;
    const overrides = [];
    for (const phase of state.phasesByEntry[id] ?? []) {
      if (isPhaseExclusionPending(phase.id) || isPhaseUnverified(phase.id))
        return null;
      if (phase.contextModeOverride != null) {
        overrides.push([
          phase.id,
          phase.contextModeOverride,
          phase.anchorNodeId,
        ] as const);
      }
    }
    if (!modes.has(id) && !overrides.length) continue;
    overrides.sort(([a], [b]) => a.localeCompare(b));
    const mode = modes.get(id);
    entries.push([
      id,
      mode == null ? null : isCodexContextModeHiddenFromAi(mode),
      overrides,
    ]);
  }
  return JSON.stringify([
    state.projectEpoch,
    readAiPhaseModeValue(state),
    entries,
  ]);
}

export async function confirmCodexSummaries({
  summaries,
  released,
  mentionIds = [],
  lang,
  projectId,
  sceneId,
}: CodexSummarySources) {
  // 要約の項目と、名前を出した言及の項目をまとめて確かめる。
  const ids = [...new Set([...summaries.keys(), ...mentionIds])];
  const before = codexSettingsStamp(ids);
  const now = await visibleCodexForAi(ids, { projectId, sceneId });
  const visible = new Set(now.ids);
  const unchanged = () => before !== null && codexSettingsStamp(ids) === before;
  // 文の出所（Phase で解除された文か、基本の要約か）が記録と同じ時だけ送る。
  // 出所の記録が無い時は、すべて解除された文として照合する。
  const releasedIds = released ?? new Set(summaries.keys());
  const named = new Set(mentionIds);
  const allowed = ids.every((id) => {
    if (!visible.has(id)) return false;
    // 名前だけを出す言及は、見せてよいことを確かめれば足りる（送る文の出所はない）。
    if (!summaries.has(id) && named.has(id)) return true;
    return now.summaries.has(id)
      ? // 送る文を作った関数で読み直す（読めない概要はどちらも印）。
        summaryLineForAi(
          { id, summary: null },
          lang,
          now.summaries,
          now.unreadable,
        ) === summaries.get(id)
      : !releasedIds.has(id);
  });
  if (!allowed || !unchanged()) throw new AiVisibilityUnconfirmedError();
  return unchanged;
}
