import type {
  CodexEntryPhase,
  CodexPhaseDetailOverride,
} from "@/../electron/shared/readDomain/db/schema";
import {
  decideCodexAiVisibility,
  type CodexResolutionState,
} from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import {
  canIncludeResolvedCodexContext,
  isCodexContextModeHiddenFromAi,
  isNoteHiddenFromAi,
} from "@/../electron/shared/readDomain/features/codex/context/codexVisibilityPolicy";
import {
  findEffectiveOverridePhase,
  resolveApplicablePhases,
} from "@/../electron/shared/readDomain/features/codex/context/resolveApplicablePhases";
import type {
  SceneTimeIndex,
  TemporalAnchor,
} from "@/../electron/shared/readDomain/features/codex/context/sceneTimeIndex";
import { resolveAiPhaseMode } from "@/features/codex/context/aiPhaseResolution";
import { resolveCodexContextsForAi } from "@/features/codex/context/resolveCodexContextsForAi";
import { digestStableJson } from "@/features/narrative-extraction/source/digest";
import type { Sha256Digest } from "@/features/narrative-extraction/source/types";
import { planChronicleExtractionContext } from "./context/chronicleExtractionContextPlan";

export interface D4CodexScene {
  readonly sceneId: string;
  readonly nodeType: string;
  readonly contextMode: string | null;
  readonly title: string;
  readonly orderIndex: number;
  readonly bodyText: string;
}

export interface D4CodexEntryRow {
  readonly id: string;
  readonly name: string;
  readonly summary: string | null;
  readonly content: string;
  readonly contextMode: string;
  readonly aliases: readonly string[];
  readonly excludedAliases: readonly string[];
  readonly details: readonly {
    readonly definitionId: string;
    readonly label: string;
    readonly fieldType: string;
    readonly includeInContext: boolean;
    readonly baseValue: string | null;
  }[];
}

export interface D4MatchTarget {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly aliases: readonly string[];
  readonly excludedAliases: readonly string[];
}

export interface D4CodexSelectionInput {
  readonly scenes: readonly D4CodexScene[];
  readonly entries: readonly D4CodexEntryRow[];
  readonly phases: readonly CodexEntryPhase[];
  readonly phaseDetailOverrides: readonly CodexPhaseDetailOverride[];
  readonly phaseResolutionMode: unknown;
  readonly sceneTimeIndex: SceneTimeIndex;
  readonly budget: {
    readonly maxEntries: number;
    readonly maxCharsPerEntry: number;
  };
  readonly matchText: (
    text: string,
    entries: readonly D4MatchTarget[],
  ) => Promise<
    readonly {
      readonly entryId: string;
      readonly from: number;
      readonly to: number;
    }[]
  >;
  readonly plainText: (content: string) => string;
  readonly detailPlainText: (value: string) => string;
  readonly extraCoverage?: unknown;
}

export interface D4CodexSelection {
  readonly scenes: readonly {
    readonly sceneId: string;
    readonly sourceRef: string;
    readonly title: string;
    readonly orderIndex: number;
    readonly bodyText: string;
  }[];
  readonly codexEntries: readonly {
    readonly id: string;
    readonly name: string;
    readonly summary: string | null;
    readonly summaryUnreadable: boolean;
    readonly content: string;
    readonly mode: string;
    readonly details: readonly {
      readonly label: string;
      readonly value: string;
    }[];
  }[];
  readonly counts: {
    /** 門で項目ごと外した数。字数・件数超過は含めない。 */
    readonly gateExcluded: number;
    /** 採用した項目のうち、一度でも値が入った文脈対象の text・dropdown 欄を一つ以上外した項目数。 */
    readonly detailsExcluded: number;
    readonly overCharBudget: number;
    readonly overEntryBudget: number;
  };
  readonly estimate: { readonly scenes: number; readonly totalChars: number };
  readonly digest: Sha256Digest;
}

export async function matchD4CodexMentions(
  text: string,
  entries: readonly D4CodexEntryRow[],
  matchText: D4CodexSelectionInput["matchText"],
) {
  const mentions = new Map<string, readonly ["name" | "alias"]>();
  // 秘匿側の長い名前が、公開側の短い名前の一致を消さないように分ける。
  for (const group of [
    entries.filter((e) =>
      canIncludeResolvedCodexContext(e.contextMode, "current-mention"),
    ),
    entries.filter((e) => isCodexContextModeHiddenFromAi(e.contextMode)),
  ]) {
    const targets = group.map(({ id, name, aliases, excludedAliases }) => ({
      id,
      name,
      type: "",
      aliases,
      excludedAliases,
    }));
    const names = new Map(
      targets.map(({ id, name }) => [id, name.toLowerCase()]),
    );
    for (const { entryId, from, to } of await matchText(text, targets)) {
      const name = names.get(entryId);
      if (name === undefined || mentions.get(entryId)?.[0] === "name") continue;
      mentions.set(entryId, [
        text.slice(from, to).toLowerCase() === name ? "name" : "alias",
      ]);
    }
  }
  return mentions;
}

