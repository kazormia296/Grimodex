import type { DeletedSnippetFields } from "../../../electron/shared/ipcContract.js";
import { attachWrittenVersion } from "@/features/codex/writtenVersion";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { snippets } from "@/db/schema";
import { eq, and, sql, desc } from "drizzle-orm";
import { invoke, IpcInvokeError } from "@/lib/tauri";
import { SnippetVersionConflictError } from "./occ";
import { chatPersistenceDeletionGuard } from "@/lib/chatPersistenceDeletionGuard";
import {
  ChatAnchorDeletionBlockedError,
  tryAcquireChatAnchorDeletionLease,
} from "@/lib/chatNavigationGuard";
import { notifySnippetDeleted } from "./anchorNotify";
import { computeDocDiff, type BodyDiff } from "@/features/timelapse/bodyDiff";
import {
  createCanonicalWriteContext,
  type CanonicalWriteContext,
  type CanonicalWriteReceipt,
} from "@/features/native-writes/writeContext";
import {
  runOrdinaryTimelapseBodyReplacement,
  runTimelapseBodyWrite,
  runTimelapseEditorBodyWrite,
  runOrdinaryTimelapseMutation,
} from "@/features/timelapse/bodyWriteMode";
import { runScanStagingMutation } from "@/features/concurrency/mutationAuthority";
import type {
  TimelapseCoverageProof,
  TimelapseDocumentRef,
  TimelapseOwnSaveCapture,
} from "@/features/timelapse/documentCoverage";

export type Snippet = Omit<typeof snippets.$inferSelect, "contentSource"> & {
  contentSource?: string | null;
};
export type NewSnippet = typeof snippets.$inferInsert;
export type SnippetWriteResult = Snippet & {
  __writeReceipt: CanonicalWriteReceipt;
};

export type SnippetCommitStub = Pick<Snippet, "id" | "projectId"> & {
  title?: Snippet["title"];
  readBack: "unavailable";
  __writeReceipt: CanonicalWriteReceipt;
};

interface NativeSnippetWriteResult extends CanonicalWriteReceipt {
  entityId: string;
  version: number;
  undoJournalId: string;
}

function attachWriteReceipt<T extends object>(
  snippet: T,
  receipt: CanonicalWriteReceipt,
): T & { __writeReceipt: CanonicalWriteReceipt } {
  Object.defineProperty(snippet, "__writeReceipt", {
    value: receipt,
    configurable: false,
    enumerable: false,
    writable: false,
  });
  return snippet as T & { __writeReceipt: CanonicalWriteReceipt };
}

function nativeNullable(value: string | null | undefined): string | undefined {
  return value === null ? "" : value;
}

export async function listSnippets(
  projectId: string,
  sceneId?: string,
): Promise<Snippet[]> {
  const scope = eq(snippets.projectId, projectId);
  return db
    .select()
    .from(snippets)
    .where(sceneId ? and(scope, eq(snippets.sceneId, sceneId)) : scope)
    .orderBy(desc(snippets.createdAt));
}

export async function getSnippet(
  projectId: string,
  id: string,
): Promise<Snippet | undefined> {
  const rows = await db
    .select()
    .from(snippets)
    .where(and(eq(snippets.id, id), eq(snippets.projectId, projectId)));
  return rows[0];
}

