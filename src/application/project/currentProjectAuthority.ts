export const FALLBACK_PROJECT_ID = "default-project";

let currentProjectId: string | null = null;
let loadGeneration = 0;
let projectRevision = 0;
export const getProjectRevision = () => projectRevision;
export const getProjectLoadGeneration = () => loadGeneration;
export function advanceProjectLoadGeneration(): number {
  projectRevision++;
  return ++loadGeneration;
}

const projectChangeListeners = new Set<() => void>();

export function subscribeCurrentProjectChange(listener: () => void) {
  projectChangeListeners.add(listener);
  return () => projectChangeListeners.delete(listener);
}

/**
 * Publish the current Project identity independently from the Zustand UI
 * projection. Cross-feature services can capture authority without importing
 * the concrete Project store.
 */
export function publishCurrentProjectId(projectId: string | null): void {
  if (currentProjectId === projectId) return;
  projectRevision++;
  currentProjectId = projectId;
  for (const listener of projectChangeListeners) listener();
}

/** Current Project id for imperative application and feature services. */
export function getCurrentProjectId(): string {
  return currentProjectId ?? FALLBACK_PROJECT_ID;
}

/** Nullable identity for callers that must distinguish bootstrap from loaded. */
export function getLoadedProjectId(): string | null {
  return currentProjectId;
}
