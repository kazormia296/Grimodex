import type { TreeNodeData } from "@/features/tree/treeStore";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import { getDescendantScenesInOrder } from "@/features/tree/treeStore";
import type { ScenePathInfo } from "./types";
import { padIndex, reservePaths, resolveSlugs, slugifyTitle } from "./slug";

export interface ChapterGroup {
  chapterIndex: number;
  chapterSlug: string;
  folderId: string | null;
  folderTitle: string;
  scenes: TreeNodeData[];
}

// Only break ties within a colliding name. Moving other siblings changes their numbered paths.
function orderNameTies(nodes: TreeNodeData[]) {
  const positions = new Map<string, number[]>();
  nodes.forEach((node, index) => {
    const key = JSON.stringify([
      node.parentId,
      node.nodeType,
      node.sortOrder,
      slugifyTitle(node.title),
    ]);
    const group = positions.get(key);
    if (group) group.push(index);
    else positions.set(key, [index]);
  });
  for (const indices of positions.values()) {
    if (indices.length < 2) continue;
    const ordered = indices
      .map((i) => nodes[i])
      .sort((a, b) => cmpKeys(a.id, b.id));
    indices.forEach((index, i) => {
      nodes[index] = ordered[i];
    });
  }
}

/** Build chapter/scene path index for zip layout. */
export function buildScenePathIndex(
  nodes: TreeNodeData[],
  paths = new Set<string>(),
): {
  chapters: ChapterGroup[];
  scenePathById: Map<string, ScenePathInfo>;
} {
  const activeNodes = nodes.filter((n) => !n.archivedAt);
  orderNameTies(activeNodes);
  const topLevel = activeNodes
    .filter((n) => n.parentId === null && n.nodeType === "folder")
    .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder));

  const rootScenes = activeNodes
    .filter((n) => n.parentId === null && n.nodeType === "scene")
    .sort((a, b) => cmpKeys(a.sortOrder, b.sortOrder));

  const chapters: ChapterGroup[] = [];
  const scenePathById = new Map<string, ScenePathInfo>();

  const titles = topLevel.map((folder) => folder.title);
  if (rootScenes.length > 0) titles.push("root");
  const chapterSlugs = resolveSlugs(titles);

  topLevel.forEach((folder, idx) => {
    const chapterSlug = chapterSlugs[idx];
    const scenes = getDescendantScenesInOrder(activeNodes, folder.id);
    chapters.push({
      chapterIndex: idx + 1,
      chapterSlug,
      folderId: folder.id,
      folderTitle: folder.title,
      scenes,
    });
  });

  if (rootScenes.length > 0) {
    const chapterSlug = chapterSlugs[topLevel.length];
    chapters.unshift({
      chapterIndex: 0,
      chapterSlug,
      folderId: null,
      folderTitle: "root",
      scenes: rootScenes,
    });
  }

  for (let chapterIdx = 0; chapterIdx < chapters.length; chapterIdx++) {
    const chapter = chapters[chapterIdx];
    const slugs = resolveSlugs(chapter.scenes.map((scene) => scene.title));
    const dir = `chapters/${padIndex(chapterIdx + 1)}-${chapter.chapterSlug}`;
    const prefixes = slugs.map((_, i) => `${dir}/${padIndex(i + 1)}-`);
    const stems = reservePaths(
      paths,
      slugs.map((slug, i) => prefixes[i] + slug),
      [".md", ".marks.json"],
    );

    chapter.scenes.forEach((scene, sceneIdx) => {
      const stem = stems[sceneIdx];
      scenePathById.set(scene.id, {
        sceneId: scene.id,
        relativePath: `${stem}.md`,
        slug: stem.slice(prefixes[sceneIdx].length),
      });
    });
  }

  return { chapters, scenePathById };
}

export function sceneSlugById(
  scenePathById: Map<string, ScenePathInfo>,
  sceneId: string | null | undefined,
): string | null {
  if (!sceneId) return null;
  return scenePathById.get(sceneId)?.slug ?? null;
}
