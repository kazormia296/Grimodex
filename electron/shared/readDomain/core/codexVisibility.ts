import {
  assertCoreProjectId,
  type ChronicleCodexVisibility,
  type CoreCodexDetailData,
  type CoreCodexVisibilityPorts,
  type CorePhaseState,
  type CoreTreeState,
} from "../../mastraRead/ports.js";
import { summaryPlainOrNull } from "../../summaryDocument.js";
import type {
  CodexEntryPhase,
  CodexPhaseDetailOverride,
} from "../db/schema.js";
import {
  decideCodexAiVisibility,
  type CodexAiVisibility,
  type CodexTextForAi,
} from "../features/codex/context/codexAiVisibility.js";
import { isCodexContextModeHiddenFromAi } from "../features/codex/context/codexVisibilityPolicy.js";
import {
  resolveCodexContexts,
  type ResolvableCodexContextEntry,
} from "../features/codex/context/resolvedCodexContext.js";
import { readCodexVisibilityEntries } from "./codexReaders.js";
import type {
  CodexExposureContext,
  CodexExposureTool,
} from "./codexToolExposure.js";
import type { CoreReadExecutor } from "./toolResult.js";

export type { CodexExposureContext } from "./codexToolExposure.js";

export function codexExposureExecutor<
  T extends CoreCodexVisibilityPorts & { getTreeState(): CoreTreeState },
>(ctx: T, run: CodexExposureTool<T>): CoreReadExecutor {
  return async (params, includeSourceBasis, includeExposure) => {
    if (includeExposure) {
      const { projectId } = ctx.getTreeState();
      const epoch = ctx.getProjectEpoch?.();
      const { recordCodexToolExposure } =
        await import("./codexToolExposure.js");
      return recordCodexToolExposure(
        ctx,
        run,
        params,
        includeSourceBasis,
        projectId,
        epoch,
      );
    }
    return run(ctx, params, includeSourceBasis);
  };
}

/**
 * Which Codex entries the AI may see, over the read core's ports (Mastra
 * migration MP-4b PR-8a, DR-MP4-39). The asynchronous entry of
 * `decideCodexAiVisibility`: it reads the entries and the phases through the
 * ports, in the order of the renderer's `resolveCodexForAi`, and hands them to the
 * same pure function. Nothing calls it from a tool yet (the four Codex tools move
 * in PR-8b) and Main does not call it (flag L is closed).
 *
 * The order of the awaits is the renderer's: the entries select, then the phases,
 * and only after that the phase state (`getPhaseState()`), so the state is the
 * one at the end of the reads. The caller reads the current scene after it has
 * made its own result and passes it in.
 *
 * Nothing is cached: every call reads the entries and the phases again, as the
 * renderer does. A decision held for a turn would show a Codex entry that the
 * author turned hidden in the middle of the turn (Q5 (f); DR-MP4-39).
 *
 * A failure of a port is not caught: the tool fails, and nothing reaches the AI.
 *
 * A live store that can be reset in the middle (the renderer's) passes `getProjectEpoch`: the epoch is
 * noted before the first read and compared after the phase state is read, and a difference hides every id
 * (DR-MP4-41 (b), carried by PR-8b's four tools). Main passes none.
 */

/** Ids per statement (the SQLite variable limit; the same as `sceneBody.ts`). */
const ID_CHUNK = 500;

function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += ID_CHUNK) {
    out.push(values.slice(i, i + ID_CHUNK));
  }
  return out;
}

export interface CodexAiVisibilityRequest {
  readonly projectId: string;
  readonly entryIds: readonly string[];
  /** The current scene (empty after trimming, null or undefined: the base anchor). */
  readonly sceneId: string | null | undefined;
  /** Read the body too (the entries select carries `content`). */
  readonly withContent?: boolean;
}

export interface CodexAiVisibilityResult {
  /** Hidden, unknown modes, and ids the project has no entry for. */
  readonly hidden: Set<string>;
  /** The entries that are not hidden, with their text after phase resolution. */
  readonly texts: Map<string, CodexTextForAi>;
}

type VisibilityEntry = ResolvableCodexContextEntry & {
  name?: string;
  version?: number;
};

interface CoreResolution
  extends CodexAiVisibilityResult, Pick<ChronicleCodexVisibility, "evidence"> {
  readonly phases: CodexEntryPhase[];
  readonly state?: CorePhaseState;
  readonly decision?: CodexAiVisibility<VisibilityEntry>;
  readonly entries?: ReadonlyMap<string, VisibilityEntry>;
}

