import type { Nir1EvidenceOrigin } from "./nir1EvidenceNavigationState";
import type {
  Nir1InitialUsabilitySnapshot,
  Nir1RelatedScenesCompletion,
} from "./nir1RelatedScenesDeadline";
import type { Nir1RelatedScenesResult } from "./nir1RelatedScenesResult";
import type { Nir1RelatedScenesSession } from "./nir1RelatedScenesSession";
import type { RelatedScene } from "./selectRelatedScenes";
import type { Nir1GraphJoinOutcome } from "./nir1RelatedScenesGraphJoin";
import type {
  RelatedRuleScene,
  RelatedScenesBeginResponse,
  RelatedScenesGraphListRow,
  RelatedScenesGraphOnlyRow,
  RelatedScenesGraphPathAttachment,
} from "@/../electron/shared/relatedScenesSearchWire";

/**
 * A Graph answer Native re-qualified for this query: display text only. It is
 * attached to the R/R+IR fusion result, which it never changes; the lazy Graph
 * view fuses it for display (CP-3b, `nir1GraphFusion.ts`).
 */
export interface Nir1RelatedScenesGraphPayload {
  readonly queryBinding: string;
  readonly pathAttachments: readonly RelatedScenesGraphPathAttachment[];
  readonly graphOnly: RelatedScenesGraphOnlyRow | null;
  readonly graphOnlyList?: readonly RelatedScenesGraphListRow[];
}

export interface Nir1RelatedScenesFetchOptions {
  readonly mode: "hybrid";
  /** Fresh Raw recovery after revocation, independent of IR readiness. */
  readonly rawOnly?: boolean;
  readonly signal?: AbortSignal;
  /** Assigned by a consumer at fetch start, never when a response arrives. */
  readonly queryGeneration?: number;
  readonly isCurrent?: () => boolean;
  /**
   * When present, begin carries the seed and the Graph is joined with IR.
   * Production passes it only while the Graph UI constant is on (CP-3b,
   * DR-CP3B-3). Ignored for `rawOnly` (no begin).
   */
  readonly graphSeedEntityId?: string;
  /**
   * この世代の契機。`"graph-ready"` は `graph-ready` を契機にした取り直し（子）で、
   * その合流にだけ Graph の窓 W_f を渡す（K6/4 の批准 12、DR-WF-3）。
   */
  readonly refreshTrigger?: "graph-ready";
  /**
   * LP-A1（DR-WF-9・10）：begin を送るかが決まった時点で、同じ task の中で同期に
   * 呼ぶ。`true` は `beginRelatedScenes` を呼ぶ直前、`false` は begin を送らない
   * 分岐（`rawOnly`、`listener-unavailable`）に入る時。IPC の引数には入らない。
   */
  readonly onBeginDecision?: (sendsBegin: boolean) => void;
}

export interface Nir1RelatedScenesFetchResult {
  readonly status: "completed" | "cancelled" | "invalidated" | "failed";
  readonly rawStatus: "not-started" | "completed" | "failed";
  readonly origin: Nir1EvidenceOrigin | null;
  readonly queryBinding: string | null;
  readonly initialSnapshot: Nir1InitialUsabilitySnapshot | null;
  readonly completion: Nir1RelatedScenesCompletion | null;
  readonly rawScenes: readonly RelatedScene[];
  readonly ruleScenes?: readonly RelatedRuleScene[];
  readonly result: Nir1RelatedScenesResult;
  /** Present only for a seeded query: how the Graph joined the result. */
  readonly graphOutcome?: Nir1GraphJoinOutcome;
  /** Present only for `graph-ready`; the fusion result itself is unchanged. */
  readonly graph?: Nir1RelatedScenesGraphPayload;
  /** Release the UI owner on replacement/unmount; retain only for navigation. */
  readonly session: Nir1RelatedScenesSession | null;
  readonly timing: {
    readonly native?: RelatedScenesBeginResponse["timing"];
    readonly tFetchMs: number;
    readonly tRawReadyMs: number | null;
    readonly tReturnMs: number;
    /**
     * 評価でだけ読む（K6/4 の R7・F4・N30、DR-WF-4）。この世代の契機の印と、Graph の
     * 合流に渡した窓（ms。Graph の合流が無い query は null）。製品は読まない。
     */
    readonly refreshTrigger?: "graph-ready" | null;
    readonly graphWindowMs?: number | null;
  };
}
