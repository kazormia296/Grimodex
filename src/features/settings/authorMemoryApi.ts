import { invoke } from "@/lib/tauri";
import type {
  AuthorMemorySettings,
  AuthorMemorySettingChange,
} from "@/../electron/shared/authorMemorySettings";
import type {
  BackgroundMemoryConsentStatus,
  BackgroundMemoryRole,
  BackgroundMemorySelection,
} from "@/../electron/shared/mastraBackgroundConsent";

interface AuthorMemoryScope {
  expectedWorkspacePath: string;
  projectId: string;
}

export function getAuthorMemorySettings(
  scope: AuthorMemoryScope,
): Promise<AuthorMemorySettings> {
  return invoke("author_memory_settings_get", { ...scope });
}

export function setAuthorMemorySetting(
  scope: AuthorMemoryScope,
  change: AuthorMemorySettingChange,
): Promise<AuthorMemorySettings> {
  return invoke("author_memory_setting_set", { ...scope, change });
}

export function getAuthorMemoryNote(
  scope: AuthorMemoryScope,
): Promise<string | null> {
  return invoke("author_memory_note_get", { ...scope });
}

export async function setAuthorMemoryNote(
  scope: AuthorMemoryScope,
  note: string | null,
): Promise<void> {
  await invoke("author_memory_note_set", { ...scope, note });
}

export async function clearThreadObservations(
  scope: AuthorMemoryScope,
  threadId: string,
): Promise<void> {
  await invoke("author_memory_observations_clear", { ...scope, threadId });
}

export function getBackgroundMemoryConsent(
  role: BackgroundMemoryRole,
  selection: BackgroundMemorySelection,
): Promise<BackgroundMemoryConsentStatus> {
  return invoke("mastra_memory_consent_status", { role, selection });
}

export function requestBackgroundMemoryConsent(
  role: BackgroundMemoryRole,
  selection: BackgroundMemorySelection,
): Promise<BackgroundMemoryConsentStatus> {
  return invoke("mastra_memory_consent_request", { role, selection });
}

export async function revokeBackgroundMemoryConsent(
  role: BackgroundMemoryRole,
): Promise<void> {
  await invoke("mastra_memory_consent_revoke", { role });
}
