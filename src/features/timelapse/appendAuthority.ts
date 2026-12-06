import { invoke } from "@/lib/tauri";

export async function captureAppendAuthority(
  workspacePath: string,
): Promise<string> {
  const binding = await invoke<{ authorityInstanceId: string }>(
    "narrative_extraction_capture_workspace_binding",
    { expectedWorkspacePath: workspacePath },
  );
  return binding.authorityInstanceId;
}
