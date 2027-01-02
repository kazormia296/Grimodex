import { invoke } from "@/lib/tauri";
import type { ScanResult } from "./types";
import { useExternalRootStore } from "./externalRootStore";
import { parseSourceUri } from "./sourceUri";

export function hasRegisteredSourceRoot(sourceUri: string): boolean {
  const rootId = parseSourceUri(sourceUri)?.rootId;
  return useExternalRootStore
    .getState()
    .roots.some((root) => root.id === rootId);
}

export async function registerMount(
  rootId: string,
  path: string,
  label: string,
): Promise<ScanResult> {
  return invoke<ScanResult>("external_mount_register", { rootId, path, label });
}

export async function unregisterMount(rootId: string): Promise<void> {
  return invoke("external_mount_unregister", { rootId });
}

export async function readExternalFile(
  rootId: string,
  relPath: string,
): Promise<string> {
  return invoke<string>("external_mount_read_file", { rootId, relPath });
}

/** 書いた file の mtime を、走査と同じ形で返す。 */
export async function writeExternalFile(
  rootId: string,
  relPath: string,
  content: string,
  expectedContent?: string,
): Promise<string> {
  return invoke<string>("external_mount_write_file", {
    rootId,
    relPath,
    content,
    ...(expectedContent !== undefined && { expectedContent }),
  });
}

export async function getExternalFileMtime(
  rootId: string,
  relPath: string,
): Promise<string> {
  return invoke<string>("external_mount_file_mtime", { rootId, relPath });
}

export async function scanMount(rootId: string): Promise<ScanResult> {
  return invoke<ScanResult>("external_mount_scan", { rootId });
}
