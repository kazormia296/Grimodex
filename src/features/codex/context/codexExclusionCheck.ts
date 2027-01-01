import { summaryLineForAi } from "@/../electron/shared/summaryReadSafety";
import i18next from "@/lib/i18n";
import { useCodexStore } from "../codexStore";
import {
  entryExclusionGeneration,
  isEntryExclusionPending,
  isEntryUnverified,
} from "../entryExclusion";
import {
  capturePhaseExclusionCheck,
  isPhaseExclusionPending,
  isPhaseUnverified,
} from "../phaseExclusion";
import { hasUnverifiedPhaseList, usePhaseStore } from "../phaseStore";
import { readAiPhaseModeValue, resolveAiPhaseMode } from "./aiPhaseResolution";
import { visibleCodexForAi } from "./codexHiddenFromAi";
import type { CodexSummarySources } from "./codexSummaryLines";
import {
  type CodexContextExposure,
  type CodexContextInclusionReason,
  resolveCodexContextExposure,
} from "./codexVisibilityPolicy";

/** Captures the same exclusion boundary used by sending and relation-path reads. */
export function createEntryExclusionWatch(entryIds: readonly string[]) {
  const phaseUnsettled = capturePhaseExclusionCheck();
  const phaseIds = new Set(
    entryIds.flatMap((entryId) =>
      (usePhaseStore.getState().phasesByEntry[entryId] ?? []).map(
        ({ id }) => id,
      ),
    ),
  );
  const generations = entryIds.map(entryExclusionGeneration);
  return {
    /** 作った時点で控えた、時期の番号 1 件の判定。 */
    phaseUnsettled,
    unsettled(extraPhaseIds: readonly string[] = []) {
      const { phasesByEntry } = usePhaseStore.getState();
      entryIds.forEach((entryId) =>
        (phasesByEntry[entryId] ?? []).forEach(({ id }) => phaseIds.add(id)),
      );
      extraPhaseIds.forEach((id) => phaseIds.add(id));
      return (
        hasUnverifiedPhaseList(entryIds) ||
        entryIds.some(
          (id) => isEntryExclusionPending(id) || isEntryUnverified(id),
        ) ||
        [...phaseIds].some(
          (id) => phaseUnsettled(id) || isPhaseExclusionPending(id),
        )
      );
    },
    changed() {
      return entryIds.some(
        (id, index) => generations[index] !== entryExclusionGeneration(id),
      );
    },
  };
}

const inclusionReasons = Object.keys({
  always: true,
  "current-mention": true,
  "explicit-pin": true,
  "active-scope": true,
  "active-tab": true,
  child: true,
  relation: true,
  "detail-reference": true,
  "map-reference": true,
} satisfies Record<
  CodexContextInclusionReason,
  true
>) as CodexContextInclusionReason[];

function exposures(mode: string) {
  return inclusionReasons.map((reason) =>
    resolveCodexContextExposure(mode, reason),
  );
}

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
  if (hasUnverifiedPhaseList(ids)) return null;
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
          exposures(phase.contextModeOverride),
          phase.anchorNodeId,
        ] as const);
      }
    }
    if (!modes.has(id) && !overrides.length) continue;
    overrides.sort(([a], [b]) => a.localeCompare(b));
    const mode = modes.get(id);
    entries.push([id, mode == null ? null : exposures(mode), overrides]);
  }
  return JSON.stringify([
    state.projectEpoch,
    readAiPhaseModeValue(state),
    entries,
  ]);
}

type Exposures = CodexContextExposure[];
type PhaseStamp = [string, Exposures, string | null];
type EntryStamp = [string, Exposures | null, PhaseStamp[]];
type SettingsStamp = [number, string | null, EntryStamp[]];

const exposureRank = {
  excluded: 0,
  "identity-only": 1,
  content: 2,
} satisfies Record<CodexContextExposure, number>;
const pin = inclusionReasons.indexOf("explicit-pin");

function isTriple(value: unknown): value is [unknown, unknown, unknown] {
  return Array.isArray(value) && value.length === 3;
}

function isExposures(value: unknown): value is Exposures {
  return (
    Array.isArray(value) &&
    value.length === inclusionReasons.length &&
    value.every(
      (item) => typeof item === "string" && Object.hasOwn(exposureRank, item),
    )
  );
}