export async function createSnippet(
  data: Pick<NewSnippet, "id" | "projectId" | "title" | "content"> &
    Partial<
      Pick<
        NewSnippet,
        "tagsCache" | "sceneId" | "sourceChatMessageId" | "contentSource"
      >
    >,
  opts?: {
    writeContext?: CanonicalWriteContext;
    strictReadBack?: boolean;
    /** Only an import into a staging project passes this (see `runScanStagingMutation`). */
    scanStagingImport?: boolean;
  },
): Promise<SnippetWriteResult | SnippetCommitStub> {
  const writeContext = opts?.writeContext ?? createCanonicalWriteContext();
  const write = async (): Promise<SnippetWriteResult | SnippetCommitStub> => {
    const result = await invoke<NativeSnippetWriteResult>("snippet_create", {
      payload: {
        ...writeContext,
        projectId: data.projectId,
        snippetId: data.id,
        title: data.title,
        content: data.content,
        tagsCache: data.tagsCache ?? null,
        contentSource: data.contentSource ?? null,
        sceneId: data.sceneId ?? null,
        sourceChatMessageId: data.sourceChatMessageId ?? null,
        canonicalPayload: {
          title: data.title,
          sceneId: data.sceneId ?? null,
        },
        ...(opts?.scanStagingImport ? { requireScanStaging: true } : {}),
      },
    });
    const receipt = {
      changeEventUid: result.changeEventUid,
      maintenanceTransactionId: result.maintenanceTransactionId,
      undoJournalId: result.undoJournalId,
    };
    let created: Snippet | undefined;
    try {
      created = await getSnippet(data.projectId, result.entityId);
    } catch (error) {
      if (
        writeContext.origin !== "human" ||
        opts?.strictReadBack ||
        getCurrentProjectId() !== data.projectId
      ) {
        throw error;
      }
      return attachWriteReceipt<Omit<SnippetCommitStub, "__writeReceipt">>(
        {
          id: result.entityId,
          projectId: data.projectId,
          ...(data.title === undefined ? {} : { title: data.title }),
          readBack: "unavailable",
        },
        receipt,
      );
    }
    if (!created) throw new Error(`Snippet ${result.entityId} was not created`);
    return attachWriteReceipt(created, receipt);
  };
  // A staging project has no open editor or history to fence.
  if (opts?.scanStagingImport) {
    return runScanStagingMutation(data.projectId, write);
  }
  return runOrdinaryTimelapseBodyReplacement(
    {
      projectId: data.projectId,
      documentIdentity: {
        projectId: data.projectId,
        domain: "snippet",
        entityType: "snippet",
        entityId: data.id,
      },
    },
    { commit: write, project: async (created) => created },
  );
}

type SnippetUpdateData = Partial<
  Pick<NewSnippet, "title" | "content" | "tagsCache" | "sceneId">
>;

function snippetUpdateCanonicalPayload(
  current: Snippet,
  data: SnippetUpdateData,
): { fields: string[]; diffs?: Record<string, BodyDiff> } {
  const fields = Object.keys(data).sort();
  if (data.content === undefined) return { fields };
  const diff = computeDocDiff(current.content, data.content);
  return diff ? { fields, diffs: { content: diff } } : { fields };
}

export async function updateSnippet(
  projectId: string,
  id: string,
  data: SnippetUpdateData,
  opts?: {
    baseVersion?: number;
    writeContext?: CanonicalWriteContext;
    timelapseDocument?: TimelapseDocumentRef;
    preexistingDraft?: boolean;
    /**
     * 作者自身の editor の autosave が content の捕捉と同じ同期区間で開いた hold
     * （EAR-12）。付けると replacement fence を取らず editor を read-only にしない。
     * 付けない呼び手（undo／import／agent など外部の書き換え）は従来の fence。
     * 引き取った後の release はこの api が行い、届かなかった経路は呼び手が行う。
     */
    ownSaveCapture?: TimelapseOwnSaveCapture;
  },
): Promise<SnippetWriteResult | undefined> {
  const writeContext = opts?.writeContext ?? createCanonicalWriteContext();
  type CommittedUpdate = {
    current: Snippet;
    result: NativeSnippetWriteResult;
  };
  const commit = async (
    coverage: TimelapseCoverageProof | undefined,
  ): Promise<CommittedUpdate | null> => {
    const current = await getSnippet(projectId, id);
    if (!current) return null;
    const baseVersion = opts?.baseVersion ?? current.version;
    let result: NativeSnippetWriteResult;
    try {
      result = await invoke<NativeSnippetWriteResult>("snippet_update", {
        payload: {
          ...writeContext,
          projectId,
          snippetId: id,
          baseVersion,
          canonicalPayload: snippetUpdateCanonicalPayload(current, data),
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(data.content !== undefined ? { content: data.content } : {}),
          ...(coverage ? { timelapseDocStepCoverage: coverage } : {}),
          ...(data.tagsCache !== undefined
            ? { tagsCache: nativeNullable(data.tagsCache) }
            : {}),
          ...(data.sceneId !== undefined
            ? { sceneId: nativeNullable(data.sceneId) }
            : {}),
        },
      });
    } catch (error) {
      const message = String(error);
      if (message.toLowerCase().includes("version conflict")) {
        const prefix = `Snippet '${id}' version conflict: expected ${baseVersion} but database has `;
        const actualVersion = message.slice(prefix.length);
        throw new SnippetVersionConflictError(
          id,
          error instanceof IpcInvokeError &&
            error.code === "UNKNOWN" &&
            Number.isInteger(baseVersion) &&
            message.startsWith(prefix) &&
            /^-?\d+$/.test(actualVersion) &&
            Number(actualVersion) !== baseVersion,
        );
      }
      throw error;
    }
    return { current, result };
  };
  const project = async (
    committed: CommittedUpdate | null,
  ): Promise<SnippetWriteResult | undefined> => {
    if (!committed) return undefined;
    const updated = await getSnippet(projectId, id);
    if (!updated) return undefined;
    // 読み直した行の版は間の外の書込みを含みうるので、書いた版を添える。
    return attachWriteReceipt(
      attachWrittenVersion(updated, committed.result.version),
      {
        changeEventUid: committed.result.changeEventUid,
        maintenanceTransactionId: committed.result.maintenanceTransactionId,
        undoJournalId: committed.result.undoJournalId,
      },
    );
  };
  const documentIdentity = {
    projectId,
    domain: "snippet" as const,
    entityType: "snippet" as const,
    entityId: id,
  };
  if (data.content !== undefined && opts?.ownSaveCapture) {
    return runTimelapseEditorBodyWrite(
      {
        projectId,
        allowDegraded: true,
        documentIdentity,
        capture: opts.ownSaveCapture,
        ...(opts.preexistingDraft ? { preexistingDraft: true } : {}),
      },
      {
        commit: () => commit(undefined),
        didCommit: (committed) => committed !== null,
        project,
      },
    );
  }
  if (data.content !== undefined) {
    const write = opts?.timelapseDocument
      ? runTimelapseBodyWrite(
          {
            projectId,
            allowDegraded: true,
            coverageReceipt: opts.timelapseDocument,
            documentIdentity,
            content: data.content,
            ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
          },
          {
            commit,
            didCommit: (committed) => committed !== null,
            project,
          },
        )
      : runOrdinaryTimelapseBodyReplacement(
          {
            projectId,
            documentIdentity,
            ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
          },
          {
            commit: () => commit(undefined),
            didCommit: (committed) => committed !== null,
            project,
          },
        );
    return write;
  }
  return runOrdinaryTimelapseMutation(
    projectId,
    async () => project(await commit(undefined)),
    {
      ...(opts?.preexistingDraft ? { preexistingDraft: true } : {}),
      didCommit: (updated) => updated !== undefined,
    },
  );
}

