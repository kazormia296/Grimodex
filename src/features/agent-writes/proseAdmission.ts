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
  const clocks = new Map<string, number>();
  const reads = new Set<ProseRead>();
  let readId = 0;
  function currentKey() {
    const owner = current();
    return owner && proseOwnerKey(owner);
  }
  const waits = createProseWaits(currentKey);
  function nextSequence(owner: ProseOwner) {
    const key = proseOwnerKey(owner);
    if (key !== currentKey()) return;
    const next = (clocks.get(key) ?? 0) + 1;
    clocks.set(key, next);
    return next;
  }
  return {
    ...waits,
    nextSequence,
    beginRead(owner: ProseOwner, range: ReadRange) {
      const start = nextSequence(owner);
      if (start === undefined) return;
      const read: ProseRead = {
        owner: { ...owner },
        readId: ++readId,
        start,
        range: { ...range },
      };
      reads.add(read);
      return read;
    },
    reads() {
      const key = currentKey();
      return [...reads].filter((read) => proseOwnerKey(read.owner) === key);
    },
    endRead: (read: ProseRead) => reads.delete(read),
    discardStale() {
      const key = currentKey();
      // A temporary Workspace unbind can still restore the original publication.
      if (key === null) return;
      for (const id of clocks.keys()) if (id !== key) clocks.delete(id);
      for (const read of reads) {
        if (proseOwnerKey(read.owner) !== key) reads.delete(read);
      }
      waits.discardStale();
    },
  };
}
