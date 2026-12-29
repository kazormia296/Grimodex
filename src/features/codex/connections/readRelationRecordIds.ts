import { invoke } from "@/lib/tauri";

export async function readRelationRecordIds(
  projectId: string,
): Promise<string[]> {
  const value: unknown = await invoke("codex_relation_extraction_record_ids", {
    projectId,
  });
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
    throw new TypeError(
      "Expected relation record IDs to be an array of strings",
    );
  }
  return value;
}
