import { and, eq, inArray } from "drizzle-orm";
import {
  isValidResumePhase,
  isValidSceneTimeIndex,
} from "@/../electron/shared/agentRunResumeJudge";
import { resumeLatestHiddenIds } from "@/../electron/shared/agentRunResumeLatest";
import type { ChronicleCodexVisibility } from "@/../electron/shared/mastraRead/ports";
import { db } from "@/db/client";
import { codexEntries } from "@/db/schema";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { listRawDetailValuesByEntryIds } from "../detailApi";
import {
  listDetailOverridesByPhaseIds,
  listPhasesByEntryIds,
} from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import {
  decideCodexAiVisibility,
  isUnknownPhaseOverride,
  type CodexTextForAi,
} from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import { readAiPhaseModeValue, resolveAiPhaseMode } from "./aiPhaseResolution";
import { resolveCodexContextsForAi } from "./resolveCodexContextsForAi";

// 判定の本体は共有の純関数（renderer と read core が同じ関数を呼ぶ）。型はそこへ移し、公開 API は変えない。
export type { CodexTextForAi };

export interface CodexAiResolution {
  /** hidden・不明な mode・DB に無い id。 */
  hidden: Set<string>;
  /** hidden でない id の、Phase 解決後の summary と本文。 */
  texts: Map<string, CodexTextForAi>;
}

type CodexAiRequest = {
  entryIds: readonly string[];
  projectId?: string | null;
  /** 現在の場面。空・未指定なら base で解決する。 */
  sceneId?: string | null;
  requireConfirmed?: boolean;
  withContent?: boolean;
  /** true なら、released の項目に Phase 解決後の詳細値（detailValues）を付ける。 */
  withDetails?: boolean;
};

/**
 * 作者が hidden（AI に秘匿）と印した Codex の判定と、hidden でないものの Phase 解決後の
 * 文（summary・本文）を一度に返す。
 *
 * 契機を持たない AI 経路（chat の agent tool、beat、インライン AI）が、chat の通常の
 * 文脈と同じ判定で hidden を落とすための共通の入口。判定は chat と同じく、候補を
 * Phase 解決してから `codexVisibilityPolicy` の正本で行う。anchor は現在の場面があれば
 * その場面、なければ base。場面を解決できないときに Phase が hidden にする項目を hidden に
 * 倒す規則（下の fail-closed）と、起点の場面を失った（NULL・削除・archived）hidden の Phase を
 * 持つ項目を hidden に倒す規則（DR-MP4-46）は、chat の通常の文脈（`nonSceneContextSource`・
 * `sceneContextSource`。後者の規則は codex scope の latest も対象）も同じ関数
 * （`codexAiVisibility.ts` の `listEntryIdsClosedForAi`）で適用する。
 *
 * base が hidden でも現在の場面の Phase で mentioned 等に解除されたものは通すが、
 * その文は base ではなく Phase 解決後（chat の通常の文脈と同じ）を返す（`released`）。
 * base の文は作者が秘匿と印した内容そのものだからである。base が hidden でない項目の
 * 文は置き換えない（`released` が false で base の文のまま）。
 *
 * fail-closed：DB に無い id・不明な mode も hidden に数える。現在の場面が `sceneTimeIndex` に
 * 無い・場面なし（Phase が解決できない）ときは、Phase が hidden にする項目も hidden に倒す（DR-MP4-41 (a)、
 * 判定は `decideCodexAiVisibility`）。hidden にする Phase の起点の場面を失った項目も、場面が解決できても
 * hidden に倒す（DR-MP4-46。resolver はその Phase を skip するため）。判定の途中で project が切り替わったときは、渡された id を
 * 全部 hidden にする（(b)）。suppress・mentioned・
 * Phase による絞り込みは足さない（全部開示、hidden だけを守る）。
 * `withContent` が false なら本文は DB から読まず空文字で返す（要約だけの経路用）。
 */
