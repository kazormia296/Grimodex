import { db } from "@/db/client";
import { listRawDetailValuesByEntryIds } from "@/features/codex/detailApi";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import {
  listDetailOverridesByPhaseIds,
  listPhasesByEntryIds,
} from "@/features/codex/phaseApi";
import {
  readAiPhaseModeValue,
  resolveAiPhaseMode,
} from "@/features/codex/context/aiPhaseResolution";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { CoreCodexEntryContext } from "@/../electron/shared/mastraRead/ports";
import { countTokens } from "../contextBuilder";

type RendererCodexEntryContext = CoreCodexEntryContext & {
  getProjectEpoch: () => number;
};

/** `get_codex_entry` の renderer ports。store・DB・抽出器は呼出し時に読み、agent executor が turn scene を固定する。 */
export const LEGACY_CODEX_ENTRY_CONTEXT: RendererCodexEntryContext = {
  getDb: () => db,
  getTreeState: () => useTreeStore.getState(),
  countTokens: (text) => countTokens(text),
  getPhaseState: () => {
    const phaseState = usePhaseStore.getState();
    return {
      sceneTimeIndex: phaseState.sceneTimeIndex,
      resolutionMode: resolveAiPhaseMode(readAiPhaseModeValue(phaseState)),
    };
  },
  getProjectEpoch: () => usePhaseStore.getState().projectEpoch,
  codex: {
    listPhases: (entryIds) => listPhasesByEntryIds([...entryIds]),
    listPhaseDetailOverrides: (phaseIds) =>
      listDetailOverridesByPhaseIds([...phaseIds]),
    listRawDetailValues: (entryIds) =>
      listRawDetailValuesByEntryIds([...entryIds]),
  },
  extractPlainText: (json) => extractPlainText(json),
};