function isSettingsStamp(value: unknown): value is SettingsStamp {
  return (
    isTriple(value) &&
    Number.isSafeInteger(value[0]) &&
    (value[1] === null || resolveAiPhaseMode(value[1]).kind === "resolved") &&
    Array.isArray(value[2]) &&
    value[2].every(
      (entry) =>
        isTriple(entry) &&
        typeof entry[0] === "string" &&
        (entry[1] === null || isExposures(entry[1])) &&
        Array.isArray(entry[2]) &&
        entry[2].every(
          (phase) =>
            isTriple(phase) &&
            typeof phase[0] === "string" &&
            isExposures(phase[1]) &&
            (phase[2] === null || typeof phase[2] === "string"),
        ),
    )
  );
}

function readStamp(stamp: string | null): SettingsStamp | null {
  if (stamp === null) return null;
  try {
    const value: unknown = JSON.parse(stamp);
    return isSettingsStamp(value) ? value : null;
  } catch {
    return null;
  }
}

const manualOnly = exposures("suppress");

function blocksExposure(
  before: Exposures | null,
  now: Exposures | null,
  explicit: boolean,
) {
  if (before === null || now === null) return before !== now;
  // 正本の「隠す」判定と同じく explicit-pin で見分け、秘匿の解除も従来どおり止める。
  if ((before[pin] === "excluded") !== (now[pin] === "excluded")) return true;
  // 明示した項目を「手動のみ」に変えても、今回の選択は取り消されない。
  if (explicit && now.every((level, i) => level === manualOnly[i]))
    return false;
  return before.some((level, i) => exposureRank[now[i]] < exposureRank[level]);
}

/** 押下時から対象・起点が変わった時、またはどれかの契機で渡し方が狭まった時は止める。 */
export function shouldBlockCodexSend(
  before: string | null,
  now: string | null,
  explicitIds?: ReadonlySet<string>,
): boolean {
  const pressed = readStamp(before);
  if (!pressed) return true;
  if (before === now) return false;
  const current = readStamp(now);
  if (!current) return true;
  const [epoch, resolution, entries] = pressed;
  const [currentEpoch, currentResolution, currentEntries] = current;
  if (
    epoch !== currentEpoch ||
    resolution !== currentResolution ||
    entries.length !== currentEntries.length
  )
    return true;
  return entries.some(([id, mode, phases], i) => {
    const [currentId, currentMode, currentPhases] = currentEntries[i];
    const explicit = explicitIds?.has(id) ?? false;
    if (
      id !== currentId ||
      blocksExposure(mode, currentMode, explicit) ||
      phases.length !== currentPhases.length
    )
      return true;
    return phases.some(([phaseId, override, anchor], j) => {
      const [currentPhaseId, currentOverride, currentAnchor] = currentPhases[j];
      return (
        phaseId !== currentPhaseId ||
        anchor !== currentAnchor ||
        blocksExposure(override, currentOverride, explicit)
      );
    });
  });
}

export async function confirmCodexSummaries(sources: CodexSummarySources) {
  const { summaries, mentionIds = [], projectId, sceneId } = sources;
  // 要約の項目と、名前を出した言及の項目をまとめて確かめる。
  const ids = [...new Set([...summaries.keys(), ...mentionIds])];
  const before = codexSettingsStamp(ids);
  const now = await visibleCodexForAi(ids, { projectId, sceneId });
  assertSummarySources(sources, now);
  const canSend = () => !shouldBlockCodexSend(before, codexSettingsStamp(ids));
  if (!canSend()) throw new AiVisibilityUnconfirmedError();
  return canSend;
}

export function assertSummarySources(
  { summaries, mentionIds = [], released, lang }: CodexSummarySources,
  now: Awaited<ReturnType<typeof visibleCodexForAi>>,
  omitted?: ReadonlySet<string>,
) {
  const visible = new Set(now.ids);
  const ids = [...new Set([...summaries.keys(), ...mentionIds])];
  // 文の出所（Phase で解除された文か、基本の要約か）が記録と同じ時だけ送る。
  // 出所の記録が無い時は、すべて解除された文として照合する。
  const releasedIds = released ?? new Set(summaries.keys());
  const named = new Set(mentionIds);
  const allowed = ids.every((id) => {
    if (omitted?.has(id)) return true;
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
  if (!allowed) throw new AiVisibilityUnconfirmedError();
}
