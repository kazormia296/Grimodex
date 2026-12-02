import type { NapiBackendLike } from "../../shared/ipcContract.js";
import {
  DEFAULT_AUTHOR_MEMORY_SETTINGS,
  isAuthorMemorySettings,
  type AuthorMemorySettings,
} from "../../shared/authorMemorySettings.js";

/** Runtime preferences are resolved from the active workspace after the M turn is bound. */
export async function getAuthorMemorySettings(
  backend: Pick<NapiBackendLike, "authorMemorySettingsGet">,
  expectedWorkspacePath: string,
  projectId: string,
): Promise<AuthorMemorySettings> {
  try {
    const wire = await backend.authorMemorySettingsGet?.(
      expectedWorkspacePath,
      projectId,
    );
    if (wire) {
      const settings: unknown = JSON.parse(wire);
      if (isAuthorMemorySettings(settings)) return settings;
    }
  } catch {
    // A missing or replaced workspace cannot enable a memory feature.
  }
  return DEFAULT_AUTHOR_MEMORY_SETTINGS;
}