export function resolveCodexForAi(
  input: CodexAiRequest,
): Promise<CodexAiResolution> {
  return resolveVisibility(input);
}

async function resolveVisibility(
  input: CodexAiRequest,
  includeEvidence = false,
): Promise<CodexAiResolution & Pick<ChronicleCodexVisibility, "evidence">> {
  const ids = [...new Set(input.entryIds)];
  const hidden = new Set<string>();
  const texts = new Map<string, CodexTextForAi>();
  const emptyEvidence = includeEvidence
    ? { evidence: { rows: [], texts, phases: [] } }
    : {};
  if (ids.length === 0) return { hidden, texts, ...emptyEvidence };
  // DR-MP4-41 (b)：判定は DB の await をまたいで store（index・mode）を読む。その間に project が
  // 切り替わる（resetForProject で projectEpoch が進む）と、index は空・mode は前の値で、別の
  // project の判定になる。切替をまたいだら、渡された id を全部 hidden にして返す（fail-closed）。
  const startEpoch = usePhaseStore.getState().projectEpoch;

  const baseColumns = {
    id: codexEntries.id,
    summary: codexEntries.summary,
    contextMode: codexEntries.contextMode,
    ...(includeEvidence && { version: codexEntries.version }),
  };
  const rows = await db
    .select(
      input.withContent
        ? { ...baseColumns, content: codexEntries.content }
        : baseColumns,
    )
    .from(codexEntries)
    .where(
      input.projectId
        ? and(
            eq(codexEntries.projectId, input.projectId),
            inArray(codexEntries.id, ids),
          )
        : inArray(codexEntries.id, ids),
    );
  const found = new Set<string>();
  const entries = [];
  for (const row of rows) {
    found.add(row.id);
    entries.push({
      id: row.id,
      summary: row.summary,
      contextMode: row.contextMode,
      content: "content" in row ? (row.content ?? "") : "",
    });
  }
  for (const id of ids) if (!found.has(id)) hidden.add(id);
  if (
    input.requireConfirmed &&
    (hidden.size ||
      entries.some(
        ({ contextMode }) =>
          !contextMode || isUnknownPhaseOverride(contextMode),
      ))
  )
    throw new TypeError();
  if (entries.length === 0) return { hidden, texts, ...emptyEvidence };

  const phases = await listPhasesByEntryIds(entries.map((entry) => entry.id));
  const phaseState = usePhaseStore.getState();
  if (phaseState.projectEpoch !== startEpoch) {
    return { hidden: new Set(ids), texts: new Map() };
  }
  const { sceneTimeIndex } = phaseState;
  const resolutionMode = readAiPhaseModeValue(phaseState);
  if (
    input.requireConfirmed &&
    (resolveAiPhaseMode(resolutionMode).kind !== "resolved" ||
      phases.some((phase) => isUnknownPhaseOverride(phase.contextModeOverride)))
  )
    throw new TypeError();
  const decision = decideCodexAiVisibility({
    entries,
    phases,
    sceneId: input.sceneId,
    sceneTimeIndex,
    resolutionMode: resolveAiPhaseMode(resolutionMode),
    includeExposure: includeEvidence,
  });
  for (const id of decision.hidden) hidden.add(id);
  for (const [id, text] of decision.texts) texts.set(id, text);
  const { released, anchor } = decision;
  if (input.withDetails && released.length > 0) {
    // 詳細は Phase の override と base の値から解決する（chat の sceneContextSource と同じ形）。
    const releasedIds = released.map((entry) => entry.id);
    const releasedPhases = phases.filter((phase) =>
      releasedIds.includes(phase.entryId),
    );
    const overrides = await listDetailOverridesByPhaseIds(
      releasedPhases.map((phase) => phase.id),
    );
    const rawDetails = await listRawDetailValuesByEntryIds(releasedIds);
    const baseDetailsByEntry = new Map<string, Map<string, string | null>>();
    for (const detail of rawDetails) {
      const values =
        baseDetailsByEntry.get(detail.entryId) ??
        new Map<string, string | null>();
      values.set(detail.definitionId, detail.value);
      baseDetailsByEntry.set(detail.entryId, values);
    }
    const detailResolved = resolveCodexContextsForAi({
      entries: released,
      phases: releasedPhases,
      phaseDetailOverrides: overrides,
      baseDetailsByEntry,
      anchor,
      sceneTimeIndex,
      resolutionMode,
    }).resolvedById;
    for (const entry of released) {
      const text = texts.get(entry.id);
      const detailValues = detailResolved.get(entry.id)?.detailValues;
      if (text && detailValues) texts.set(entry.id, { ...text, detailValues });
    }
  }
  return {
    hidden,
    texts,
    ...(includeEvidence && {
      evidence: {
        rows: rows.map(({ id, version }) => ({ id, version })),
        texts,
        phases,
      },
    }),
  };
}