function isReferenceValue(value: string, entryIds: ReadonlySet<string>) {
  const trimmed = value.trim();
  if (entryIds.has(trimmed)) return true;
  if (!trimmed.startsWith("[")) return false;
  try {
    const list: unknown = JSON.parse(trimmed);
    return (
      Array.isArray(list) &&
      list.length > 0 &&
      list.every((id) => typeof id === "string" && entryIds.has(id))
    );
  } catch {
    return false; // 角括弧で始まる通常の文章
  }
}

function codexTextFilter(entries: readonly D4CodexEntryRow[]) {
  const aliases = [
    ...new Set(entries.flatMap((entry) => entry.excludedAliases)),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((alias) => alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const excluded = aliases.length ? new RegExp(aliases.join("|"), "gi") : null;
  return (text: string) => {
    if (!excluded) return text;
    const filtered = text.replace(excluded, "");
    // 削除の前後がつながって別の除外名になった場合は、その文を渡さない。
    return filtered !== text && filtered.search(excluded) >= 0 ? "" : filtered;
  };
}

export async function selectD4CodexEntries(
  input: D4CodexSelectionInput,
): Promise<D4CodexSelection> {
  const {
    entries,
    phases,
    sceneTimeIndex,
    phaseResolutionMode,
    budget,
    extraCoverage,
  } = input;
  const scenes = input.scenes
    .filter((scene) => !isNoteHiddenFromAi(scene) && scene.nodeType === "scene")
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map(({ sceneId, title, orderIndex, bodyText }, i) => ({
      sceneId,
      sourceRef: `S${String(i + 1).padStart(4, "0")}`,
      title,
      orderIndex,
      bodyText,
    }));
  const codexEntries: D4CodexSelection["codexEntries"][number][] = [];
  const counts = {
    gateExcluded: 0,
    detailsExcluded: 0,
    overCharBudget: 0,
    overEntryBudget: 0,
  };
  const estimate = {
    scenes: scenes.length,
    totalChars: scenes.reduce((sum, scene) => sum + scene.bodyText.length, 0),
  };
  async function finish() {
    const digest = await digestStableJson({
      scenes,
      codexEntries,
      counts,
      budget,
      extraCoverage,
    });
    return { scenes, codexEntries, counts, estimate, digest };
  }

  const last = scenes.at(-1);
  if (!last) return finish();
  const bodyMentions = await matchD4CodexMentions(
    scenes.map((scene) => scene.bodyText).join("\n"),
    entries,
    input.matchText,
  );
  const resolutionMode: CodexResolutionState = scenes.every(
    ({ sceneId }) =>
      sceneId &&
      sceneId === sceneId.trim() &&
      sceneTimeIndex.readingOrder.has(sceneId),
  )
    ? resolveAiPhaseMode(phaseResolutionMode)
    : { kind: "unresolved" };
  const context = { entries, phases, sceneTimeIndex, resolutionMode };
  // 各場面で公開に戻っても、基で閉じていた項目は見直しには渡さない。
  const base = decideCodexAiVisibility({ ...context, sceneId: null });
  let remaining = new Set(base.texts.keys());
  for (const { sceneId } of scenes) {
    const { included } = planChronicleExtractionContext({
      ...context,
      sceneId,
      bodyMentions,
      budget: {
        maxEntries: Number.MAX_SAFE_INTEGER,
        maxCharsPerEntry: Number.MAX_SAFE_INTEGER,
      },
    });
    // 毎回その場面の計画順で積を取り、最後の場面の順を残す。
    remaining = new Set(
      included.map((item) => item.entryId).filter((id) => remaining.has(id)),
    );
  }

  const { texts, anchor } = decideCodexAiVisibility({
    ...context,
    sceneId: last.sceneId,
  });
  const entryIds = new Set(entries.map((entry) => entry.id));
  const filterText = codexTextFilter(entries);
  function detailText(raw: string | null | undefined) {
    // 型変更前の ID 列は平文化で空になることもあるので、保存値でも調べる。
    if (!raw || isReferenceValue(raw, entryIds)) return null;
    const value = input.detailPlainText(raw);
    if (value !== raw && isReferenceValue(value, entryIds)) return null;
    const filtered = filterText(value);
    if (
      !filtered.trim() ||
      (filtered !== value && isReferenceValue(filtered, entryIds))
    )
      return null;
    return filtered;
  }
  const rows = entries
    .filter((entry) => remaining.has(entry.id))
    .map((entry) => ({
      ...entry,
      details: entry.details.filter(
        ({ includeInContext, fieldType }) =>
          includeInContext &&
          (fieldType === "text" || fieldType === "dropdown"),
      ),
    }));
  const detailInput = {
    entries: rows,
    phases,
    anchor,
    sceneTimeIndex,
    resolutionMode: phaseResolutionMode,
    phaseDetailOverrides: input.phaseDetailOverrides,
    baseDetailsByEntry: new Map(
      rows.map((row) => [
        row.id,
        new Map(row.details.map((d) => [d.definitionId, d.baseValue])),
      ]),
    ),
  };
  const { entriesById, resolvedById, phasesByEntry } =
    resolveCodexContextsForAi(detailInput);
  // 欄に一度でも値が入ったかを、消去で値が消える前に控える。空白だけ・null・空文字は値とみなさない。
  const everFilled = new Map<string, Set<string>>();
  const markFilled = (
    id: string,
    definitionId: string,
    raw: string | null | undefined,
  ) => {
    if (!raw?.trim()) return;
    const ids = everFilled.get(id) ?? new Set<string>();
    ids.add(definitionId);
    everFilled.set(id, ids);
  };
  for (const row of rows) {
    const values = resolvedById.get(row.id)?.detailValues;
    for (const { definitionId, baseValue } of row.details) {
      markFilled(row.id, definitionId, baseValue);
      markFilled(row.id, definitionId, values?.get(definitionId));
    }
  }
  const phasedRows = rows.filter((row) => phasesByEntry.has(row.id));
  if (resolutionMode.kind === "resolved" && phasedRows.length) {
    for (const scene of scenes) {
      const at: TemporalAnchor =
        scene === last ? anchor : { kind: "scene", sceneId: scene.sceneId };
      const current =
        scene === last || !input.phaseDetailOverrides.length
          ? resolvedById
          : resolveCodexContextsForAi({
              ...detailInput,
              entries: phasedRows,
              anchor: at,
            }).resolvedById;
      for (const { id, contextMode, details } of phasedRows) {
        if (!remaining.has(id)) continue;
        // 会話の解決が飛ばす hidden Phase も、詳細の有無を問わず項目ごと閉じる。
        const phase = findEffectiveOverridePhase(
          resolveApplicablePhases({
            phases: phasesByEntry.get(id) ?? [],
            index: sceneTimeIndex,
            mode: resolutionMode.mode,
            anchor: at,
          }),
          "contextModeOverride",
        );
        const mode = phase?.contextModeOverride ?? contextMode;
        if (!canIncludeResolvedCodexContext(mode, "current-mention")) {
          remaining.delete(id);
          continue;
        }
        const values = resolvedById.get(id)?.detailValues;
        if (current === resolvedById || !values?.size) continue;
        const visible = current.get(id)?.detailValues;
        for (const { definitionId } of details) {
          const raw = visible?.get(definitionId);
          markFilled(id, definitionId, raw);
          const lastValue = values.get(definitionId);
          if (!lastValue || raw === lastValue) continue;
          if (!detailText(raw)) values.delete(definitionId);
        }
      }
    }
  }
  counts.gateExcluded = bodyMentions.size - remaining.size;
  for (const id of remaining) {
    const row = entriesById.get(id);
    const text = texts.get(id);
    const name = row && filterText(row.name);
    if (!row || !text || !name?.trim()) {
      counts.gateExcluded++;
      continue;
    }
    const summary = text.summary === null ? null : filterText(text.summary);
    const content = filterText(input.plainText(text.content));
    const values = resolvedById.get(id)?.detailValues;
    const details = row.details.flatMap(({ definitionId, label }) => {
      const value = detailText(values?.get(definitionId));
      return value ? [{ label: filterText(label), value }] : [];
    });
    const chars =
      (summary?.length ?? 0) +
      content.length +
      details.reduce((sum, detail) => sum + detail.value.length, 0);
    if (chars > budget.maxCharsPerEntry) {
      counts.overCharBudget++;
    } else if (codexEntries.length >= budget.maxEntries) {
      counts.overEntryBudget++;
    } else {
      // 一度も値が入らなかった欄を外しただけでは数えない。
      const droppedFilled = row.details.some(({ definitionId }) => {
        const filled = everFilled.get(id)?.has(definitionId) ?? false;
        return filled && !detailText(values?.get(definitionId));
      });
      if (droppedFilled) counts.detailsExcluded++;
      codexEntries.push({
        id,
        name,
        summary,
        summaryUnreadable: text.summaryUnreadable ?? false,
        content,
        mode: text.mode,
        details,
      });
      estimate.totalChars += chars;
    }
  }
  return finish();
}
