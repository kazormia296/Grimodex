import { resolveEvidenceReference } from "@/features/narrative-extraction/evidence/resolveEvidence";
import type {
  EvidenceResolutionContext,
  InvalidEvidenceReason,
  RawEvidenceReference,
  ResolvedEvidenceAnchor,
} from "@/features/narrative-extraction/evidence/types";

type CitationFailure =
  | { index: number; status: "not-found" | "ambiguous" }
  | { index: number; status: "invalid"; reason: InvalidEvidenceReason };

type CitationResult =
  | { ok: true; anchors: ResolvedEvidenceAnchor[] }
  | { ok: false; failures: CitationFailure[] };

/** 一つの候補の引用を順に解決し、全件成功した場合だけ根拠を返す。 */
export async function resolveD4Citations(
  citations: readonly RawEvidenceReference[],
  context: EvidenceResolutionContext,
): Promise<CitationResult> {
  const anchors: ResolvedEvidenceAnchor[] = [];
  const failures: CitationFailure[] = [];
  for (const [index, citation] of citations.entries()) {
    const result = await resolveEvidenceReference(citation, context);
    if (result.status === "resolved") {
      anchors.push(result.anchor);
    } else if (result.status === "invalid") {
      failures.push({ index, status: result.status, reason: result.reason });
    } else {
      failures.push({ index, status: result.status });
    }
  }
  if (anchors.length === 0 || failures.length > 0) {
    return { ok: false, failures };
  }
  return { ok: true, anchors };
}

/**
 * 同じ文書の範囲を半開区間 [start, end) とみなし、重なりでつながる塊の数を返す。
 * 重なる範囲は一箇所にまとめ、隣り合う（前の end = 次の start）範囲と離れた範囲は別とする。
 * 入力の順には依らない。
 */
function countEvidenceLocations(
  anchors: readonly ResolvedEvidenceAnchor[],
): number {
  const rangesByDocument = new Map<string, { start: number; end: number }[]>();
  for (const { documentRef, canonicalRange } of anchors) {
    const ranges = rangesByDocument.get(documentRef) ?? [];
    ranges.push(canonicalRange);
    rangesByDocument.set(documentRef, ranges);
  }

  let locations = 0;
  for (const ranges of rangesByDocument.values()) {
    ranges.sort((a, b) => a.start - b.start || a.end - b.end);
    // ここまでの塊の最大 end。次の開始がこれより前なら、塊と重なるので同じ塊に入る。
    let reachedEnd = -Infinity;
    for (const { start, end } of ranges) {
      if (start >= reachedEnd) locations += 1;
      reachedEnd = Math.max(reachedEnd, end);
    }
  }
  return locations;
}

export async function resolveD4Candidates<
  T extends { readonly citations: readonly RawEvidenceReference[] },
>(
  candidates: readonly T[],
  context: EvidenceResolutionContext,
  minEvidence = 1,
) {
  const accepted: { candidate: T; anchors: ResolvedEvidenceAnchor[] }[] = [];
  for (const candidate of candidates) {
    // AI の返事に由来するため、形の違う要素はその候補だけを落とす。
    if (!Array.isArray(candidate?.citations)) continue;
    const result = await resolveD4Citations(candidate.citations, context);
    if (!result.ok) continue;

    // 同じ文書で範囲が重なる引用は、別の Source View から引いても一箇所と数える。
    if (countEvidenceLocations(result.anchors) >= minEvidence) {
      accepted.push({ candidate, anchors: result.anchors });
    }
  }

  const status =
    candidates.length === 0
      ? "no-candidates"
      : accepted.length === 0
        ? "all-dropped"
        : "accepted";
  return {
    status,
    accepted,
    droppedCount: candidates.length - accepted.length,
  } as const;
}
