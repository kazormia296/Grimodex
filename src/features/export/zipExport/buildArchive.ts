import { strToU8, zipSync } from "fflate";
import { db } from "@/db/client";
import {
  treeNodes,
  chatSessions,
  foreshadows,
  foreshadowSetups,
  foreshadowCodexLinks,
} from "@/db/schema";
import { eq, and, isNull } from "drizzle-orm";
import { getProject } from "@/features/project/api";
import { listCodexEntries } from "@/features/codex/api";
import { listSnippets } from "@/features/snippets/api";
import { listBoards } from "@/features/map/mapApi";
import {
  listMessages,
  listSummaries,
  listPinnedCodexEntries,
  listPinnedSnippetEntries,
} from "@/features/chat/chatApi";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import type { TreeNodeData } from "@/features/tree/treeStore";
import { buildManifest } from "./manifest";
import { buildScenePathIndex, sceneSlugById } from "./scenePathIndex";
import { isReadableBody } from "../exportEngine";
import { renderTitledBody } from "./bodyRenderError";
import { serializeSceneContent } from "./sceneSerializer";
import { reserveCodexPaths, serializeCodexEntries } from "./codexSerializer";
import {
  serializeForeshadows,
  buildCodexNameMap,
} from "./foreshadowSerializer";
import { serializeChatSession } from "./chatSerializer";
import { readSessionTasks } from "./sessionTasksReader";
import { serializeSnippets } from "./snippetSerializer";
import { serializeMapBoard, assignBoardSlugs } from "./mapSerializer";
import { reservePaths, slugifyTitle } from "./slug";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import type { ZipExportSettings, ArchiveFileEntry } from "./types";
import type { ForeshadowSetupRow } from "@/features/foreshadow/types";
import { getVersion } from "@/lib/appInfo";

export interface BuildArchiveProgress {
  phase: string;
  current: number;
  total: number;
}

export interface BuildArchiveInput {
  projectId: string;
  settings: ZipExportSettings;
  onProgress?: (progress: BuildArchiveProgress) => void;
  onNotice?: (notice: { kind: "session_tasks_omitted" }) => void;
}

function toTreeNodeData(row: typeof treeNodes.$inferSelect): TreeNodeData {
  return {
    id: row.id,
    projectId: row.projectId,
    parentId: row.parentId,
    nodeType: row.nodeType as TreeNodeData["nodeType"],
    title: row.title,
    synopsis: row.synopsis,
    intent: row.intent ?? null,
    sortOrder: row.sortOrder,
    status: row.status,
    storyTimeOrder: row.storyTimeOrder,
    storyTimeLabel: row.storyTimeLabel,
    povCharacterId: row.povCharacterId,
    locationId: row.locationId,
    charCount: row.charCount,
    sourceUri: row.sourceUri,
    sourceMtime: row.sourceMtime,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function loadContentMap(
  projectId: string,
): Promise<Record<string, string>> {
  const rows = await db
    .select({ id: treeNodes.id, content: treeNodes.content })
    .from(treeNodes)
    .where(
      and(eq(treeNodes.projectId, projectId), isNull(treeNodes.archivedAt)),
    );

  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.id] = row.content;
  }

  const live = useSceneContentStore.getState().liveContent;
  for (const [id, content] of Object.entries(live)) {
    if (content) map[id] = JSON.stringify(content);
  }

  return map;
}

function byId(a: { id: string }, b: { id: string }) {
  return cmpKeys(a.id, b.id);
}

function addFile(
  files: ArchiveFileEntry[],
  path: string,
  content: string | Uint8Array,
) {
  files.push({
    path,
    content: typeof content === "string" ? strToU8(content) : content,
  });
}

