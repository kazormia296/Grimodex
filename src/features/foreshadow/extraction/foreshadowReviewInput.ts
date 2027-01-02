import type { RawEvidenceReference } from "@/features/narrative-extraction/evidence/types";
import type { ForeshadowPayoffSignalKind } from "@/features/narrative-extraction/ir/inferences/foreshadowPayoffSignal";
import type { ForeshadowSetupSignalKind } from "@/features/narrative-extraction/ir/inferences/foreshadowSetupSignal";
import type { SetupPayoffBridgeKind } from "@/features/narrative-extraction/ir/inferences/setupPayoffSupportEdge";
import { extractJsonObject } from "@/prompts/shared/jsonContract";

const setupKinds: readonly ForeshadowSetupSignalKind[] = [
  "causal-seed",
  "prophetic-hint",
  "object-plant",
  "character-trait",
  "atmospheric-motif",
  "dialogue-echo",
  "other",
];
const payoffKinds: readonly ForeshadowPayoffSignalKind[] = [
  "causal-unlock",
  "character-reveal",
  "object-return",
  "motif-resolution",
  "thematic-payoff",
  "dialogue-echo",
  "other",
];
const bridgeKinds: readonly SetupPayoffBridgeKind[] = [
  "direct-echo",
  "causal-unlock",
  "character-reveal",
  "object-return",
  "motif-resolution",
  "thematic-payoff",
  "other",
];

const materialities = ["major", "moderate", "minor"] as const;

interface ReviewSignal {
  readonly sceneId: string;
  readonly explanation: string;
  readonly citations: readonly RawEvidenceReference[];
  readonly materiality?: (typeof materialities)[number];
}

export interface ForeshadowReviewSetup extends ReviewSignal {
  readonly signalKind?: ForeshadowSetupSignalKind;
}
export interface ForeshadowReviewPayoff extends ReviewSignal {
  readonly signalKind?: ForeshadowPayoffSignalKind;
}
export interface ForeshadowReviewLink {
  readonly setupIndex: number;
  readonly payoffIndex: number;
  readonly bridgeKind?: SetupPayoffBridgeKind;
}
export interface ForeshadowReviewCandidate {
  readonly title: string;
  readonly intent: string;
  readonly rationale: string;
  readonly centralConcern: string;
  readonly existingForeshadowId?: string;
  readonly entryIds: readonly string[];
  readonly removedEntryIdCount: number;
  readonly setups: readonly ForeshadowReviewSetup[];
  readonly payoffs: readonly ForeshadowReviewPayoff[];
  readonly links: readonly ForeshadowReviewLink[];
}
export type ForeshadowReviewDropReason =
  | "invalid-candidate"
  | "unknown-existing-foreshadow"
  | "candidate-without-setup-or-payoff"
  | "placeholder-evidence"
  | "unknown-source"
  | "mixed-scene"
  | "no-evidence"
  | "invalid-quote"
  | "invalid-link"
  | "same-scene-only"
  | "duplicate-child"
  | "ambiguous-quote"
  | "insufficient-detail";
export interface ForeshadowReviewDrop {
  readonly index: number;
  readonly reason: ForeshadowReviewDropReason;
  readonly sceneId?: string;
}
export type ForeshadowReviewParseResult =
  | {
      ok: true;
      outcome: "no-candidates" | "all-dropped" | "accepted";
      candidates: readonly ForeshadowReviewCandidate[];
      dropped: readonly ForeshadowReviewDrop[];
    }
  | { ok: false; reason: "invalid-json" | "invalid-shape" };

