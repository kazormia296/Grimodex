import type {
  CodexCarryoverBinding,
  CodexCarryoverJudgment,
  CodexCarryoverType,
} from "@/application/narrative-extraction/nativeApi";
import type {
  BindCodexEntityPayload,
  BindCodexEntityProposal,
} from "@/features/narrative-extraction/proposals/bindCodexEntityProposal";
import type { CodexStructureCatalogSnapshot } from "../codexStructureExtractionStore";
import {
  patchBindCodexEntityPayload,
  resolveBindCodexEntityPayload,
  type BindCodexEntityPayloadPatch,
} from "./reviewEditPayload";
import { hasSurfaceAlias } from "./surfaceAlias";

export function carryoverSurfaceKey(surface: string): string {
  return surface
    .trim()
    .normalize("NFC")
    .replace(/[A-Z]/g, (letter) =>
      String.fromCharCode(letter.charCodeAt(0) + 32),
    );
}

export interface CodexCarryoverAction {
  readonly proposalId: string;
  readonly judgment: CodexCarryoverJudgment;
  /** 版を足す時の中身。今の中身と同じなら null。 */
  readonly nextPayload: BindCodexEntityPayload | null;
  /** 新しく足す表記の別名がある。呼び手が今の Codex で確かめる。 */
  readonly addsSurfaceAlias: boolean;
  /** 写す決定。承認は写さない。 */
  readonly decision: "rejected" | "deferred" | "held" | null;
}

export interface CodexCarryoverPlan {
  readonly actions: readonly CodexCarryoverAction[];
  /**
   * 直前の解析にあった判断のうち、同じ提案が無いか中身が変わったため写さないものの数。
   * それより古い判断は、写せなくても数えない（解析のたびに同じ知らせを出さない）。
   */
  readonly skipped: number;
}

function bindingKey(binding: CodexCarryoverBinding): string {
  switch (binding.kind) {
    case "create-new":
      return binding.kind;
    case "bind-existing":
      return JSON.stringify([binding.kind, binding.entryId]);
    case "unresolved":
      return JSON.stringify([
        binding.kind,
        [...new Set(binding.entryIds)].sort(),
      ]);
  }
}

function typeKey(type: CodexCarryoverType): string {
  switch (type.status) {
    case "unresolved":
      return type.status;
    case "resolved":
      return JSON.stringify([type.status, type.slug]);
    case "ambiguous":
      return JSON.stringify([type.status, [...new Set(type.slugs)].sort()]);
  }
}

function judgmentKey({
  surface,
  binding,
  type,
}: CodexCarryoverJudgment["key"]): string {
  return JSON.stringify([
    carryoverSurfaceKey(surface),
    bindingKey(binding),
    typeKey(type),
  ]);
}

function catalogBinding(
  binding: BindCodexEntityPayload["binding"],
  entryIds: ReadonlyMap<string, string>,
): CodexCarryoverBinding | undefined {
  if (binding.kind === "create-new") return { kind: binding.kind };
  if (binding.kind === "bind-existing") {
    const entryId = entryIds.get(binding.entityRef);
    return entryId === undefined ? undefined : { kind: binding.kind, entryId };
  }
  const candidates = binding.candidates.map(({ ref }) => entryIds.get(ref));
  if (candidates.every((id) => id !== undefined)) {
    return { kind: binding.kind, entryIds: candidates };
  }
}

function catalogType(
  type: BindCodexEntityPayload["typeResolution"],
  typeSlugs: ReadonlyMap<string, string>,
): CodexCarryoverType | undefined {
  if (type.status === "unresolved") return type;
  if (type.status === "resolved") {
    const slug = typeSlugs.get(type.typeRef);
    return slug === undefined ? undefined : { status: type.status, slug };
  }
  const slugs = type.candidates.map((ref) => typeSlugs.get(ref));
  if (slugs.every((slug) => slug !== undefined)) {
    return { status: type.status, slugs };
  }
}

