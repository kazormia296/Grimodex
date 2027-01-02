import { listCodexEntriesForContext } from "@/features/codex/api";
import { listContextDetailsByEntryIds } from "@/features/codex/detailApi";
import {
  listDetailOverridesByPhaseIds,
  listPhasesByEntryIds,
} from "@/features/codex/phaseApi";
import {
  listPlotThreadLinks,
  listPlotThreads,
} from "@/features/plot-threads/api";
import type { PlotReviewContextServices } from "@/application/narrative-extraction/plotReviewContext";

/** 筋の確認材料の読み口の既定。機能の API をここで束ね、抽出の層には import を置かない。 */
export const defaultPlotReviewContextServices: PlotReviewContextServices = {
  listCodexEntriesForContext,
  listContextDetailsByEntryIds,
  listPhasesByEntryIds,
  listDetailOverridesByPhaseIds,
  listPlotThreads,
  listPlotThreadLinks,
};
