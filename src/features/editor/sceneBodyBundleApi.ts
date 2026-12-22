import { invoke } from "@/lib/tauri";
import type { SceneBodyDerivedSnapshot } from "./sceneBodySnapshot";
import { normalizeForeshadowRow } from "@/features/foreshadow/normalizeForeshadowRow";
import type { ForeshadowRow } from "@/features/foreshadow/types";
import type { TimelapseCoverageProof } from "@/features/timelapse/documentCoverage";

export interface SaveSceneBodyBundlePayload extends SceneBodyDerivedSnapshot {
  sceneId: string;
  projectId: string;
  requestId: string;
  sessionId: string;
  eventUid: string;
  origin: "human" | "ai-apply";
  /**
   * Replayable ProseMirror steps for a headless body mutation. When present,
   * the Native writer adopts them as its canonical `doc.step` Change Event so
   * the replay row cannot commit separately from the body and Change Feed.
   */
  timelapseSteps?: readonly unknown[];
  /** Durable proof that every live-editor step through `contentJson` is queued. */
  timelapseDocStepCoverage?: TimelapseCoverageProof;
  includeSidecars: boolean;
  /** Loaded scene version for editor OCC; omitted by headless writers. */
  baseVersion?: number;
  /** Renderer-wide monotonic tree token for the authoritative content row. */
  updatedAt: string;
}

export interface SaveSceneBodyBundleResult {
  placedBeatPreview: string | null;
  unplacedBeatPreview: string | null;
  contentVersion: number;
  contentUpdatedAt: string;
  foreshadowRows: ForeshadowRow[];
  dbTransactionCount: number;
}

type NativeSceneBodyBundleResult = Omit<
  SaveSceneBodyBundleResult,
  "foreshadowRows"
> & { foreshadowRows: unknown[] };

function normalizeBundleResult(
  result: NativeSceneBodyBundleResult,
): SaveSceneBodyBundleResult {
  return {
    ...result,
    foreshadowRows: result.foreshadowRows.map(normalizeForeshadowRow),
  };
}

export async function saveSceneBodyBundle(
  payload: SaveSceneBodyBundlePayload,
): Promise<SaveSceneBodyBundleResult> {
  return normalizeBundleResult(
    await invoke<NativeSceneBodyBundleResult>("save_scene_body_bundle", {
      payload,
    }),
  );
}

/**
 * 本文の提案の適用。本文の bundle と提案の確定（accepted）を 1 つの transaction で書く。
 * 提案が未確定でない時と版の条件が合わない時は、何も書かずに拒まれる。
 */
export async function applyProseStageWithSceneBody(
  stagingId: string,
  body: SaveSceneBodyBundlePayload,
): Promise<SaveSceneBodyBundleResult> {
  return normalizeBundleResult(
    await invoke<NativeSceneBodyBundleResult>("agent_apply_prose_stage", {
      payload: { stagingId, body },
    }),
  );
}

export async function revertProseStageWithSceneBody(
  stagingId: string,
  body: SaveSceneBodyBundlePayload & { origin: "human"; baseVersion: number },
): Promise<SaveSceneBodyBundleResult> {
  return normalizeBundleResult(
    await invoke<NativeSceneBodyBundleResult>("agent_revert_prose_stage", {
      payload: { stagingId, body },
    }),
  );
}
