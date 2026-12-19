import {
  readStructureHealthList,
  type StructureHealthListView,
} from "@/lib/structureHealth";

export async function readStructureHealthListPage(
  projectId: string,
  after?: string | null,
): Promise<StructureHealthListView> {
  return readStructureHealthList({ projectId, after });
}
