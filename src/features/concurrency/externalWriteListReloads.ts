import { getExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";

/** 一覧を読み直すだけの domain。 */
export async function reloadExternalLists(
  domains: ReadonlySet<string>,
  projectId: string,
  isAuthoritative: () => boolean,
): Promise<void> {
  const projectors = getExternalWriteProjectors();
  if (domains.has("labels")) {
    if (!isAuthoritative()) return;
    await projectors.reloadLabels(projectId);
  }
  // 作品の行（AI 使用方針など）。ほかの窓の保存を読み直す。
  if (domains.has("project")) {
    if (!isAuthoritative()) return;
    await projectors.reloadProjects();
  }
}
