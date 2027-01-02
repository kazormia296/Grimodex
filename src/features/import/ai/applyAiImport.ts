import { createCodexEntry } from "@/features/codex/api";
import { ensureBuiltinTypes } from "@/features/codex/typeApi";
import { scheduleImeExportRefresh } from "@/features/ime/scheduler";
import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import { deleteProject } from "@/features/project/api";
import { useProjectStore } from "@/features/project/projectStore";
import { seedProjectSettingsFromDefaults } from "@/features/settings/migration";
import { createSnippet } from "@/features/snippets/api";
import { createNode } from "@/features/tree/api";
import { generateNKeysBetween } from "@/features/tree/fractionalIndex";
import {
  createScanStagingProject,
  publishScanStagingProject,
} from "../scan/scanStagingProject";
import { aiSummaryDoc, originalContent } from "./aiImportContent";
import { rangeLines, sceneLines } from "./aiImportPartition";
import type {
  AiImportCandidates,
  AiImportFile,
  AiImportTextCandidate,
  AiImportTreeItem,
} from "./aiImportTypes";

export interface AiImportApplyInput {
  readonly title: string;
  readonly language: "ja" | "en";
  readonly files: readonly AiImportFile[];
  /** Only what the author left selected. */
  readonly selected: AiImportCandidates;
  readonly model: string | null;
  readonly notesFolderTitle: string;
  /** False once the workspace or the open project is another one. */
  readonly isCurrent: () => boolean;
  readonly onProgress?: (done: number, total: number) => void;
}

export interface AiImportApplyResult {
  readonly projectId: string;
  readonly scenes: number;
  readonly codex: number;
  readonly notes: number;
  readonly snippets: number;
  /** The project is saved, but could not be opened. */
  readonly openError?: unknown;
}

/** Publishing may have committed, so the hidden project was left in place. */
export class AiImportPublishUnknownError extends Error {
  override readonly name = "AiImportPublishUnknownError";
}

function publishFailed(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "outcome" in cause &&
    cause.outcome === "failed"
  );
}

/**
 * Write everything into a hidden staging project and publish it only when all
 * of it is in. A failure before publishing removes the hidden project.
 */
export async function applyAiImport(
  input: AiImportApplyInput,
): Promise<AiImportApplyResult> {
  const { selected } = input;
  const projectId = crypto.randomUUID();
  const assertCurrent = (): void => {
    if (!input.isCurrent()) {
      throw new Error("The open project or workspace changed");
    }
  };
  const counts = { scenes: 0, codex: 0, notes: 0, snippets: 0 };
  let publishing = false;
  assertCurrent();
  try {
    await createScanStagingProject({
      id: projectId,
      title: input.title,
      language: input.language,
    });
    await ensureBuiltinTypes(projectId, input.language, { origin: "import" });
    await seedProjectSettingsFromDefaults(projectId);
    await writeCandidates(input, projectId, counts, assertCurrent);
    assertCurrent();
    publishing = true;
    await publishScanStagingProject(projectId);
  } catch (cause) {
    if (publishing && !publishFailed(cause)) {
      // Deleting now could destroy a committed import.
      throw new AiImportPublishUnknownError("publish outcome is unknown", {
        cause,
      });
    }
    try {
      await deleteProject(projectId);
    } catch {
      // The hidden project is removed by the stale staging cleanup instead.
    }
    throw cause;
  }

  const result = {
    projectId,
    ...counts,
    codex: selected.codex.length,
  };
  try {
    await useProjectStore.getState().refreshProjects();
    await useProjectStore.getState().loadProject(projectId);
    scheduleImeExportRefresh(projectId);
    return result;
  } catch (openError) {
    return { ...result, openError };
  }
}

