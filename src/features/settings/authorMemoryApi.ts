import { invoke } from "@/lib/tauri";
import type {
  AuthorMemorySettings,
  AuthorMemorySettingChange,
} from "@/../electron/shared/authorMemorySettings";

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
