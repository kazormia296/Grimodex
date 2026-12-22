import type { CheckpointExposureItem } from "../../agentRunCheckpointWire.js";
import {
  MAX_APPLIED_PHASES,
  MAX_EXPOSURE_ITEMS,
} from "../../agentRunLimits.js";
import {
  CoreProjectRequiredError,
  type CoreCodexVisibilityPorts,
  type CoreTreeState,
} from "../../mastraRead/ports.js";
import type { CodexEntryPhase } from "../db/schema.js";
import type { CodexTextForAi } from "../features/codex/context/codexAiVisibility.js";
import type { CoreToolResult } from "./toolResult.js";

export interface CodexExposureContext {
  readonly exposure?: ReturnType<typeof createCodexToolExposure>;
}

export type CodexExposureTool<T> = (
  ctx: T & CodexExposureContext,
  params: Record<string, unknown>,
  includeSourceBasis?: boolean,
) => Promise<CoreToolResult>;

export async function recordCodexToolExposure<
  T extends CoreCodexVisibilityPorts & { getTreeState(): CoreTreeState },
>(
  ctx: T,
  run: CodexExposureTool<T>,
  params: Record<string, unknown>,
  includeSourceBasis: boolean | undefined,
  projectId: string,
  epoch: number | undefined,
): Promise<CoreToolResult> {
  if (
    projectId !== ctx.getTreeState().projectId ||
    epoch !== ctx.getProjectEpoch?.()
  ) {
    throw new CoreProjectRequiredError();
  }
  if (!projectId?.trim()) return run(ctx, params, includeSourceBasis);
  const exposure = createCodexToolExposure();
  const result = await run({ ...ctx, exposure }, params, includeSourceBasis);
  return { ...result, ...exposure.finish() };
}

function isVersion(version: number | undefined): version is number {
  return version !== undefined && Number.isSafeInteger(version) && version >= 0;
}

export function createCodexToolExposure() {
  const versions = new Map<string, number | undefined>();
  const items = new Map<string, CheckpointExposureItem>();
  let incomplete = false;
  return {
    invalidate() {
      incomplete = true;
    },
    read(rows: readonly { id: string; version?: number }[]) {
      for (const { id, version } of rows) {
        if (!versions.has(id)) versions.set(id, version);
      }
    },
    visible(
      texts: ReadonlyMap<
        string,
        Pick<CodexTextForAi, "released" | "appliedPhaseIds">
      >,
      phases: readonly Pick<CodexEntryPhase, "id" | "version">[],
    ) {
      const phaseVersions = new Map(
        phases.map(({ id, version }) => [id, version]),
      );
      for (const [entryId, { released, appliedPhaseIds }] of texts) {
        const entryVersion = versions.get(entryId);
        const previous = items.get(entryId);
        if (!isVersion(entryVersion) || (released && !appliedPhaseIds)) {
          incomplete = true;
          return;
        }
        // 公開の基本設定と解除後の内容を両方読んだ場合は一つの released 値で表せない。
        if (previous && previous.released !== released) {
          incomplete = true;
          return;
        }
        const appliedPhases = new Map(
          previous?.appliedPhases.map((phase) => [phase.phaseId, phase]),
        );
        for (const phaseId of appliedPhaseIds ?? []) {
          const phaseVersion = phaseVersions.get(phaseId);
          if (!isVersion(phaseVersion)) {
            incomplete = true;
            return;
          }
          if (!appliedPhases.has(phaseId)) {
            appliedPhases.set(phaseId, { phaseId, phaseVersion });
          }
        }
        if (appliedPhases.size > MAX_APPLIED_PHASES) {
          incomplete = true;
          return;
        }
        items.set(entryId, {
          entryId,
          entryVersion,
          appliedPhases: [...appliedPhases.values()],
          released,
        });
      }
    },
    finish() {
      if (!incomplete && items.size <= MAX_EXPOSURE_ITEMS) {
        return { exposure: [...items.values()] };
      }
    },
  };
}