function applyEdits(
  proposal: BindCodexEntityProposal,
  { key, edits }: CodexCarryoverJudgment,
  catalog: CodexStructureCatalogSnapshot,
): BindCodexEntityPayload | null {
  let payload = proposal.payload;
  if (edits.binding && bindingKey(edits.binding) !== bindingKey(key.binding)) {
    if (
      payload.binding.kind !== "unresolved" ||
      edits.binding.kind === "unresolved"
    ) {
      return null;
    }
    if (edits.binding.kind === "create-new") {
      payload = resolveBindCodexEntityPayload(proposal, { kind: "create-new" });
    } else {
      const { entryId } = edits.binding;
      const entityRef = catalog.entities.find(
        ({ sourceKey }) => sourceKey === entryId,
      )?.ref;
      if (entityRef === undefined) return null;
      payload = resolveBindCodexEntityPayload(proposal, {
        kind: "bind-existing",
        entityRef,
      });
    }
  }

  const patch: {
    -readonly [K in keyof BindCodexEntityPayloadPatch]: BindCodexEntityPayloadPatch[K];
  } = {};
  const canonicalName = edits.canonicalName?.trim();
  if (canonicalName !== undefined && canonicalName !== payload.canonicalName) {
    patch.canonicalName = canonicalName;
  }
  if (edits.summary !== undefined) {
    const summary = edits.summary?.trim() || null;
    const binding = payload.binding;
    if (binding.kind === "create-new" && summary !== binding.entry.summary) {
      patch.summary = summary;
    } else if (binding.kind === "bind-existing" && summary !== null) {
      const current = binding.enrichment.summary;
      if (current.kind === "leave" || summary !== current.value)
        patch.summary = summary;
    }
  }
  if (edits.aliases !== undefined) {
    const current = payload.aliases.filter(
      ({ status }) => status === "explicit",
    );
    if (
      edits.aliases.length !== current.length ||
      edits.aliases.some((alias, index) => alias !== current[index]?.surface)
    ) {
      patch.aliases = edits.aliases;
    }
  }
  if (edits.type && typeKey(edits.type) !== typeKey(key.type)) {
    if (edits.type.status !== "resolved") return null;
    const { slug } = edits.type;
    const typeRef = catalog.types.find((type) => type.slug === slug)?.ref;
    if (typeRef === undefined) return null;
    patch.typeRef = typeRef;
  }

  if (Object.keys(patch).length > 0)
    payload = patchBindCodexEntityPayload(payload, patch);
  // 名前や明示の別名を直すと印の状態が変わるので、最後に合わせる。
  if (
    payload.binding.kind === "bind-existing" &&
    edits.addSurfaceAlias !== undefined &&
    hasSurfaceAlias(payload) !== edits.addSurfaceAlias
  ) {
    payload = patchBindCodexEntityPayload(payload, {
      addSurfaceAlias: edits.addSurfaceAlias,
    });
    if (hasSurfaceAlias(payload) !== edits.addSurfaceAlias) return null;
  }
  return payload;
}

export function planCodexCarryover({
  judgments,
  proposals,
  ruleProposalIds,
  catalog,
  countRunId,
}: {
  readonly judgments: readonly CodexCarryoverJudgment[];
  readonly proposals: readonly {
    readonly proposalId: string;
    readonly proposal: BindCodexEntityProposal;
  }[];
  /** 訂正の規則が当たった提案。何も写さない。 */
  readonly ruleProposalIds: ReadonlySet<string>;
  readonly catalog: CodexStructureCatalogSnapshot;
  /** 直前の解析の run。 */
  readonly countRunId: string | null;
}): CodexCarryoverPlan {
  const entryIds = new Map(
    catalog.entities.map(({ ref, sourceKey }) => [ref, sourceKey]),
  );
  const typeSlugs = new Map(catalog.types.map(({ ref, slug }) => [ref, slug]));
  const matches = new Map<string, (typeof proposals)[number] | null>();
  for (const row of proposals) {
    const { canonicalName, binding, typeResolution } = row.proposal.payload;
    const currentBinding = catalogBinding(binding, entryIds);
    const currentType = catalogType(typeResolution, typeSlugs);
    if (!currentBinding || !currentType) continue;
    const key = judgmentKey({
      surface: canonicalName,
      binding: currentBinding,
      type: currentType,
    });
    matches.set(key, matches.has(key) ? null : row);
  }

  const actions: CodexCarryoverAction[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  const skip = (judgment: CodexCarryoverJudgment) => {
    if (judgment.source.runId === countRunId) skipped++;
  };
  for (const judgment of judgments) {
    const { decision: previousDecision, edits } = judgment;
    const decision = previousDecision === "approved" ? null : previousDecision;
    if (decision === null && Object.keys(edits).length === 0) continue;

    const row = matches.get(judgmentKey(judgment.key));
    if (!row) {
      skip(judgment);
      continue;
    }
    const { proposalId, proposal } = row;
    if (seen.has(proposalId)) continue;
    seen.add(proposalId);
    if (ruleProposalIds.has(proposalId)) {
      skip(judgment);
      continue;
    }

    const payload = applyEdits(proposal, judgment, catalog);
    if (payload === null) {
      skip(judgment);
      continue;
    }
    const original = proposal.payload;
    const nextPayload = payload === original ? null : payload;
    if (nextPayload === null && decision === null) continue;
    const addsSurfaceAlias =
      nextPayload !== null &&
      hasSurfaceAlias(nextPayload) &&
      (!hasSurfaceAlias(original) ||
        nextPayload.canonicalName.trim() !== original.canonicalName.trim());
    actions.push({
      proposalId,
      judgment,
      nextPayload,
      addsSurfaceAlias,
      decision,
    });
  }
  return { actions, skipped };
}
