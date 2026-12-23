/** Renderer-local identity of the database currently bound to this window. */
export interface WorkspaceIdentity {
  path: string;
  openRevision: number;
}

let currentIdentity: WorkspaceIdentity | null = null;
let bindingRevision = 0;
export const getWorkspaceBindingRevision = () => bindingRevision;
const listeners = new Set<(identity: WorkspaceIdentity | null) => void>();

export function setCurrentWorkspaceIdentity(
  identity: WorkspaceIdentity | null,
): void {
  if (identity ? !isCurrentWorkspaceIdentity(identity) : currentIdentity)
    bindingRevision++;
  currentIdentity = identity ? { ...identity } : null;
  const published = getCurrentWorkspaceIdentity();
  for (const listener of [...listeners]) listener(published);
}

export function getCurrentWorkspaceIdentity(): WorkspaceIdentity | null {
  return currentIdentity ? { ...currentIdentity } : null;
}

export function isCurrentWorkspaceIdentity(
  identity: WorkspaceIdentity,
): boolean {
  return (
    currentIdentity?.path === identity.path &&
    currentIdentity.openRevision === identity.openRevision
  );
}

/**
 * 押した時の作業場（無ければ null）と、いまの作業場が同じか。
 * 作品の ID が同じでも、path か開き直しの番号が替わっていれば違う。
 */
export function isSameWorkspaceIdentity(
  identity: WorkspaceIdentity | null,
): boolean {
  return identity
    ? isCurrentWorkspaceIdentity(identity)
    : currentIdentity === null;
}

export function subscribeCurrentWorkspaceIdentity(
  listener: (identity: WorkspaceIdentity | null) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
