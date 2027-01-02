import { useProjectStore } from "@/features/project/projectStore";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  createProseWaits,
  proseOwnerKey,
  type ProseOwner,
  type ProseWait,
} from "./proseStagingStore";

export type { ProseOwner };
export type ProseSource = Readonly<{
  sourceSurface?: string;
  sourceSessionId?: string | null;
}>;
export type ProseCreation = Readonly<{
  owner: ProseOwner;
  sceneId: string;
  sessionId: string;
  start: number;
}>;
export type AutoFacts = Readonly<{
  enabled: boolean;
  appliable: boolean;
  deferred: boolean;
  stale: boolean;
  sourceAllowsAuto: boolean;
}>;
export type ProseDecision = "wait" | "running" | "read" | "manual" | "auto";
export type AutoClaim = Readonly<{ wait: ProseWait }>;

type ReadRange =
  | { kind: "project" }
  | { kind: "scene"; sceneId: string }
  | { kind: "row"; sceneId: string; stagingId: string };
type ProseRead = Readonly<{
  owner: ProseOwner;
  readId: number;
  start: number;
  range: Readonly<ReadRange>;
}>;
type ReadRow = { sceneId: string; stagingId: string };
type ReadCoverage = { ranges: readonly ReadRange[]; settled: ReadRange[] };
type AdmittedRow = {
  admitted: number;
  wait: ProseWait | undefined;
  checked?: { wait: ProseWait; sequence: number };
  claim?: AutoClaim;
  manual?: boolean;
  unapplied?: boolean;
  inputOverlap?: boolean;
  possibleReadOverlap?: boolean;
};

function rowKey({ sceneId, stagingId }: ReadRow) {
  return JSON.stringify([sceneId, stagingId]);
}

function isCreatedRow(result: unknown, sceneId: string): result is ReadRow {
  return (
    typeof result === "object" &&
    result !== null &&
    "sceneId" in result &&
    result.sceneId === sceneId &&
    "stagingId" in result &&
    typeof result.stagingId === "string" &&
    result.stagingId.length > 0 &&
    "status" in result &&
    result.status === "proposed"
  );
}

function contains(outer: ReadRange, inner: ReadRange): boolean {
  if (outer.kind === "project") return true;
  if (inner.kind === "project" || outer.sceneId !== inner.sceneId) return false;
  return (
    outer.kind === "scene" ||
    (inner.kind === "row" && outer.stagingId === inner.stagingId)
  );
}

function inScope({ ranges }: ReadCoverage, range: ReadRange): boolean {
  return ranges.some((outer) => contains(outer, range));
}

function isSettled({ settled }: ReadCoverage, range: ReadRange): boolean {
  return settled.some((outer) => contains(outer, range));
}

function covers(coverage: ReadCoverage, range: ReadRange): boolean {
  return inScope(coverage, range) && !isSettled(coverage, range);
}

type PublicationReads = {
  sequence: number;
  input: Map<string, number | null>;
  rows: Map<string, AdmittedRow>;
  finished: Map<string, number>;
  pendingRelease: ProseWait[];
  unknown: Map<string, ReadCoverage>;
  unknownCreations: Set<string>;
};

export function captureProseOwner(): ProseOwner | null {
  const workspace = getCurrentWorkspaceIdentity();
  const { currentProjectId, projectPublication } = useProjectStore.getState();
  if (
    !workspace ||
    !currentProjectId ||
    projectPublication.projectId !== currentProjectId
  ) {
    return null;
  }
  return {
    ...workspace,
    projectId: currentProjectId,
    publication: projectPublication.revision,
  };
}

/**
 * Call an admission API such as `discardStale()` once per confirmed publication,
 * or call `setSceneInputActive(owner, sceneId, true)` again for active scenes after rebinding.
 * During unbind, eligibility is limited to the last publication observed by admission.
 * On permanent `null`, the caller disposes of state by ending the admission instance's lifetime.
 */
