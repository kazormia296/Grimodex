import type { CheckpointExposureItem } from "./agentRunCheckpointWire.js";
import type { AnalysisReadBasisEntryV1 } from "./agentRunTypes.js";

/**
 * A tool's binding as the Mastra turn owner and the session-plan bridges see it. The
 * shape is the one `mastra/agentToolAdapter.ts` has always had. It lives here so that
 * the session-plan bridges (`electron/main/sessionWork/`) can name it without importing
 * the adapter. The adapter re-exports it.
 */
export interface MastraAgentToolBinding {
  readonly name: string;
  readonly description: string;
  readonly readOnly?: boolean;
  readonly execute: (
    args: unknown,
    ctx: {
      toolCallId: string;
      signal: AbortSignal;
      includeSourceBasis?: boolean;
    },
  ) => Promise<{
    /** JSON-serialized core content, or its summary for a null result. */
    text: string;
    tokensUsed: number;
    summary: string;
    sourceBasis?: readonly AnalysisReadBasisEntryV1[];
    exposure?: readonly CheckpointExposureItem[];
    /** AI に渡す文（上限で切った後）が決まった時に呼ぶ。停止した回では呼ばない。 */
    onDelivered?: (content: string) => void;
  }>;
}
