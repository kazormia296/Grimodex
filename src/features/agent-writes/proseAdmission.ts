import { useProjectStore } from "@/features/project/projectStore";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  createProseWaits,
  proseOwnerKey,
  type ProseOwner,
} from "./proseStagingStore";

export type { ProseOwner };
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
type ReadOverlap = { inputOverlap: boolean; possibleReadOverlap: boolean };

function contains(outer: ReadRange, inner: ReadRange): boolean {
  if (outer.kind === "project") return true;
  if (inner.kind === "project" || outer.sceneId !== inner.sceneId) return false;
  return (
    outer.kind === "scene" ||
    (inner.kind === "row" && outer.stagingId === inner.stagingId)
  );
}

function covers({ ranges, settled }: ReadCoverage, range: ReadRange): boolean {
  return (
    ranges.some((outer) => contains(outer, range)) &&
    !settled.some((outer) => contains(outer, range))
  );
}

type PublicationReads = {
  sequence: number;
  input: Map<string, number | null>;
  overlaps: Map<string, ReadOverlap>;
  unknown: Map<string, ReadCoverage>;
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

export function createProseAdmission(current = captureProseOwner) {
  const publications = new Map<string, PublicationReads>();
  const reads = new Map<ProseRead, ReadCoverage>();
  let readId = 0;
  function currentKey() {
    const owner = current();
    return owner && proseOwnerKey(owner);
  }
  const waits = createProseWaits(currentKey);
  function publicationFor(owner: ProseOwner) {
    const key = proseOwnerKey(owner);
    if (key !== currentKey()) return;
    let publication = publications.get(key);
    if (!publication) {
      publication = {
        sequence: 0,
        input: new Map(),
        overlaps: new Map(),
        unknown: new Map(),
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
    return proseOwnerKey(read.owner) === currentKey() && reads.delete(read);
  }
  function overlapsInput(
    publication: PublicationReads,
    read: ProseRead,
    sceneId: string,
  ) {
    const lastEnd = publication.input.get(sceneId);
    return lastEnd === null || (lastEnd !== undefined && lastEnd > read.start);
  }
  return {
    ...waits,
    nextSequence,
    setSceneInputActive(owner: ProseOwner, sceneId: string, active: boolean) {
      const publication = publicationFor(owner);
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
    narrowRead(read: ProseRead, ranges: readonly ReadRange[]) {
      const coverage = reads.get(read);
      if (
        !coverage ||
        proseOwnerKey(read.owner) !== currentKey() ||
        !ranges.every((range) => covers(coverage, range))
      )
        return false;
      if (ranges.length === 0) return endRead(read);
      coverage.ranges = ranges.map((range) => ({ ...range }));
      return true;
    },
    completeRead(read: ProseRead, range: ReadRange, rows: readonly ReadRow[]) {
      const coverage = reads.get(read);
      const publication = coverage && publicationFor(read.owner);
      if (!coverage || !publication || !covers(coverage, range)) return;
      const delivered = rows.map(({ sceneId, stagingId }) => ({
        kind: "row" as const,
        sceneId,
        stagingId,
      }));
      if (
        !delivered.every((row) => contains(range, row) && covers(coverage, row))
      )
        return;

      const otherReads = activeReads().filter((other) => other !== read);
      const admitted = delivered.map((row) => {
        const { sceneId, stagingId } = row;
        const key = JSON.stringify([sceneId, stagingId]);
        const previous = publication.overlaps.get(key);
        const inputOverlap =
          !!previous?.inputOverlap || overlapsInput(publication, read, sceneId);
        const possibleReadOverlap =
          !!previous?.possibleReadOverlap ||
          otherReads.some(
            (other) =>
              overlapsInput(publication, other, sceneId) &&
              covers(reads.get(other)!, row),
          );
        if (inputOverlap || possibleReadOverlap) {
          publication.overlaps.set(key, { inputOverlap, possibleReadOverlap });
        }
        return waits.admit(read.owner, sceneId, stagingId)!;
      });
      coverage.ranges = coverage.ranges.filter(
        (pending) => !contains(range, pending),
      );
      if (coverage.ranges.length === 0) endRead(read);
      else coverage.settled.push({ ...range });
      return admitted;
    },
    // Failure, deadline, and invalidation share the same terminal transition.
    failRead(read: ProseRead) {
      const coverage = reads.get(read);
      const publication = coverage && publicationFor(read.owner);
      if (!coverage || !publication) return false;
      const ranges: ReadRange[] = [];
      for (const [sceneId] of publication.input) {
        if (!overlapsInput(publication, read, sceneId)) continue;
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
        const unknown = { ranges, settled: coverage.settled };
        publication.unknown.set(JSON.stringify(unknown), unknown);
      }
      return endRead(read);
    },
    readMarks(owner: ProseOwner, sceneId: string, stagingId: string) {
      const key = proseOwnerKey(owner);
      const publication =
        key === currentKey() ? publications.get(key) : undefined;
      const overlap = publication?.overlaps.get(
        JSON.stringify([sceneId, stagingId]),
      );
      const row = { kind: "row", sceneId, stagingId } as const;
      return {
        inputOverlap: overlap?.inputOverlap ?? false,
        possibleReadOverlap: overlap?.possibleReadOverlap ?? false,
        readUnknown:
          publication !== undefined &&
          [...publication.unknown.values()].some((coverage) =>
            covers(coverage, row),
          ),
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
      waits.discardStale();
    },
  };
}
