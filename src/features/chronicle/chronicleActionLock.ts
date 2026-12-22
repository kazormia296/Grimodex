const activeProjects = new Set<string>();

/** All Chronicle surfaces acquire this before starting a write. */
export function tryAcquireChronicleAction(
  projectId: string,
): (() => void) | null {
  if (activeProjects.has(projectId)) return null;
  activeProjects.add(projectId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeProjects.delete(projectId);
  };
}
