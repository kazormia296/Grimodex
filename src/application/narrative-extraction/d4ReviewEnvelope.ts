import { buildNativeReconciliationEnvelope } from "./proposalRepository";
import type { ResolvedEvidenceAnchor } from "@/features/narrative-extraction/evidence/types";
import type { ReconciliationEnvelopeV1 } from "@/features/narrative-extraction/reconciler/types";
import type { NarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/types";

export interface D4ReviewEnvelopeInput {
  readonly runId: string;
  readonly taskId: string;
  readonly proposalSchemaId: string;
  readonly snapshot: NarrativeCorpusSnapshot;
  readonly anchors: readonly ResolvedEvidenceAnchor[];
}

export async function buildD4ReviewEnvelope(
  input: D4ReviewEnvelopeInput,
): Promise<ReconciliationEnvelopeV1> {
  // Rust の封筒検査（reconciliation_envelope.rs の required_string）と同じく、空の文字列だけを拒否する。
  if (input.proposalSchemaId === "") {
    throw new Error("D4 review envelope requires a proposal schema id");
  }
  const { snapshot, anchors } = input;
  const scenes = snapshot.documents.map((document) => ({
    document,
    basis: {
      sourceKind: "scene-body",
      sourceKey: `project:scene:${document.origin.nodeId}`,
      revisionToken: `v${document.origin.sourceVersion}@${document.origin.sourceUpdatedAt}`,
    },
  }));
  const byRef = new Map(scenes.map((scene) => [scene.document.ref, scene]));
  const evidenceSet = anchors.map((anchor) => {
    // Rust の foreshadow_evidence（narrative_d4.rs）と同じく、stub の根拠IDを通さない。
    if (anchor.id === "ev:stub") {
      throw new Error("D4 evidence must not use the stub placeholder id");
    }
    const scene = byRef.get(anchor.documentRef);
    // 本文が同じまま場面の版だけ変わった場合も artifactDigest で検出する。
    if (
      !scene ||
      anchor.snapshotDigest !== snapshot.digest ||
      anchor.contentDigest !== scene.document.contentDigest ||
      anchor.documentArtifactDigest !== scene.document.artifactDigest
    ) {
      throw new Error("D4 evidence does not match the snapshot revision");
    }
    const { start, end } = anchor.canonicalRange;
    const text = scene.document.canonical.text;
    // slice は負の値や本文外の値を黙って丸めるので、切り出しの前に整数の範囲を確かめる。
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      start >= end ||
      end > text.length
    ) {
      throw new Error("D4 evidence canonical range is invalid");
    }
    if (text.slice(start, end) !== anchor.quote) {
      throw new Error("D4 evidence quote does not match its canonical range");
    }
    return {
      evidenceRef: anchor.id,
      documentRef: anchor.documentRef,
      quote: anchor.quote,
      quoteDigest: anchor.quoteDigest,
      ...(text.slice(start, end).includes("\n")
        ? {}
        : { fromPos: start, toPos: end }),
      sourceKey: scene.basis.sourceKey,
      revisionToken: scene.basis.revisionToken,
    };
  });

  return buildNativeReconciliationEnvelope({
    runId: input.runId,
    taskId: input.taskId,
    proposalSchemaId: input.proposalSchemaId,
    sourceBasis: scenes.map((scene) => scene.basis),
    evidenceSet,
  });
}