interface Known {
  readonly sources: ReadonlyMap<string, string>;
  readonly existingForeshadowIds: ReadonlySet<string>;
  readonly entryIds: ReadonlySet<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

interface RawSignal {
  explanation: string;
  signalKind?: unknown;
  materiality?: unknown;
  citations: {
    sourceRef: string;
    quote?: unknown;
    prefix?: string;
    suffix?: string;
  }[];
}

function isSignal(value: unknown): value is RawSignal {
  return (
    isRecord(value) &&
    typeof value.explanation === "string" &&
    Array.isArray(value.citations) &&
    value.citations.every(
      (citation: unknown) =>
        isRecord(citation) &&
        typeof citation.sourceRef === "string" &&
        optionalString(citation.prefix) &&
        optionalString(citation.suffix),
    )
  );
}

function readSignals<Kind extends string>(
  signals: readonly RawSignal[],
  kinds: readonly Kind[],
  sources: Known["sources"],
) {
  const result: (ReviewSignal & { signalKind?: Kind })[] = [];
  for (const signal of signals) {
    const citations: RawEvidenceReference[] = [];
    for (const { sourceRef, quote, prefix, suffix } of signal.citations) {
      if (typeof quote !== "string" || quote === "") return null;
      citations.push({
        sourceRef,
        quote,
        ...(prefix !== undefined && { prefix }),
        ...(suffix !== undefined && { suffix }),
      });
    }
    const signalKind = kinds.find((kind) => kind === signal.signalKind);
    const materiality = materialities.find(
      (level) => level === signal.materiality,
    );
    result.push({
      sceneId: sources.get(citations[0].sourceRef)!,
      explanation: signal.explanation,
      citations,
      ...(signalKind && { signalKind }),
      ...(materiality && { materiality }),
    });
  }
  return result;
}

function readCandidate(
  value: unknown,
  known: Known,
): ForeshadowReviewCandidate | ForeshadowReviewDropReason {
  if (!isRecord(value)) return "invalid-candidate";
  const {
    title,
    intent,
    rationale,
    centralConcern,
    existingForeshadowId,
    entryIds = [],
  } = value;
  if (
    typeof title !== "string" ||
    typeof intent !== "string" ||
    typeof rationale !== "string" ||
    typeof centralConcern !== "string" ||
    !optionalString(existingForeshadowId) ||
    !Array.isArray(entryIds) ||
    !entryIds.every((id) => typeof id === "string") ||
    !Array.isArray(value.setups) ||
    !value.setups.every(isSignal) ||
    !Array.isArray(value.payoffs) ||
    !value.payoffs.every(isSignal) ||
    !Array.isArray(value.links)
  )
    return "invalid-candidate";

  const links: ForeshadowReviewLink[] = [];
  for (const link of value.links) {
    if (
      !isRecord(link) ||
      typeof link.setupIndex !== "number" ||
      typeof link.payoffIndex !== "number"
    ) {
      return "invalid-candidate";
    }
    const bridgeKind = bridgeKinds.find((kind) => kind === link.bridgeKind);
    links.push({
      setupIndex: link.setupIndex,
      payoffIndex: link.payoffIndex,
      ...(bridgeKind && { bridgeKind }),
    });
  }
  if (
    existingForeshadowId !== undefined &&
    !known.existingForeshadowIds.has(existingForeshadowId)
  ) {
    return "unknown-existing-foreshadow";
  }

  // 仕込みと回収を通して、出現順ではなく理由の優先順で判定する。
  const signals = [...value.setups, ...value.payoffs];
  if (!signals.length) return "candidate-without-setup-or-payoff";
  const citations = signals.flatMap((signal) => signal.citations);
  if (citations.some((c) => c.sourceRef === "ev:stub"))
    return "placeholder-evidence";
  if (citations.some((c) => !known.sources.has(c.sourceRef)))
    return "unknown-source";
  for (const signal of signals) {
    const scenes = new Set(
      signal.citations.map((c) => known.sources.get(c.sourceRef)),
    );
    if (scenes.size > 1) return "mixed-scene";
  }
  if (signals.some((signal) => !signal.citations.length)) return "no-evidence";
  const setups = readSignals(value.setups, setupKinds, known.sources);
  const payoffs = readSignals(value.payoffs, payoffKinds, known.sources);
  if (!setups || !payoffs) return "invalid-quote";

  const seen = new Set<string>();
  for (const { setupIndex, payoffIndex } of links) {
    const pair = `${setupIndex}:${payoffIndex}`;
    if (
      !Number.isInteger(setupIndex) ||
      setupIndex < 0 ||
      setupIndex >= setups.length ||
      !Number.isInteger(payoffIndex) ||
      payoffIndex < 0 ||
      payoffIndex >= payoffs.length ||
      seen.has(pair)
    )
      return "invalid-link";
    seen.add(pair);
  }
  const keptIds = entryIds.filter((id) => known.entryIds.has(id));
  return {
    title,
    intent,
    rationale,
    centralConcern,
    ...(existingForeshadowId !== undefined && { existingForeshadowId }),
    entryIds: keptIds,
    removedEntryIdCount: entryIds.length - keptIds.length,
    setups,
    payoffs,
    links,
  };
}

// 落とす前の引用からだけ場面を特定する。候補の番号や AI が書いた場面名は使わない。
function singleScene(value: unknown, sources: Known["sources"]) {
  if (
    !isRecord(value) ||
    !Array.isArray(value.setups) ||
    !Array.isArray(value.payoffs)
  )
    return;
  let sceneId: string | undefined;
  for (const signal of [...value.setups, ...value.payoffs]) {
    if (
      !isRecord(signal) ||
      !Array.isArray(signal.citations) ||
      !signal.citations.length
    )
      return;
    for (const citation of signal.citations) {
      if (!isRecord(citation) || typeof citation.sourceRef !== "string") return;
      const id = sources.get(citation.sourceRef);
      if (!id || (sceneId && id !== sceneId)) return;
      sceneId = id;
    }
  }
  return sceneId;
}

// 先頭の JSON の後ろに波括弧が続くなら、返事の中で本回答を一つに決められない。
function hasBraceAfter(text: string, json: string) {
  return text.slice(text.indexOf(json) + json.length).includes("{");
}

export function parseForeshadowReviewResponse(
  responseText: string,
  known: Known,
): ForeshadowReviewParseResult {
  const text = responseText.trim();
  const json = extractJsonObject(text);
  if (!json) return { ok: false, reason: "invalid-json" };
  let response: unknown;
  try {
    response = JSON.parse(json);
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  if (
    !isRecord(response) ||
    response.version !== "foreshadow-review-response@1" ||
    !Array.isArray(response.candidates)
  ) {
    return { ok: false, reason: "invalid-shape" };
  }
  // 見本の空の JSON が先にあっても、後ろに別の JSON があれば候補なしとはしない。
  if (!response.candidates.length && hasBraceAfter(text, json))
    return { ok: false, reason: "invalid-json" };
  const candidates: ForeshadowReviewCandidate[] = [];
  const dropped: ForeshadowReviewDrop[] = [];
  response.candidates.forEach((value: unknown, index) => {
    const result = readCandidate(value, known);
    if (typeof result === "string") {
      const sceneId = singleScene(value, known.sources);
      dropped.push({ index, reason: result, ...(sceneId && { sceneId }) });
    } else candidates.push(result);
  });
  return {
    ok: true,
    outcome: candidates.length
      ? "accepted"
      : dropped.length
        ? "all-dropped"
        : "no-candidates",
    candidates,
    dropped,
  };
}