/**
 * The project is required (`CoreProjectRequiredError`): an empty one would drop
 * the project condition. An id the project has no entry for is hidden (fail
 * closed), as the renderer's decision does. When the phase state names a project
 * and it is not the one asked about, this throws: it is another project's reading
 * order and mode.
 */
async function resolveCore(
  deps: CoreCodexVisibilityPorts & CodexExposureContext,
  request: CodexAiVisibilityRequest,
  purpose?: "evidence" | "current-mention",
): Promise<CoreResolution> {
  assertCoreProjectId(request.projectId);
  const includeEvidence = purpose === "evidence";
  const forMentions = purpose === "current-mention";
  const ids = [...new Set(request.entryIds)];
  const hidden = new Set<string>();
  const texts = new Map<string, CodexTextForAi>();
  const phases: CodexEntryPhase[] = [];
  const evidence = includeEvidence
    ? { rows: [] as { id: string; version?: number }[], texts, phases }
    : undefined;
  if (ids.length === 0) return { hidden, texts, phases, evidence };
  // The epoch is noted here, before the first read, as the renderer's `resolveCodexForAi` does
  // (DR-MP4-41 (b)); only a live store has one (`getProjectEpoch`, PR-8b).
  const startEpoch = deps.getProjectEpoch?.();

  const entries = new Map<string, VisibilityEntry>();
  for (const chunk of chunks(ids)) {
    const rows = await readCodexVisibilityEntries(
      deps.getDb(),
      request.projectId,
      chunk,
      request.withContent === true,
      !!deps.exposure || includeEvidence || forMentions,
      forMentions,
    );
    deps.exposure?.read(rows);
    evidence?.rows.push(...rows.map(({ id, version }) => ({ id, version })));
    for (const row of rows) {
      entries.set(row.id, { ...row, content: row.content ?? "" });
    }
  }
  for (const id of ids) if (!entries.has(id)) hidden.add(id);
  if (entries.size === 0) return { hidden, texts, phases, evidence };

  for (const chunk of chunks([...entries.keys()])) {
    phases.push(...(await deps.codex.listPhases(chunk)));
  }
  const state = deps.getPhaseState();
  if (deps.getProjectEpoch?.() !== startEpoch) {
    // A project switch in the middle of the reads: the index is empty and the mode is the previous
    // project's, so every id asked about is hidden (the same answer as the renderer's).
    return { hidden: new Set(ids), texts: new Map(), phases };
  }
  if (state.projectId !== undefined && state.projectId !== request.projectId) {
    throw new Error(
      "read core: the phase state belongs to a different project than the one asked about",
    );
  }
  const decision = decideCodexAiVisibility({
    entries: [...entries.values()],
    phases,
    sceneId: request.sceneId,
    sceneTimeIndex: state.sceneTimeIndex,
    resolutionMode: state.resolutionMode,
    includeExposure: !!deps.exposure || includeEvidence,
  });
  for (const id of decision.hidden) hidden.add(id);
  for (const [id, text] of decision.texts) {
    if (forMentions && isCodexContextModeHiddenFromAi(text.mode)) {
      hidden.add(id);
    } else {
      texts.set(id, text);
    }
  }
  deps.exposure?.visible(texts, phases);
  return { hidden, texts, phases, state, decision, evidence, entries };
}

/** 名前と版は可視判定と同じ行から取り、言及先の本文や詳細は読まない。 */
export async function resolveCodexMentions(
  deps: CoreCodexVisibilityPorts & CodexExposureContext,
  request: Omit<CodexAiVisibilityRequest, "withContent">,
) {
  const { entries, texts } = await resolveCore(
    deps,
    request,
    "current-mention",
  );
  const names = new Map<string, string>();
  const sources: { id: string; version?: number }[] = [];
  for (const id of request.entryIds) {
    const row = entries?.get(id);
    if (!texts.has(id) || !row?.name) continue;
    names.set(id, row.name);
    sources.push({ id, version: row.version });
  }
  return { names, sources };
}

/** Codex の可視性を共有 core で解決する。既存 caller の結果と順序は変えない。 */
export async function resolveCodexAiVisibility(
  deps: CoreCodexVisibilityPorts,
  request: CodexAiVisibilityRequest,
): Promise<CodexAiVisibilityResult> {
  const { hidden, texts } = await resolveCore(deps, request);
  return { hidden, texts };
}