export function createProseAdmission(current = captureProseOwner) {
  const publications = new Map<string, PublicationReads>();
  const reads = new Map<ProseRead, ReadCoverage>();
  const creations = new Set<ProseCreation>();
  let readId = 0;
  // While unbound, only the last publication observed by admission is eligible.
  let lastBoundKey: string | null = null;
  function currentKey() {
    const owner = current();
    if (!owner) return null;
    lastBoundKey = proseOwnerKey(owner);
    return lastBoundKey;
  }
  const waits = createProseWaits(currentKey);
  // An unbound finish can release its wait only after the same publication binds.
  function resume() {
    const key = currentKey();
    const publication = key && publications.get(key);
    if (publication && publication.pendingRelease.length) {
      for (const wait of publication.pendingRelease) waits.release(wait);
      publication.pendingRelease.length = 0;
    }
    return key;
  }
  function publicationFor(
    owner: ProseOwner,
    allowUnbound = false,
    boundKey = resume(),
  ) {
    const key = proseOwnerKey(owner);
    if (key !== (boundKey ?? (allowUnbound ? lastBoundKey : null))) return;
    let publication = publications.get(key);
    if (!publication) {
      publication = {
        sequence: 0,
        input: new Map(),
        rows: new Map(),
        finished: new Map(),
        pendingRelease: [],
        unknown: new Map(),
        unknownCreations: new Set(),
      };
      publications.set(key, publication);
    }
    return publication;
  }
  function nextSequence(owner: ProseOwner) {
    const publication = publicationFor(owner);
    if (publication) return ++publication.sequence;
  }
  function activeReads() {
    const key = currentKey();
    return [...reads.keys()].filter(
      (read) => proseOwnerKey(read.owner) === key,
    );
  }
  function endRead(read: ProseRead) {
    return (
      reads.has(read) &&
      !!publicationFor(read.owner, true) &&
      reads.delete(read)
    );
  }
  function overlapsInput(
    publication: PublicationReads,
    start: number,
    sceneId: string,
  ) {
    const lastEnd = publication.input.get(sceneId);
    return lastEnd === null || (lastEnd !== undefined && lastEnd > start);
  }

  function recordReadUnknown(
    publication: PublicationReads,
    read: ProseRead,
    coverage: ReadCoverage,
  ) {
    const ranges: ReadRange[] = [];
    for (const [sceneId] of publication.input) {
      if (!overlapsInput(publication, read.start, sceneId)) continue;
      const scene = { kind: "scene", sceneId } as const;
      if (covers(coverage, scene)) ranges.push(scene);
      else {
        ranges.push(
          ...coverage.ranges.filter(
            (range) => contains(scene, range) && covers(coverage, range),
          ),
        );
      }
    }
    if (ranges.length > 0) {
      const unknown = {
        ranges: ranges.map((range) => ({ ...range })),
        settled: coverage.settled.map((range) => ({ ...range })),
      };
      publication.unknown.set(JSON.stringify(unknown), unknown);
    }
  }

  // Failure, deadline, and invalidation share the same terminal transition.
  function failRead(read: ProseRead) {
    const coverage = reads.get(read);
    const publication = coverage && publicationFor(read.owner, true);
    if (!coverage || !publication) return false;
    recordReadUnknown(publication, read, coverage);
    return endRead(read);
  }

  function settleRead(
    read: ProseRead,
    coverage: ReadCoverage,
    range: ReadRange,
  ) {
    coverage.settled.push({ ...range });
    if (coverage.ranges.every((pending) => isSettled(coverage, pending)))
      endRead(read);
  }

  function markPendingReads(
    publication: PublicationReads,
    row: AdmittedRow,
    { sceneId, stagingId }: ReadRow,
    source?: ProseRead,
  ) {
    if (row.possibleReadOverlap) return;
    for (const [read, coverage] of reads) {
      if (
        read !== source &&
        publications.get(proseOwnerKey(read.owner)) === publication &&
        overlapsInput(publication, read.start, sceneId) &&
        covers(coverage, { kind: "row", sceneId, stagingId })
      ) {
        row.possibleReadOverlap = true;
        return;
      }
    }
  }
  function readUnknown(
    publication: PublicationReads,
    { sceneId, stagingId }: ReadRow,
  ) {
    const range = { kind: "row", sceneId, stagingId } as const;
    for (const coverage of publication.unknown.values()) {
      if (covers(coverage, range)) return true;
    }
    return false;
  }
  function admitRow(
    publication: PublicationReads,
    owner: ProseOwner,
    { sceneId, stagingId }: ReadRow,
    source?: ProseRead,
  ) {
    const wait = waits.admit(owner, sceneId, stagingId);
    if (!wait) return;
    const key = rowKey(wait);
    let row = publication.rows.get(key);
    if (!row) {
      row = { admitted: publication.sequence, wait };
      publication.rows.set(key, row);
    }
    row.wait = wait;
    if (source && overlapsInput(publication, source.start, sceneId))
      row.inputOverlap = true;
    markPendingReads(publication, row, wait, source);
    return wait;
  }
  function update(wait: ProseWait, change: Parameters<typeof waits.update>[1]) {
    const publication = publicationFor(wait.owner);
    const row = publication?.rows.get(rowKey(wait));
    if (!publication || !row) return;
    const next = waits.update(wait, change);
    if (!next) return;
    row.wait = next;
    if (change === "checked")
      row.checked = { wait: next, sequence: publication.sequence };
    return next;
  }
  function hasOverlap(
    publication: PublicationReads,
    row: AdmittedRow,
    wait: ProseWait,
  ) {
    markPendingReads(publication, row, wait);
    return (
      overlapsInput(publication, row.admitted, wait.sceneId) ||
      row.inputOverlap ||
      row.possibleReadOverlap ||
      readUnknown(publication, wait)
    );
  }
  function decision(
    publication: PublicationReads | undefined,
    wait: ProseWait,
    facts: AutoFacts,
    claim?: AutoClaim,
  ): ProseDecision | undefined {
    const row = publication?.rows.get(rowKey(wait));
    if (
      !publication ||
      !row?.wait ||
      row.wait.attempt !== wait.attempt ||
      row.wait.display !== wait.display
    )
      return;
    if (claim && row.claim !== claim) return;
    if (row.claim && !claim) return "running";
    const overlap = hasOverlap(publication, row, wait);
    if (publication.input.get(wait.sceneId) === null) return "wait";
    if (
      !overlap &&
      !row.manual &&
      !row.unapplied &&
      facts.enabled &&
      facts.appliable &&
      facts.sourceAllowsAuto &&
      !facts.deferred &&
      !facts.stale
    )
      return "auto";
    // Only the wait returned by the latest check carries that check's sequence.
    return row.checked?.wait === row.wait &&
      !overlapsInput(publication, row.checked.sequence, wait.sceneId)
      ? "manual"
      : "read";
  }
  function finish(owner: ProseOwner, sceneId: string, stagingId: string) {
    const publication = publicationFor(owner, true);
    if (!publication) return false;
    const key = rowKey({ sceneId, stagingId });
    const wait = publication.rows.get(key)?.wait;
    if (wait && !waits.release(wait)) publication.pendingRelease.push(wait);
    publication.rows.delete(key);
    publication.finished.set(key, publication.sequence);
    return true;
  }

  function endUnknownCreation(
    creation: ProseCreation,
    publication: PublicationReads | undefined,
  ) {
    publication?.unknownCreations.add(
      JSON.stringify([creation.sceneId, creation.sessionId]),
    );
    creations.delete(creation);
    return !!publication;
  }

  return {
    admit(owner: ProseOwner, sceneId: string, stagingId: string) {
      const publication = publicationFor(owner);
      if (publication)
        return admitRow(publication, owner, { sceneId, stagingId });
    },
    beginCreation(
      owner: ProseOwner,
      sceneId: string,
      sessionId: string,
    ): ProseCreation | undefined {
      const start = nextSequence(owner);
      if (start === undefined) return;
      const creation = { owner: { ...owner }, sceneId, sessionId, start };
      creations.add(creation);
      return creation;
    },
    completeCreation(
      creation: ProseCreation,
      result: unknown,
    ): ProseWait | undefined {
      if (!creations.has(creation)) return;
      const { owner, sceneId, start } = creation;
      const boundKey = resume();
      const publication = publicationFor(owner, true, boundKey);
      if (!publication || boundKey === null || !isCreatedRow(result, sceneId)) {
        endUnknownCreation(creation, publication);
        return;
      }
      const key = rowKey(result);
      let wait;
      if (start > (publication.finished.get(key) ?? 0)) {
        wait = admitRow(publication, owner, result);
        if (wait) {
          const row = publication.rows.get(key)!;
          if (overlapsInput(publication, start, sceneId))
            row.inputOverlap = true;
          row.manual = true;
        }
      }
      creations.delete(creation);
      return wait;
    },
    failCreation(creation: ProseCreation) {
      if (!creations.has(creation)) return false;
      return endUnknownCreation(creation, publicationFor(creation.owner, true));
    },
    unresolvedCreations: () => creations.size,
    /** 記録された出所で自動の候補を絞るだけで、権限の確認には使わない。 */
    sourceAllowsAuto(owner: ProseOwner, sceneId: string, source: ProseSource) {
      const publication = publicationFor(owner);
      const { sourceSurface, sourceSessionId } = source;
      return (
        !!publication &&
        sourceSurface === "mcp" &&
        typeof sourceSessionId === "string" &&
        sourceSessionId.length > 0 &&
        !publication.unknownCreations.has(
          JSON.stringify([sceneId, sourceSessionId]),
        )
      );
    },
    keepManual(owner: ProseOwner, sceneId: string, stagingId: string) {
      const row = publicationFor(owner, true)?.rows.get(
        rowKey({ sceneId, stagingId }),
      );
      if (!row) return false;
      row.manual = true;
      return true;
    },
    update,
    release(wait: ProseWait) {
      const row = publicationFor(wait.owner)?.rows.get(rowKey(wait));
      if (!row || !waits.release(wait)) return false;
      row.wait = undefined;
      return true;
    },
    select(eligible: (row: ProseWait) => boolean) {
      resume();
      return waits.select(eligible);
    },
    /** Do not call when any fact (including deferral) could not be read. */
    decide(wait: ProseWait, facts: AutoFacts) {
      return decision(publicationFor(wait.owner), wait, facts);
    },
    claimAuto(wait: ProseWait, facts: AutoFacts): AutoClaim | undefined {
      const publication = publicationFor(wait.owner);
      if (!publication || decision(publication, wait, facts) !== "auto") return;
      const next = update(wait, "newAttempt");
      if (!next) return;
      const claim = { wait: next };
      publication.rows.get(rowKey(wait))!.claim = claim;
      return claim;
    },
    recheckAuto(claim: AutoClaim, facts: AutoFacts) {
      return (
        decision(publicationFor(claim.wait.owner), claim.wait, facts, claim) ===
        "auto"
      );
    },
    settleAuto(
      claim: AutoClaim,
      outcome: "finished" | "unapplied" | "released",
    ) {
      const { wait } = claim;
      const publication = publicationFor(wait.owner, true);
      const row = publication?.rows.get(rowKey(wait));
      if (!publication || row?.claim !== claim) return false;
      const overlap = hasOverlap(publication, row, wait);
      if (outcome === "finished")
        return finish(wait.owner, wait.sceneId, wait.stagingId);
      row.claim = undefined;
      if (outcome === "unapplied" && !overlap && !row.manual)
        row.unapplied = true;
      return true;
    },
    finish,
    decisionMarks(owner: ProseOwner, sceneId: string, stagingId: string) {
      const publication = publicationFor(owner);
      const row = publication?.rows.get(rowKey({ sceneId, stagingId }));
      return {
        inputSinceAdmission:
          !!publication &&
          !!row &&
          overlapsInput(publication, row.admitted, sceneId),
        unapplied: !!row?.unapplied,
      };
    },
    nextSequence,
    setSceneInputActive(owner: ProseOwner, sceneId: string, active: boolean) {
      const publication = publicationFor(owner, true);
      if (!publication || (publication.input.get(sceneId) === null) === active)
        return;
      const sequence = ++publication.sequence;
      publication.input.set(sceneId, active ? null : sequence);
    },
    beginRead(owner: ProseOwner, range: ReadRange) {
      const start = nextSequence(owner);
      if (start === undefined) return;
      const read: ProseRead = {
        owner: { ...owner },
        readId: ++readId,
        start,
        range: { ...range },
      };
      reads.set(read, { ranges: [read.range], settled: [] });
      return read;
    },
    reads: activeReads,
    unresolvedReads: () => reads.size,
    endRead,
    failRead,
    narrowRead(read: ProseRead, ranges: readonly ReadRange[]) {
      if (ranges.length === 0) return endRead(read);
      const coverage = reads.get(read);
      if (
        !coverage ||
        !publicationFor(read.owner, true) ||
        !ranges.every((range) => inScope(coverage, range))
      )
        return false;
      coverage.ranges = ranges.map((range) => ({ ...range }));
      if (ranges.every((range) => isSettled(coverage, range)))
        return endRead(read);
      return true;
    },
    /**
     * Returns admitted rows while bound. `undefined` indicates rejection or
     * settlement of the response range during unbind, with no rows admitted.
     * During unbind, `reads()` returns `[]`. The caller must reread the range after rebinding.
     */
    completeRead(read: ProseRead, range: ReadRange, rows: readonly ReadRow[]) {
      const boundKey = resume();
      const coverage = reads.get(read);
      if (!coverage || !covers(coverage, range)) return;
      const delivered = rows.map(({ sceneId, stagingId }) => ({
        kind: "row" as const,
        sceneId,
        stagingId,
      }));
      if (!delivered.every((row) => contains(range, row))) return;
      const publication = publicationFor(read.owner, true, boundKey);
      if (!publication) return;
      if (boundKey === null) {
        recordReadUnknown(publication, read, {
          ranges: [range],
          settled: coverage.settled,
        });
        settleRead(read, coverage, range);
        return;
      }

      const admitted = delivered
        .filter(
          (row) =>
            covers(coverage, row) &&
            read.start > (publication.finished.get(rowKey(row)) ?? 0),
        )
        .map((row) => admitRow(publication, read.owner, row, read)!);
      settleRead(read, coverage, range);
      return admitted;
    },
    readMarks(owner: ProseOwner, sceneId: string, stagingId: string) {
      const key = proseOwnerKey(owner);
      const publication =
        key === currentKey() ? publications.get(key) : undefined;
      const row = { sceneId, stagingId };
      const overlap = publication?.rows.get(rowKey(row));
      return {
        inputOverlap: overlap?.inputOverlap ?? false,
        possibleReadOverlap: overlap?.possibleReadOverlap ?? false,
        readUnknown: !!publication && readUnknown(publication, row),
      };
    },
    discardStale() {
      const key = currentKey();
      // A temporary Workspace unbind can still restore the original publication.
      if (key === null) return;
      for (const id of publications.keys())
        if (id !== key) publications.delete(id);
      for (const read of reads.keys()) {
        if (proseOwnerKey(read.owner) !== key) reads.delete(read);
      }
      for (const creation of creations) {
        if (proseOwnerKey(creation.owner) !== key) creations.delete(creation);
      }
      waits.discardStale();
    },
  };
}

export const PROSE_ADMISSION_ENABLED: boolean = false;

let shared: ReturnType<typeof createProseAdmission> | undefined;

export function getProseAdmission(): ReturnType<typeof createProseAdmission> {
  return (shared ??= createProseAdmission());
}

export function _resetProseAdmissionForTests(): void {
  shared = undefined;
}
