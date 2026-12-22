import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  DEFERRED_PROSE_KEY_PREFIX,
  getProjectSetting,
  setProjectSetting,
} from "@/features/settings/api";

export function deferredProseKey(stagingId: string): string {
  return `${DEFERRED_PROSE_KEY_PREFIX}${stagingId}`;
}

export function markProseDeferred(stagingId: string): Promise<void> {
  return setProjectSetting(
    getCurrentProjectId(),
    deferredProseKey(stagingId),
    "1",
  );
}

export async function isProseDeferred(
  projectId: string,
  stagingId: string,
): Promise<boolean> {
  return (
    (await getProjectSetting(projectId, deferredProseKey(stagingId))) !== null
  );
}