/** hidden の id だけが要るとき用。判定は `resolveCodexForAi` と同じ。 */
export async function listCodexIdsHiddenFromAi(input: {
  entryIds: readonly string[];
  projectId?: string | null;
  sceneId?: string | null;
}): Promise<Set<string>> {
  return (await resolveCodexForAi(input)).hidden;
}

async function readVisibilityRows(projectId: string, ids: string[]) {
  const { projectEpoch } = usePhaseStore.getState();
  const rows = await db
    .select({
      id: codexEntries.id,
      projectId: codexEntries.projectId,
      summary: codexEntries.summary,
      contextMode: codexEntries.contextMode,
    })
    .from(codexEntries)
    .where(
      and(eq(codexEntries.projectId, projectId), inArray(codexEntries.id, ids)),
    );
  const found = new Set(rows.map((row) => row.id));
  if (
    found.size !== rows.length ||
    rows.some(
      (row) =>
        typeof row.id !== "string" ||
        !row.id.trim() ||
        typeof row.contextMode !== "string" ||
        (row.summary !== null && typeof row.summary !== "string"),
    )
  )
    throw new TypeError();
  const phases = await listPhasesByEntryIds([...found]);
  const state = usePhaseStore.getState();
  const resolution = resolveAiPhaseMode(readAiPhaseModeValue(state));
  if (state.projectEpoch !== projectEpoch || resolution.kind !== "resolved")
    return;
  if (
    !isValidSceneTimeIndex(state.sceneTimeIndex) ||
    !Array.isArray(phases) ||
    phases.some(
      (phase) => !isValidResumePhase(phase) || !found.has(phase.entryId),
    ) ||
    new Set(phases.map((phase) => phase.id)).size !== phases.length
  )
    throw new TypeError();
  return {
    found,
    entries: rows.map((row) => ({ ...row, content: "" })),
    phases,
    sceneTimeIndex: state.sceneTimeIndex,
    resolutionMode: resolution.mode,
  };
}

/** 送信する項目だけを読み直す。保存行や段階を確かめられない場合は送信を止める。 */
export async function readChatCodexVisibility(
  projectId: string,
  ids: readonly string[],
) {
  const snapshot = await readVisibilityRows(projectId, [...new Set(ids)]);
  if (
    !snapshot ||
    ids.some((id) => !snapshot.found.has(id)) ||
    snapshot.entries.some(
      (row) =>
        row.projectId !== projectId || isUnknownPhaseOverride(row.contextMode),
    ) ||
    snapshot.phases.some((phase) =>
      isUnknownPhaseOverride(phase.contextModeOverride),
    )
  )
    throw new TypeError();
  return snapshot;
}

/** 対象なしの会話を再開する時だけ、場面の判定に加えて使う。 */
export async function listResumeLatestHiddenIds({
  entryIds,
  projectId,
}: {
  entryIds: readonly string[];
  projectId: string;
}): Promise<Set<string>> {
  const ids = [...new Set(entryIds)];
  if (!ids.length) return new Set();
  const snapshot = await readVisibilityRows(projectId, ids);
  if (!snapshot) return new Set(ids);
  const hidden = resumeLatestHiddenIds(
    snapshot.entries,
    snapshot.phases,
    snapshot.sceneTimeIndex,
    snapshot.resolutionMode,
  );
  for (const id of ids) if (!snapshot.found.has(id)) hidden.add(id);
  return hidden;
}