/** Build the full project archive as zip bytes. */
export async function buildArchive(
  input: BuildArchiveInput,
): Promise<Uint8Array> {
  const { projectId, settings, onProgress } = input;
  const files: ArchiveFileEntry[] = [];
  const paths = new Set<string>();

  const report = (phase: string, current: number, total: number) => {
    onProgress?.({ phase, current, total });
  };

  report("loading", 0, 1);

  const project = await getProject(projectId);
  if (!project) throw new Error("Project not found");

  const nodeRows = await db
    .select()
    .from(treeNodes)
    .where(
      and(eq(treeNodes.projectId, projectId), isNull(treeNodes.archivedAt)),
    );
  const nodes = nodeRows.map(toTreeNodeData);
  const contentMap = await loadContentMap(projectId);
  const { chapters, scenePathById } = buildScenePathIndex(nodes, paths);

  const allScenes = chapters.flatMap((c) => c.scenes);
  report("scenes", 0, allScenes.length);

  for (let i = 0; i < allScenes.length; i++) {
    const scene = allScenes[i];
    const pathInfo = scenePathById.get(scene.id);
    if (!pathInfo) continue;

    const { markdown, marks } = renderTitledBody(scene.title, () => {
      const content = contentMap[scene.id];
      // 行を読めていない場面と doc でない本文は、空のファイルにしない。
      if (!Object.hasOwn(contentMap, scene.id) || !isReadableBody(content)) {
        throw new Error("scene body is not readable");
      }
      return serializeSceneContent(content, settings);
    });
    addFile(files, pathInfo.relativePath, markdown);

    if (marks && marks.marks.length > 0) {
      const marksPath = pathInfo.relativePath.replace(/\.md$/, ".marks.json");
      addFile(files, marksPath, JSON.stringify(marks, null, 2));
    }
    report("scenes", i + 1, allScenes.length);
  }

  report("codex", 0, 1);
  const codex = await listCodexEntries(projectId);
  const orderedCodex = [...codex].sort(byId);

  report("foreshadows", 0, 1);
  const foreshadowRows = await db
    .select()
    .from(foreshadows)
    .where(
      and(
        eq(foreshadows.projectId, projectId),
        eq(foreshadows.abandoned, false),
      ),
    );

  foreshadowRows.sort(byId);
  const stems = reserveCodexPaths(paths, orderedCodex, foreshadowRows);
  for (const entry of serializeCodexEntries(
    orderedCodex,
    settings,
    stems.codex,
  )) {
    addFile(files, entry.path, entry.content);
  }

  if (foreshadowRows.length > 0) {
    const ids = foreshadowRows.map((f) => f.id);

    const allSetups: ForeshadowSetupRow[] = [];
    for (const fid of ids) {
      const rows = await db
        .select()
        .from(foreshadowSetups)
        .where(eq(foreshadowSetups.foreshadowId, fid));
      allSetups.push(...(rows as ForeshadowSetupRow[]));
    }

    const allLinks = [];
    for (const fid of ids) {
      const rows = await db
        .select()
        .from(foreshadowCodexLinks)
        .where(eq(foreshadowCodexLinks.foreshadowId, fid));
      allLinks.push(...rows);
    }

    const codexNameMap = buildCodexNameMap(codex);
    const setupsByForeshadow = new Map<string, ForeshadowSetupRow[]>();
    for (const s of allSetups) {
      const list = setupsByForeshadow.get(s.foreshadowId) ?? [];
      list.push(s);
      setupsByForeshadow.set(s.foreshadowId, list);
    }

    const codexLinks = new Map<string, string[]>();
    for (const link of allLinks) {
      const list = codexLinks.get(link.foreshadowId) ?? [];
      const name = codexNameMap.get(link.codexEntryId);
      if (name) list.push(name);
      codexLinks.set(link.foreshadowId, list);
    }

    for (const file of serializeForeshadows(
      foreshadowRows as import("@/features/foreshadow/types").ForeshadowRow[],
      setupsByForeshadow,
      codexLinks,
      scenePathById,
      stems.foreshadows,
    )) {
      addFile(files, file.path, file.content);
    }
  }

  if (settings.includeSnippets) {
    report("snippets", 0, 1);
    const snippetRows = await listSnippets(projectId);
    for (const file of serializeSnippets(
      snippetRows.sort(byId),
      settings,
      paths,
    )) {
      addFile(files, file.path, file.content);
    }
  }

  if (settings.includeChats) {
    const sessionRows = await db
      .select()
      .from(chatSessions)
      .where(eq(chatSessions.projectId, projectId))
      .orderBy(chatSessions.id);
    const chatStems = reservePaths(
      paths,
      sessionRows.map((session) => {
        const dir =
          session.nodeId != null
            ? `chats/${sceneSlugById(scenePathById, session.nodeId) ?? session.nodeId}`
            : session.codexAnchorId != null
              ? `chats/_codex/${session.codexAnchorId}`
              : session.snippetAnchorId != null
                ? `chats/_snippet/${session.snippetAnchorId}`
                : "chats/_orphan";
        return `${dir}/${session.id}`;
      }),
      [".json"],
    );
    report("chats", 0, sessionRows.length);
    const tasks = await readSessionTasks(projectId);
    if (tasks.kind === "denied")
      input.onNotice?.({ kind: "session_tasks_omitted" });

    const sessionsWithPlans = new Set<string>();
    for (let i = 0; i < sessionRows.length; i++) {
      const sessionRow = sessionRows[i];
      const plans =
        tasks.kind === "ok" ? tasks.bySession.get(sessionRow.id) : undefined;
      if (plans) {
        // Distinct stored IDs can be the same string after the Native TEXT read.
        if (sessionsWithPlans.has(sessionRow.id))
          throw new Error("Invalid session_work_plans row");
        sessionsWithPlans.add(sessionRow.id);
      }
      const session = {
        id: sessionRow.id,
        projectId: sessionRow.projectId,
        nodeId: sessionRow.nodeId,
        codexAnchorId: sessionRow.codexAnchorId,
        snippetAnchorId: sessionRow.snippetAnchorId,
        title: sessionRow.title,
        titleManual: sessionRow.titleManual,
        model: sessionRow.model,
        createdAt: sessionRow.createdAt,
        updatedAt: sessionRow.updatedAt,
      };

      const [messages, summaries, pinnedCodex, pinnedSnippets] =
        await Promise.all([
          listMessages(session.id),
          listSummaries(session.id),
          listPinnedCodexEntries(session.id),
          listPinnedSnippetEntries(session.id),
        ]);

      const exported = serializeChatSession(
        session,
        messages,
        summaries,
        pinnedCodex,
        pinnedSnippets,
        plans,
      );

      addFile(files, `${chatStems[i]}.json`, JSON.stringify(exported, null, 2));
      report("chats", i + 1, sessionRows.length);
    }
    // A session may have appeared between the session and plan reads.
    if (tasks.kind === "ok" && sessionsWithPlans.size !== tasks.bySession.size)
      throw new Error("Invalid session_work_plans row");
  }

  if (settings.includeMaps) {
    const boards = await listBoards(projectId);
    report("maps", 0, boards.length);

    boards.sort((a, b) => a.sortOrder - b.sortOrder || byId(a, b));
    const boardSlugs = assignBoardSlugs(boards, paths);
    for (let i = 0; i < boardSlugs.length; i++) {
      const { board, slug } = boardSlugs[i];
      const mapFiles = await serializeMapBoard({
        board,
        treeNodes: nodes,
        codexEntries: codex,
        snippets: settings.includeSnippets ? await listSnippets(projectId) : [],
      });
      const base = `maps/${slug}`;
      addFile(files, `${base}/board.json`, mapFiles.json);
      addFile(files, `${base}/board.svg`, mapFiles.svg);
      if (mapFiles.png) {
        const buf = new Uint8Array(await mapFiles.png.arrayBuffer());
        addFile(files, `${base}/board.png`, buf);
      }
      report("maps", i + 1, boards.length);
    }
  }

  const manifest = buildManifest(
    project,
    settings,
    await getVersion().catch(() => "unknown"),
  );
  const [manifestStem] = reservePaths(paths, ["manifest"], [".json"]);
  addFile(files, `${manifestStem}.json`, JSON.stringify(manifest, null, 2));

  const zipInput: Record<string, Uint8Array> = {};
  for (const f of files) {
    if (Object.hasOwn(zipInput, f.path))
      throw new Error(`Duplicate archive path: ${f.path}`);
    zipInput[f.path] = f.content;
  }

  return zipSync(zipInput);
}

export function defaultZipFilename(projectTitle: string): string {
  const slug = slugifyTitle(projectTitle);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "_",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  return `${slug}_${stamp}.zip`;
}