async function writeCandidates(
  input: AiImportApplyInput,
  projectId: string,
  counts: { scenes: number; codex: number; notes: number; snippets: number },
  assertCurrent: () => void,
): Promise<void> {
  const { tree, codex, notes, snippets } = input.selected;
  const files = new Map(input.files.map((file) => [file.key, file]));
  const fileOf = (key: string): AiImportFile => {
    const file = files.get(key);
    if (!file) throw new Error(`Unknown import file ${key}`);
    return file;
  };
  const contentOf = (
    { range }: Pick<AiImportTextCandidate, "range">,
    editor: "scene" | "detail",
  ): string => {
    const file = fileOf(range.fileKey);
    return originalContent(rangeLines(file, range), file.format, editor);
  };
  const countNodes = (items: readonly AiImportTreeItem[]): number =>
    items.reduce(
      (sum, item) =>
        sum + 1 + (item.kind === "folder" ? countNodes(item.children) : 0),
      0,
    );
  const total =
    countNodes(tree) + codex.length + notes.length + snippets.length;
  let done = 0;
  const step = (): void => {
    done += 1;
    input.onProgress?.(done, total);
    assertCurrent();
  };
  const options = () => ({
    writeContext: createCanonicalWriteContext("import"),
    scanStagingImport: true,
  });

  async function writeTree(
    items: readonly AiImportTreeItem[],
    parentId: string | undefined,
    keys: readonly string[],
  ): Promise<void> {
    for (const [index, item] of items.entries()) {
      // New ids each time: a failed attempt may have left rows behind.
      const id = crypto.randomUUID();
      const node = {
        id,
        projectId,
        parentId,
        title: item.title,
        sortOrder: keys[index]!,
      };
      if (item.kind === "folder") {
        await createNode({ ...node, nodeType: "folder" }, options());
        step();
        await writeTree(
          item.children,
          id,
          generateNKeysBetween(null, null, item.children.length),
        );
        continue;
      }
      const file = fileOf(item.range.fileKey);
      await createNode(
        {
          ...node,
          nodeType: "scene",
          content: originalContent(sceneLines(file, item), file.format),
        },
        options(),
      );
      counts.scenes += 1;
      step();
    }
  }

  const grouped = notes.length > 1;
  const noteRoots = grouped ? 1 : notes.length;
  const rootKeys = generateNKeysBetween(null, null, tree.length + noteRoots);
  await writeTree(tree, undefined, rootKeys);

  let notesParent: string | undefined;
  if (grouped) {
    notesParent = crypto.randomUUID();
    await createNode(
      {
        id: notesParent,
        projectId,
        nodeType: "folder",
        title: input.notesFolderTitle,
        sortOrder: rootKeys.at(-1)!,
      },
      options(),
    );
  }
  const noteKeys = grouped
    ? generateNKeysBetween(null, null, notes.length)
    : rootKeys.slice(tree.length);
  for (const [index, note] of notes.entries()) {
    await createNode(
      {
        id: crypto.randomUUID(),
        projectId,
        parentId: notesParent,
        nodeType: "note",
        title: note.title,
        sortOrder: noteKeys[index]!,
        content: contentOf(note, "scene"),
        // Imported notes reach the AI only when the author turns them on.
        contextMode: "suppress",
      },
      options(),
    );
    counts.notes += 1;
    step();
  }

  for (const entry of codex) {
    await createCodexEntry(
      {
        id: crypto.randomUUID(),
        projectId,
        type: entry.type,
        name: entry.name,
        aliases: JSON.stringify(entry.aliases),
        summary: entry.description
          ? aiSummaryDoc(entry.description, input.model)
          : null,
        content: joinContents(
          entry.sources.map((range) => contentOf({ range }, "detail")),
        ),
      },
      {
        ...options(),
        suppressImeExport: true,
        ...(entry.description ? { summaryForm: "stored" as const } : {}),
      },
    );
    step();
  }

  for (const snippet of snippets) {
    await createSnippet(
      {
        id: crypto.randomUUID(),
        projectId,
        title: snippet.title,
        content: contentOf(snippet, "detail"),
      },
      options(),
    );
    counts.snippets += 1;
    step();
  }
}

/** Several source ranges of one entry, in order, as one document. */
function joinContents(contents: readonly string[]): string {
  const blocks = contents
    .filter((content) => content !== "{}")
    .flatMap(
      (content) => (JSON.parse(content) as { content: unknown[] }).content,
    );
  return blocks.length > 0
    ? JSON.stringify({ type: "doc", content: blocks })
    : "{}";
}