export async function deleteSnippet(
  projectId: string,
  id: string,
  opts?: {
    baseVersion?: number;
    writeContext?: CanonicalWriteContext;
    collectLinks?: boolean;
  },
): Promise<(CanonicalWriteReceipt & DeletedSnippetFields) | undefined> {
  const deletionAuthority = tryAcquireChatAnchorDeletionLease();
  if (!deletionAuthority) throw new ChatAnchorDeletionBlockedError();
  try {
    const remove = async () => {
      chatPersistenceDeletionGuard.assertDeletionAllowed();
      const existing = await getSnippet(projectId, id);
      const baseVersion = opts?.baseVersion ?? existing?.version;
      if (baseVersion === undefined) return undefined;
      const writeContext = opts?.writeContext ?? createCanonicalWriteContext();
      const result = await invoke<
        NativeSnippetWriteResult & DeletedSnippetFields
      >("snippet_delete", {
        payload: {
          ...writeContext,
          ...(opts?.collectLinks ? { collectLinks: true } : {}),
          projectId,
          snippetId: id,
          baseVersion,
          canonicalPayload: { title: existing?.title ?? null },
        },
      });
      notifySnippetDeleted(id);
      return {
        linkSnapshot: result.linkSnapshot,
        usageCount: result.usageCount,
        sourceChatMessageId: result.sourceChatMessageId,
        changeEventUid: result.changeEventUid,
        maintenanceTransactionId: result.maintenanceTransactionId,
        undoJournalId: result.undoJournalId,
      };
    };
    return await runOrdinaryTimelapseMutation(projectId, remove, {
      didCommit: (receipt) => receipt !== undefined,
    });
  } finally {
    deletionAuthority.release();
  }
}

export async function listSnippetsByMessageId(
  messageId: string,
): Promise<Snippet[]> {
  return db
    .select()
    .from(snippets)
    .where(eq(snippets.sourceChatMessageId, messageId));
}

export async function incrementSnippetUsageCount(
  projectId: string,
  id: string,
): Promise<void> {
  await db
    .update(snippets)
    .set({ usageCount: sql`${snippets.usageCount} + 1` })
    .where(and(eq(snippets.id, id), eq(snippets.projectId, projectId)));
}
