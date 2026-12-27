import {
  findRelationPaths,
  type RelationPathHop,
  type RelationPathRow,
} from "@/../electron/shared/codexRelationPaths";
import {
  prepareRelationPathSend,
  type RelationPathSendInput,
} from "@/../electron/shared/codexRelationPathSend";
import { listCodexEntriesForContextByIds } from "@/features/codex/api";
import { listCodexRelations } from "@/features/codex/codexRelationApi";
import { isCodexContextModeHiddenFromAi } from "@/features/codex/context/codexVisibilityPolicy";
import { listPhasesByEntryIds } from "@/features/codex/phaseApi";
import type {
  SceneTimeIndex,
  TemporalAnchor,
} from "@/features/codex/phaseResolver";
import { capturePhaseExclusionCheck } from "@/features/codex/phaseExclusion";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { listCodexTypes } from "@/features/codex/typeApi";
import { fetchProjectContext } from "@/features/project/contextAtoms";
import { debugLog } from "@/lib/debugLog";
import { getChatSystemPrompts } from "@/prompts/index";
import { resolveCodexContextRows } from "../context/sources/codexContextIndex";
import type { ChatRelationPathAttachment } from "./relationPathAttachment";

export function rebuildRelationPath(
  entryIds: readonly string[],
  relations: readonly RelationPathRow[],
) {
  const hops: RelationPathHop[] = [];
  for (let i = 1; i < entryIds.length; i++) {
    const startId = entryIds[i - 1],
      endId = entryIds[i];
    const result = findRelationPaths({
      relations,
      startId,
      endId,
      allowedEntryIds: new Set([startId, endId]),
      direction: "ignore",
      maxHops: 1,
      maxPaths: 1,
      maxExpansions: 1,
    });
    if (result.kind !== "searched" || !result.paths[0]) return null;
    hops.push(result.paths[0].hops[0]);
  }
  return { entryIds, hops };
}

type Shown = Pick<ChatRelationPathAttachment, "shownText" | "shownDecisions">;
export type PathCheck =
  | (Shown & { kind: "ok" | "changed"; lang: "ja" | "en" })
  | { kind: "missing" | "hidden" }
  | { kind: "unavailable"; exclusionPending?: true };

export async function checkRelationPathForChat({
  projectId,
  anchor,
  temporalResolution,
  entryIds,
  shown,
  phaseUnsettled: phaseUnsettledBeforeCheck,
}: {
  projectId: string;
  anchor: TemporalAnchor;
  /** 組み立ての時点で捕まえた時期の解決。確認の中で store を読み直さない。 */
  temporalResolution: {
    sceneTimeIndex: SceneTimeIndex;
    resolutionMode: unknown;
  };
  entryIds: readonly string[];
  /** 画面で見せた判定も、送信時と同じ anchor で解決したものを比較する。 */
  shown: Shown | null;
  phaseUnsettled?: (id: string) => boolean;
}): Promise<PathCheck> {
  let stage = "relations";
  const unavailable = () => {
    debugLog.warn("relation-path", stage);
    return { kind: "unavailable" } as const;
  };
  try {
    const { projectEpoch } = usePhaseStore.getState();
    const phaseUnsettled =
      phaseUnsettledBeforeCheck ?? capturePhaseExclusionCheck();
    const rows = await listCodexRelations(projectId);
    const relations = rows.map((row) => {
      const { directionality } = row;
      if (directionality !== "directed" && directionality !== "symmetric")
        throw new Error("Invalid direction");
      return {
        ...row,
        directionality,
        forwardLabel: row.label?.trim() || row.relationType,
      } as const;
    });
    const path = rebuildRelationPath(entryIds, relations);
    if (!path) return { kind: "missing" };
    stage = "types";
    const types = await listCodexTypes(projectId);
    stage = "project";
    const project = await fetchProjectContext(projectId);
    if (!project) return unavailable();
    const lang = project.language === "en" ? "en" : "ja";
    const labels = new Map(types.map((t) => [t.slug, t.label]));
    for (const [slug, label] of Object.entries(
      getChatSystemPrompts(lang).typeLabels,
    ))
      labels.set(slug, label);
    stage = "entries";
    const entries = await listCodexEntriesForContextByIds(projectId, entryIds);
    const entryNames = new Map(entries.map((e) => [e.id, e.name]));
    if (entryIds.some((id) => !entryNames.has(id))) return { kind: "missing" };
    stage = "phases";
    const phases = await listPhasesByEntryIds([...entryNames.keys()]);
    if (phases.some(({ id }) => phaseUnsettled(id)))
      return { kind: "unavailable", exclusionPending: true };
    stage = "visibility";
    if (usePhaseStore.getState().projectEpoch !== projectEpoch)
      return unavailable();
    const { resolvedById } = resolveCodexContextRows(
      entries,
      phases,
      anchor,
      temporalResolution,
    );
    const currentDecisions = new Map<
      string,
      Shown["shownDecisions"][number]["decision"]
    >();
    for (const id of entryIds) {
      const resolved = resolvedById.get(id);
      if (!resolved) return unavailable();
      const mode = resolved.contextMode;
      currentDecisions.set(
        id,
        isCodexContextModeHiddenFromAi(mode)
          ? "hidden"
          : mode === "suppress"
            ? "suppress"
            : "allowed",
      );
    }
    stage = "display";
    const input: RelationPathSendInput = {
      path,
      lang,
      entryNames,
      currentDecisions,
      entryTypeLabels: new Map(
        entries.map((e) => [e.id, labels.get(e.type) ?? ""]),
      ),
      relationDisplays: new Map(relations.map((r) => [r.id, r])),
      shown: shown && {
        text: shown.shownText,
        decisions: new Map(
          shown.shownDecisions.map((d) => [d.entryId, d.decision]),
        ),
      },
    };
    const result = prepareRelationPathSend(input);
    const display =
      result.kind === "changed"
        ? prepareRelationPathSend({ ...input, shown: null })
        : result;
    if (display.kind !== "ok")
      return display.kind === "blocked" && display.reason === "hidden_entry"
        ? { kind: "hidden" }
        : unavailable();
    return {
      kind: result.kind === "changed" ? "changed" : "ok",
      lang,
      shownText: display.text,
      shownDecisions: Array.from(currentDecisions, ([entryId, decision]) => ({
        entryId,
        decision,
      })),
    };
  } catch {
    return unavailable();
  }
}
