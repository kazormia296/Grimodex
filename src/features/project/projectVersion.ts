import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";

/**
 * 作品の行の版（`updated_at`）。保存のたびに必ず前へ進める。そのため、版が同じなら
 * 間に保存は無い。
 */
function versionTime(version: string): number {
  // DB の既定値は、時差を書かない UTC。
  const utc = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(version)
    ? version
    : `${version.replace(" ", "T")}Z`;
  return Date.parse(utc);
}

export function nextProjectVersion(current: string): string {
  const floor = versionTime(current) + 1 || 0;
  return new Date(Math.max(Date.now(), floor)).toISOString();
}

export function isNewerProjectVersion(version: string, than: string): boolean {
  return versionTime(version) > versionTime(than);
}

/** この窓の保存で版が進んだ順（作業場・作品・前の版 → 後の版）。 */
const ownSteps = new Map<string, string>();

/** 複製した作業場は作品の ID が同じなので、作業場も分ける。 */
function stepKey(projectId: string, version: string): string {
  const workspace = getCurrentWorkspaceIdentity();
  return [workspace?.path, workspace?.openRevision, projectId, version].join(
    "\u0000",
  );
}

export function noteOwnProjectWrite(
  projectId: string,
  before: string,
  after: string,
): void {
  // 前へ進んだ分だけを覚える。たどる道が輪にならない。
  if (!isNewerProjectVersion(after, before)) return;
  ownSteps.set(stepKey(projectId, before), after);
}

/** `seen` の版のままか、そこからこの窓の保存だけで `current` になったか。 */
export function isReachedByOwnWrites(
  projectId: string,
  seen: string,
  current: string,
): boolean {
  for (
    let version: string | undefined = seen;
    version !== undefined;
    version = ownSteps.get(stepKey(projectId, version))
  ) {
    if (version === current) return true;
  }
  return false;
}
