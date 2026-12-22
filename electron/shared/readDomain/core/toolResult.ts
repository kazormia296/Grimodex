import type { AnalysisReadBasisEntryV1 } from "../../agentRunTypes.js";
import type { CheckpointExposureItem } from "../../agentRunCheckpointWire.js";

/**
 * What a read executor of the shared core returns (Mastra migration MP-4b,
 * DR-MP4-3). The renderer's `ToolResult` is this plus the tool call id; the
 * core cannot import that type (it lives in `src/`), so the shape is stated
 * here and the renderer assigns it structurally.
 *
 * `content` is what the model reads: its `JSON.stringify` is the byte string
 * whose size `tokensUsed` counts. The key order of an object a tool builds is
 * part of the result.
 */
export interface CoreToolResult {
  readonly name: string;
  readonly content: unknown;
  readonly summary: string;
  readonly tokensUsed: number;
  /** Native row versions observed while producing this result for an M step. */
  readonly sourceBasis?: readonly AnalysisReadBasisEntryV1[];
  readonly exposure?: readonly CheckpointExposureItem[];
}

/** A read executor: the model's parameters in, one result out. */
export type CoreReadExecutor = (
  params: Record<string, unknown>,
  includeSourceBasis?: boolean,
  /** Codex の露出を求める。記録する主の loop だけが真にする（Mastra は渡さない）。 */
  includeExposure?: boolean,
) => Promise<CoreToolResult>;