/** Chronicle の出力に残った参照用に、同じ判定で読んだ版も返す。 */
export async function listCodexIdsHiddenFromAiWithEvidence(
  input: Pick<CodexAiRequest, "entryIds" | "sceneId"> & { projectId: string },
): Promise<ChronicleCodexVisibility> {
  const { hidden, evidence } = await resolveVisibility(input, true);
  return { hidden, evidence };
}

/**
 * `resolveCodexForAi` で hidden の行を除く。順序は保つ。`summary` を持つ行は、Phase で
 * hidden を解除されたものが base の文を運ばないよう、Phase 解決後の summary に置き換える。
 */
export async function dropCodexHiddenFromAi<T extends { id: string }>(
  rows: readonly T[],
  options: { projectId?: string | null; sceneId?: string | null } = {},
): Promise<T[]> {
  if (rows.length === 0) return [];
  const { hidden, texts } = await resolveCodexForAi({
    entryIds: rows.map((row) => row.id),
    ...options,
  });
  const out: T[] = [];
  for (const row of rows) {
    if (hidden.has(row.id)) continue;
    const text = texts.get(row.id);
    // 置き換えるのは、Phase で hidden を解除された（base が hidden だった）項目だけ。
    out.push(
      text?.released && "summary" in row
        ? { ...row, summary: text.summary }
        : row,
    );
  }
  return out;
}

/**
 * `ids` から hidden を除いた id を、順序を保って返す。beat・インライン AI のように
 * 検出済みの id の列を持つ経路用。判定に失敗したときは fail-closed で何も渡さない
 * （生成は続けられるが、Codex の要約は付かない）。`summaries` は、Phase で hidden を
 * 解除された Codex（base が hidden だったもの）だけが、base の要約を運ばないための、
 * Phase 解決後の要約（id 単位）。ほかの項目は含まれず、呼び側の base の要約のまま。
 */
export async function visibleCodexForAi(
  ids: readonly string[],
  options: Pick<
    CodexAiRequest,
    "projectId" | "sceneId" | "requireConfirmed"
  > = {},
): Promise<{
  ids: string[];
  summaries: Map<string, string | null>;
  unreadable?: Set<string>;
  /** 渡してよいもののうち、Phase 解決後の mode が suppress の id（呼び側が必要なら除く）。 */
  suppressed: Set<string>;
}> {
  if (ids.length === 0)
    return { ids: [], summaries: new Map(), suppressed: new Set() };
  try {
    const { hidden, texts } = await resolveCodexForAi({
      entryIds: ids,
      ...options,
    });
    const summaries = new Map<string, string | null>();
    const suppressed = new Set<string>();
    const unreadable = new Set<string>();
    for (const [id, text] of texts) {
      if (text.released) {
        summaries.set(id, text.summary);
        if (text.summaryUnreadable) unreadable.add(id);
      }
      if (text.mode === "suppress") suppressed.add(id);
    }
    return {
      ids: ids.filter((id) => !hidden.has(id)),
      summaries,
      suppressed,
      ...(unreadable.size > 0 && { unreadable }),
    };
  } catch (error) {
    if (options.requireConfirmed) throw error;
    debugLog.warn(
      "codex-hidden",
      "hidden 判定に失敗したので Codex の要約を渡さない",
      errorDetail(error),
    );
    return { ids: [], summaries: new Map(), suppressed: new Set() };
  }
}

/** `visibleCodexForAi` の id だけ版。 */
export async function visibleCodexIdsForAi(
  ids: readonly string[],
  options: { projectId?: string | null; sceneId?: string | null } = {},
): Promise<string[]> {
  return (await visibleCodexForAi(ids, options)).ids;
}