/** 公開判定を通った項目だけに Phase 解決後の詳細値を付ける。 */
export async function resolveCodexAiVisibilityWithDetails(
  deps: CoreCodexVisibilityPorts & { readonly codex: CoreCodexDetailData },
  request: CodexAiVisibilityRequest,
): Promise<CodexAiVisibilityResult> {
  const resolved = await resolveCore(deps, request);
  const { decision, state, phases } = resolved;
  if (
    !decision ||
    !state ||
    state.resolutionMode.kind !== "resolved" ||
    decision.released.length === 0
  ) {
    return { hidden: resolved.hidden, texts: resolved.texts };
  }

  const releasedIds = new Set(decision.released.map((entry) => entry.id));
  const releasedPhases = phases.filter((phase) =>
    releasedIds.has(phase.entryId),
  );
  const overrides: CodexPhaseDetailOverride[] = [];
  for (const chunk of chunks(releasedPhases.map((phase) => phase.id))) {
    overrides.push(...(await deps.codex.listPhaseDetailOverrides(chunk)));
  }
  const rawValues: Array<{
    entryId: string;
    definitionId: string;
    value: string | null;
  }> = [];
  for (const chunk of chunks([...releasedIds])) {
    rawValues.push(...(await deps.codex.listRawDetailValues(chunk)));
  }

  const baseDetailsByEntry = new Map<string, Map<string, string | null>>();
  for (const value of rawValues) {
    const details = baseDetailsByEntry.get(value.entryId) ?? new Map();
    details.set(value.definitionId, value.value);
    baseDetailsByEntry.set(value.entryId, details);
  }
  const detailResolved = resolveCodexContexts({
    entries: decision.released,
    phases: releasedPhases,
    phaseDetailOverrides: overrides,
    baseDetailsByEntry,
    anchor: decision.anchor,
    sceneTimeIndex: state.sceneTimeIndex,
    resolutionMode: state.resolutionMode.mode,
  }).resolvedById;
  for (const entry of decision.released) {
    const text = resolved.texts.get(entry.id);
    const detailValues = detailResolved.get(entry.id)?.detailValues;
    if (text && detailValues) {
      resolved.texts.set(entry.id, { ...text, detailValues });
    }
  }
  return { hidden: resolved.hidden, texts: resolved.texts };
}

/**
 * The hidden ids among `entryIds` (the same decision as `resolveCodexAiVisibility`).
 * The contract of the hidden-id port the chronicle tools will use (DR-MP4-39):
 * the scene is the caller's current scene and not a model argument, nothing is
 * cached, an id the project has no entry for is in the set (it is not told apart
 * from a hidden one), and a failure is thrown.
 */
export async function listHiddenCodexIds(
  deps: CoreCodexVisibilityPorts,
  request: Omit<CodexAiVisibilityRequest, "withContent">,
): Promise<ReadonlySet<string>> {
  return (await resolveCodexAiVisibility(deps, request)).hidden;
}

/** Same visibility read, with versions and applied phases for Chronicle's output refs. */
export async function listHiddenCodexIdsWithEvidence(
  deps: CoreCodexVisibilityPorts,
  request: Omit<CodexAiVisibilityRequest, "withContent">,
): Promise<ChronicleCodexVisibility> {
  const { hidden, evidence } = await resolveCore(deps, request, "evidence");
  return { hidden, evidence };
}

export function codexToolRow<T extends { storedSummary: string | null }>({
  storedSummary,
  ...fields
}: T) {
  return { ...fields, summary: summaryPlainOrNull(storedSummary) };
}

/**
 * `resolveCodexAiVisibility` over `rows`: hidden rows are dropped and the order is
 * kept. Result rows already carry display text; a released phase replaces it.
 * Nothing is read for an empty list.
 */
export async function dropHiddenCodexRows<T extends { id: string }>(
  deps: CoreCodexVisibilityPorts & CodexExposureContext,
  rows: readonly T[],
  options: {
    readonly projectId: string;
    readonly sceneId: string | null | undefined;
  },
): Promise<T[]> {
  if (rows.length === 0) return [];
  deps.exposure?.read(rows);
  const { hidden, texts } = await resolveCodexAiVisibility(deps, {
    entryIds: rows.map((row) => row.id),
    projectId: options.projectId,
    sceneId: options.sceneId,
  });
  const out: T[] = [];
  for (const row of rows) {
    if (hidden.has(row.id)) continue;
    const text = texts.get(row.id);
    out.push(
      text?.released && "summary" in row
        ? { ...row, summary: text.summary }
        : row,
    );
  }
  return out;
}
