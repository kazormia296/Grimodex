// 場面・ノートの文書の key の保存先。
import { isFileBackedNode } from "@/features/external-mount/externalRootStore";
import { useTreeStore } from "@/features/tree/treeStore";

/** EditorPane と同じく、外部の file に結び付けたものだけ "file"。 */
export function treeStorageOf(id: string): "database" | "file" {
  const node = useTreeStore.getState().nodes.find((n) => n.id === id);
  return isFileBackedNode(node?.sourceUri) ? "file" : "database";
}

export const treeDocumentKey = (id: string) => ({
  kind: "tree" as const,
  id,
  storage: treeStorageOf(id),
});
