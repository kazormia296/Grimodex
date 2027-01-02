import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SQL } from "drizzle-orm";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { HISTORY_DROPPED_TOAST_ID } from "./notifyHistoryDropped";

const h = vi.hoisted(() => ({
  reloadTree: vi.fn().mockResolvedValue(undefined),
  loadCodex: vi.fn().mockResolvedValue(undefined),
  notifyCodexRelationsChanged: vi.fn(),
  loadSnippets: vi.fn().mockResolvedValue(undefined),
  loadForeshadows: vi.fn().mockResolvedValue(undefined),
  bumpChronicle: vi.fn(),
  loadPlot: vi.fn().mockResolvedValue(undefined),
  loadLabels: vi.fn().mockResolvedValue(undefined),
  loadProjects: vi.fn().mockResolvedValue(undefined),
  dirtyTabs: new Set<string>(),
  // When true, the mocked drizzle query rejects like a stalled db_execute
  // (e.g. blocked behind the native save dialog during timelapse export).
  dbReject: false,
  dbRejectMessage: "IPC timeout after 10000ms: db_execute",
  dbResponses: [] as Array<unknown[] | Promise<unknown[]>>,
  // 置いた時は、行の表を where の値で絞って返し、差分の読みを記録する。
  table: null as Array<{ sequence: number; sessionId: string }> | null,
  reads: [] as Array<{
    columns: string[] | null;
    sql: string;
    params: unknown[];
  }>,
}));

// pollTick() reads change_events via the drizzle proxy (db.select()...). Mock it
// so a transient IPC/DB failure can be simulated; defaults to resolving [] so the
// fan-out tests (which never touch db) are unaffected.
vi.mock("@/db/client", async () => {
  const { SQLiteSyncDialect } = await import("drizzle-orm/sqlite-core");
  const readTable = (
    table: NonNullable<typeof h.table>,
    columns: object | undefined,
    condition: SQL,
  ) => {
    const { sql, params } = new SQLiteSyncDialect().sqlToQuery(condition);
    if (params.length === 1) return table.slice(-1);
    if (columns) h.reads.push({ columns: Object.keys(columns), sql, params });
    return table.filter(
      (row) => row.sequence > Number(params[1]) && row.sessionId !== params[2],
    );
  };
  const makeQuery = (columns?: object) => {
    let condition: SQL;
    const q: Record<string, unknown> = {
      from: () => q,
      where: (next: SQL) => {
        condition = next;
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      then: (resolve: (v: unknown[]) => void, reject: (e: unknown) => void) => {
        if (h.dbReject) {
          reject(new Error(h.dbRejectMessage));
          return;
        }
        const rows = h.table
          ? readTable(h.table, columns, condition)
          : (h.dbResponses.shift() ?? []);
        void Promise.resolve(rows).then(resolve, reject);
      },
    };
    return q;
  };
  return { db: { select: (columns?: object) => makeQuery(columns) } };
});

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      reloadTreeOrThrow: h.reloadTree,
      nodes: [{ id: "scene-file", sourceUri: "external-root://root/a.md" }],
    }),
  },
}));

vi.mock("@/features/codex/codexRelationEvents", () => ({
  notifyCodexRelationsChanged: h.notifyCodexRelationsChanged,
}));

vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: {
    getState: () => ({ loadEntries: h.loadCodex }),
  },
}));

vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: {
    getState: () => ({ loadEntries: h.loadSnippets }),
  },
}));

vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: {
    getState: () => ({ dirtyTabIds: h.dirtyTabs, setTabDirty: vi.fn() }),
  },
}));

vi.mock("@/features/editor/editorSessionStore", () => ({
  useEditorSessionStore: {
    getState: () => ({ dirtyDocumentIds: h.dirtyTabs }),
  },
}));

vi.mock("@/features/foreshadow/foreshadowStore", () => ({
  useForeshadowStore: {
    getState: () => ({ load: h.loadForeshadows }),
  },
}));

vi.mock("@/features/chronicle/chronicleStore", () => ({
  useChronicleStore: {
    getState: () => ({ bumpRevision: h.bumpChronicle }),
  },
}));

vi.mock("@/features/plot-threads/plotThreadStore", () => ({
  usePlotThreadStore: {
    getState: () => ({ load: h.loadPlot }),
  },
}));

vi.mock("@/features/labels/labelStore", () => ({
  useLabelStore: {
    getState: () => ({ load: h.loadLabels }),
  },
}));

import {
  processExternalEventsForTest,
  stopExternalWriteFeed,
  startExternalWriteFeed,
  pollExternalWritesForTest,
  getExternalWriteCursorForTest,
} from "./externalWriteFeed";
import { registerExternalWriteProjectors } from "@/application/externalWrites/externalWriteProjectors";
import {
  registerExternalWriteTarget,
  useExternalWriteStore,
} from "./externalWriteStore";
import { holdConflict, KeepInterruptedError } from "./keepConflictHold";
import {
  mayRewriteDocument,
  registerDetailTarget,
  registerDetailValues,
} from "./externalWriteFeedRead";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import {
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import { PhaseVersionConflictError } from "@/features/codex/phaseOcc";
import { getRecorderSessionId } from "@/features/timelapse/recorder";

const editorStateKey = (key: DocumentKey): string => encodeDocumentKey(key);

const ev = (
  partial: Partial<{
    sequence: number;
    sessionId: string;
    domain: string;
    sceneId: string | null;
    entityType: string | null;
    entityId: string | null;
    opType: string;
    payload: string;
  }>,
) => ({
  id: 1,
  eventUid: "uid",
  projectId: "p1",
  sessionId: partial.sessionId ?? "other",
  sequence: partial.sequence ?? 1,
  domain: partial.domain ?? "codex",
  opType: partial.opType ?? "entry.create",
  entityType: partial.entityType ?? null,
  entityId: partial.entityId ?? null,
  sceneId: partial.sceneId ?? null,
  payload: partial.payload ?? "{}",
  timestamp: Date.now(),
  prevHash: "0",
  hash: "1",
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("externalWriteFeed fan-out", () => {
  beforeEach(() => {
    stopExternalWriteFeed();
    registerExternalWriteProjectors({
      reloadForeshadows: (projectId) => h.loadForeshadows(projectId),
      bumpChronicleRevision: () => h.bumpChronicle(),
      reloadPlotThreads: (projectId) => h.loadPlot(projectId),
      reloadLabels: (projectId) => h.loadLabels(projectId),
      reloadProjects: () => h.loadProjects(),
    });
    h.reloadTree.mockClear();
    h.loadCodex.mockClear();
    h.notifyCodexRelationsChanged.mockClear();
    h.loadSnippets.mockClear();
    h.loadForeshadows.mockClear();
    h.bumpChronicle.mockClear();
    h.loadPlot.mockClear();
    h.loadLabels.mockClear();
    h.loadProjects.mockClear();
    h.dirtyTabs = new Set();
    useExternalWriteStore.getState().clear();
    useGlobalHistoryStore.getState().clear();
    useInlineAiStore.getState().reset();
  });

  it("版からの本文復元はその場面だけに届き、版の作成は通知しない", async () => {
    const domain = "revision";
    await processExternalEventsForTest(
      [
        ev({ domain, opType: "content.restore", sceneId: "scene-file" }),
        ev({ domain, opType: "revision.create", sceneId: "other" }),
      ],
      "p1",
    );
    expect(useExternalWriteStore.getState().reloadNonce).toEqual({
      "tree:file:scene-file": 1,
    });
  });

  it.each(["undo", "redo"])(
    "年表の取り込みの %s でも一覧を再読する",
    async (action) => {
      await processExternalEventsForTest(
        [ev({ domain: "narrative", opType: `narrative.commit.${action}` })],
        "p1",
      );
      expect(h.bumpChronicle).toHaveBeenCalledTimes(1);
    },
  );

  it("場面の題・概要の tree 行だけでも木を再読する", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "tree",
          opType: "tree.node.patch",
          entityType: "tree_node",
          entityId: "s",
          sceneId: "s",
        }),
      ],
      "p1",
    );
    expect(h.reloadTree).toHaveBeenCalledExactlyOnceWith("p1");
  });

  it.each(["codex.renamePropagate", "codex.renameUndo"])(
    "%s と宛先の行が重なっても文書の再読は一度だけ",
    async (opType) => {
      const keys = [
        { kind: "tree", id: "s", storage: "database" },
        { kind: "codex", id: "c", phaseId: null },
        {
          kind: "codex",
          id: "detail-value:c:d",
          phaseId: null,
          draftOnly: true,
        },
      ] as const;
      const close = keys.map((key) => registerExternalWriteTarget(key));
      try {
        await processExternalEventsForTest(
          [
            ev({
              opType,
              entityType:
                opType === "codex.renameUndo" ? "codex_rename" : "codex_entry",
              entityId: "c",
            }),
            ev({
              sequence: 2,
              opType: "entry.update",
              entityType: "codex_entry",
              entityId: "c",
            }),
            ev({
              sequence: 3,
              domain: "editor",
              opType: "scene.content_update",
              entityType: "tree_batch",
              entityId: "s",
              sceneId: "s",
            }),
          ],
          "p1",
        );
        expect(useExternalWriteStore.getState().reloadNonce).toEqual(
          Object.fromEntries(keys.map((key) => [encodeDocumentKey(key), 1])),
        );
      } finally {
        close.forEach((dispose) => dispose());
      }
    },
  );

  it("reloads codex store on codex domain events", async () => {
    await processExternalEventsForTest([ev({ domain: "codex" })], "p1");
    expect(h.loadCodex).toHaveBeenCalledTimes(1);
  });

  it("notifies relation reload for codex relation change rows", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "codex",
          opType: "relation.create",
          entityType: "codex_relation",
        }),
      ],
      "p1",
    );
    expect(h.loadCodex).toHaveBeenCalledOnce();
    expect(h.notifyCodexRelationsChanged).toHaveBeenCalledOnce();
    expect(h.notifyCodexRelationsChanged).toHaveBeenCalledWith("p1");
  });

  it("無効になった tick では関係の読み直しを通知しない", async () => {
    h.loadCodex.mockImplementationOnce(async () => {
      stopExternalWriteFeed();
    });

    await processExternalEventsForTest(
      [
        ev({
          domain: "codex",
          opType: "relation.create",
          entityType: "codex_relation",
        }),
      ],
      "p1",
    );

    expect(h.notifyCodexRelationsChanged).not.toHaveBeenCalled();
  });

  it("Codex の読込みに通知の有効性を渡す", async () => {
    await processExternalEventsForTest([ev({ domain: "codex" })], "p1");
    expect(h.loadCodex).toHaveBeenCalledWith({
      afterWrite: expect.any(Function),
      propagateError: true,
      forFeed: true,
    });
    const [{ afterWrite }] = h.loadCodex.mock.calls[0];
    expect(afterWrite()).toBe(true);
    stopExternalWriteFeed();
    expect(afterWrite()).toBe(false);
  });

  it("reloads tree on grid domain events", async () => {
    await processExternalEventsForTest([ev({ domain: "grid" })], "p1");
    expect(h.reloadTree).toHaveBeenCalledWith("p1");
  });

  it("reloads foreshadow store on foreshadow domain events", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "foreshadow",
          opType: "foreshadow.create",
          entityType: "foreshadow",
          entityId: "f1",
        }),
      ],
      "p1",
    );
    expect(h.loadForeshadows).toHaveBeenCalledWith("p1");
  });

  it("bumps chronicle revision on event (chronicle) domain events", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          opType: "event.create",
          entityType: "event",
          entityId: "e1",
        }),
      ],
      "p1",
    );
    expect(h.bumpChronicle).toHaveBeenCalledTimes(1);
  });

  it("fans an initial Chronicle bulk row out to tree, documents, and every affected history", async () => {
    h.dirtyTabs.add("event-lane");
    useGlobalHistoryStore.getState().push({
      kind: "chronicle",
      label: "mixed bulk",
      affectedEntities: [
        { kind: "chronicle", entityId: "event-delete" },
        { kind: "chronicle", entityId: "event-lane" },
        { kind: "scenes", entityId: "scene-pov" },
      ],
      undo: async () => {},
      redo: async () => {},
    });
    for (const entityId of ["relation-cause", "unrelated-event"]) {
      useGlobalHistoryStore.getState().push({
        kind: "chronicle",
        label: entityId,
        entityId,
        undo: async () => {},
        redo: async () => {},
      });
    }

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "chronicle_bulk",
          entityId: "bulk-journal",
          opType: "chronicle.bulk",
          payload: JSON.stringify({
            operations: [
              { kind: "eventDelete", eventId: "event-delete" },
              { kind: "eventSetLane", eventId: "event-lane" },
              { kind: "sceneSetPov", sceneId: "scene-pov" },
            ],
            eventIds: ["event-delete", "event-lane"],
            sceneIds: ["scene-pov"],
            relatedEventIds: ["relation-cause"],
          }),
        }),
      ],
      "p1",
    );

    expect(h.reloadTree).toHaveBeenCalledOnce();
    expect(h.reloadTree).toHaveBeenCalledWith("p1");
    expect(h.bumpChronicle).toHaveBeenCalledOnce();
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({ kind: "chronicle-event", id: "event-delete" })
      ],
    ).toBe(1);
    expect(useExternalWriteStore.getState().conflicts).toEqual([
      expect.objectContaining({
        documentKey: { kind: "chronicle-event", id: "event-lane" },
        opType: "event.update",
        entityId: "event-lane",
      }),
    ]);
    expect(
      useGlobalHistoryStore.getState().past.map((command) => command.entityId),
    ).toEqual(["unrelated-event"]);
  });

  it("fans an undo replay bulk row out with restored Event document semantics", async () => {
    h.dirtyTabs.add("event-restored");
    useGlobalHistoryStore.getState().push({
      kind: "chronicle",
      label: "stale restored event",
      entityId: "event-restored",
      undo: async () => {},
      redo: async () => {},
    });
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "stale scene",
      entityId: "scene-restored",
      undo: async () => {},
      redo: async () => {},
    });

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "chronicle_bulk",
          entityId: "bulk-journal",
          opType: "chronicle.bulk",
          payload: JSON.stringify({
            direction: "undo",
            operations: [
              { kind: "eventDelete", eventId: "event-restored" },
              { kind: "sceneClearDate", sceneId: "scene-restored" },
            ],
            eventIds: ["event-restored"],
            sceneIds: ["scene-restored"],
            relatedEventIds: [],
          }),
        }),
      ],
      "p1",
    );

    expect(h.reloadTree).toHaveBeenCalledWith("p1");
    expect(useExternalWriteStore.getState().conflicts).toEqual([
      expect.objectContaining({
        documentKey: { kind: "chronicle-event", id: "event-restored" },
        opType: "event.create",
        entityId: "event-restored",
      }),
    ]);
    expect(useGlobalHistoryStore.getState().past).toEqual([]);
  });

  it("reloads plot threads on plot domain events", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "plot",
      label: "stale plot edit",
      entityId: "plot-1",
      undo: async () => {},
      redo: async () => {},
    });
    useGlobalHistoryStore.getState().push({
      kind: "codex",
      label: "unrelated codex edit",
      entityId: "codex-1",
      undo: async () => {},
      redo: async () => {},
    });
    await processExternalEventsForTest(
      [
        ev({
          domain: "plot",
          entityType: "plot_thread",
          entityId: "plot-1",
          opType: "plot.update",
        }),
      ],
      "p1",
    );
    expect(h.loadPlot).toHaveBeenCalledWith("p1");
    expect(
      useGlobalHistoryStore.getState().past.map((command) => command.kind),
    ).toEqual(["codex"]);
  });

  it("ほかの窓の作品の保存で、作品の一覧を読み直す", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "project",
          opType: "project.meta.update",
          entityType: "project",
          entityId: "p1",
        }),
      ],
      "p1",
    );
    expect(h.loadProjects).toHaveBeenCalledOnce();
  });

  it("reloads labels on labels domain events", async () => {
    await processExternalEventsForTest(
      [ev({ domain: "labels", opType: "label.create" })],
      "p1",
    );
    expect(h.loadLabels).toHaveBeenCalledWith("p1");
  });

  it("pushes conflict for dirty editor scene", async () => {
    h.dirtyTabs.add("scene-1");
    await processExternalEventsForTest(
      [
        ev({
          domain: "editor",
          sceneId: "scene-1",
          entityType: "scene",
          entityId: "scene-1",
          opType: "body.update",
        }),
      ],
      "p1",
    );
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({
          kind: "tree",
          id: "scene-1",
          storage: "database",
        })
      ],
    ).toBeUndefined();
  });

  it("結び付けた場面は、file の key へ読み直しを知らせる", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "editor",
          sceneId: "scene-file",
          entityType: "scene",
          entityId: "scene-file",
          opType: "body.update",
        }),
      ],
      "p1",
    );
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({ kind: "tree", id: "scene-file", storage: "file" })
      ],
    ).toBeDefined();
  });

  it("bumps reload nonce for clean editor scene", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "editor",
          sceneId: "scene-2",
          entityType: "scene",
          entityId: "scene-2",
        }),
      ],
      "p1",
    );
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({
          kind: "tree",
          id: "scene-2",
          storage: "database",
        })
      ],
    ).toBe(1);
  });

  it("pushes conflict instead of reloading clean editor scene while inline AI is pending", async () => {
    useInlineAiStore.getState().startGeneration({
      commandId: "continue",
      mode: "insert",
      originalRange: null,
      originalText: "",
      insertPos: 1,
      abortController: new AbortController(),
    });
    useInlineAiStore.getState().finishGeneration("m");

    await processExternalEventsForTest(
      [
        ev({
          domain: "editor",
          sceneId: "scene-pending",
          entityType: "scene",
          entityId: "scene-pending",
          opType: "body.update",
        }),
      ],
      "p1",
    );

    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    expect(useExternalWriteStore.getState().conflicts[0]).toMatchObject({
      sceneId: "scene-pending",
      domain: "editor",
      opType: "body.update",
      entityId: "scene-pending",
    });
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({
          kind: "tree",
          id: "scene-pending",
          storage: "database",
        })
      ],
    ).toBeUndefined();
  });

  it("pushes conflict for dirty snippet tab", async () => {
    h.dirtyTabs.add("snippet-1");
    await processExternalEventsForTest(
      [
        ev({
          domain: "snippet",
          entityType: "snippet",
          entityId: "snippet-1",
          opType: "snippet.update",
        }),
      ],
      "p1",
    );
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    expect(useExternalWriteStore.getState().conflicts[0].sceneId).toBe(
      "snippet-1",
    );
  });

  it("bumps reload nonce for clean snippet tab", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "snippet",
          entityType: "snippet",
          entityId: "snippet-2",
          opType: "snippet.create",
        }),
      ],
      "p1",
    );
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({ kind: "snippet", id: "snippet-2" })
      ],
    ).toBe(1);
  });

  it("pushes a conflict for a dirty Chronicle Event editor", async () => {
    h.dirtyTabs.add("event-1");

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "event",
          entityId: "event-1",
          opType: "event.update",
        }),
      ],
      "p1",
    );

    expect(useExternalWriteStore.getState().conflicts).toEqual([
      expect.objectContaining({
        documentKey: { kind: "chronicle-event", id: "event-1" },
        sceneId: "event-1",
      }),
    ]);
  });

  it("reloads a clean Chronicle Event editor", async () => {
    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "event",
          entityId: "event-2",
          opType: "event.update",
        }),
      ],
      "p1",
    );

    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({ kind: "chronicle-event", id: "event-2" })
      ],
    ).toBe(1);
  });

  it("does not treat event relation metadata as a document-body change", async () => {
    h.dirtyTabs.add("event-relation");

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "event",
          entityId: "event-relation",
          opType: "event.relation_add",
        }),
      ],
      "p1",
    );

    expect(h.bumpChronicle).toHaveBeenCalledOnce();
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({ kind: "chronicle-event", id: "event-relation" })
      ],
    ).toBeUndefined();
  });

  it("invalidates stale Chronicle history for an externally updated event", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "chronicle",
      label: "stale event edit",
      entityId: "event-history",
      undo: async () => {},
      redo: async () => {},
    });

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "event",
          entityId: "event-history",
          opType: "event.update",
        }),
      ],
      "p1",
    );

    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
  });

  it("invalidates both event histories for an external causal relation change", async () => {
    for (const entityId of ["cause-event", "effect-event", "other-event"]) {
      useGlobalHistoryStore.getState().push({
        kind: "chronicle",
        label: entityId,
        entityId,
        undo: async () => {},
        redo: async () => {},
      });
    }

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "event",
          entityId: "cause-event",
          opType: "event.relation_add",
          payload: JSON.stringify({
            causeEventId: "cause-event",
            effectEventId: "effect-event",
          }),
        }),
      ],
      "p1",
    );

    expect(
      useGlobalHistoryStore.getState().past.map((command) => command.entityId),
    ).toEqual(["other-event"]);
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
  });

  it("invalidates counterpart relation history when an external event delete cascades relations", async () => {
    for (const entityId of ["deleted-event", "relation-cause", "other-event"]) {
      useGlobalHistoryStore.getState().push({
        kind: "chronicle",
        label: entityId,
        entityId,
        undo: async () => {},
        redo: async () => {},
      });
    }

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          entityType: "event",
          entityId: "deleted-event",
          opType: "event.delete",
          payload: JSON.stringify({
            relatedEventIds: ["relation-cause"],
          }),
        }),
      ],
      "p1",
    );

    expect(
      useGlobalHistoryStore.getState().past.map((command) => command.entityId),
    ).toEqual(["other-event"]);
  });

  it("invalidates the event and scene histories for an external stamp change", async () => {
    useGlobalHistoryStore.getState().push({
      kind: "chronicle",
      label: "event edit",
      entityId: "stamped-event",
      undo: async () => {},
      redo: async () => {},
    });
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "scene edit",
      entityId: "stamped-scene",
      undo: async () => {},
      redo: async () => {},
    });
    useGlobalHistoryStore.getState().push({
      kind: "scenes",
      label: "unrelated scene edit",
      entityId: "other-scene",
      undo: async () => {},
      redo: async () => {},
    });

    await processExternalEventsForTest(
      [
        ev({
          domain: "event",
          sceneId: "stamped-scene",
          entityType: "event",
          entityId: "stamped-event",
          opType: "event.stamp",
          payload: JSON.stringify({
            eventId: "stamped-event",
            sceneId: "stamped-scene",
          }),
        }),
      ],
      "p1",
    );

    expect(
      useGlobalHistoryStore.getState().past.map((command) => command.entityId),
    ).toEqual(["other-scene"]);
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
  });

  it.each([
    ["forward", "event.stamp", undefined],
    ["undo", "event.unstamp", "undo"],
    ["redo", "event.stamp", "redo"],
  ] as const)(
    "invalidates every scene history for a batch %s change",
    async (_phase, opType, direction) => {
      for (const entityId of [
        "batch-event",
        "batch-scene-a",
        "batch-scene-b",
        "other-scene",
      ]) {
        useGlobalHistoryStore.getState().push({
          kind: entityId === "batch-event" ? "chronicle" : "scenes",
          label: entityId,
          entityId,
          undo: async () => {},
          redo: async () => {},
        });
      }

      await processExternalEventsForTest(
        [
          ev({
            domain: "event",
            sceneId: null,
            entityType: "event",
            entityId: "batch-event",
            opType,
            payload: JSON.stringify({
              eventId: "batch-event",
              sceneIds: ["batch-scene-a", "batch-scene-b"],
              direction,
            }),
          }),
        ],
        "p1",
      );

      expect(
        useGlobalHistoryStore
          .getState()
          .past.map((command) => command.entityId),
      ).toEqual(["other-scene"]);
    },
  );

  it("degrades safely when external relation payload JSON is malformed", async () => {
    for (const entityId of ["cause-event", "effect-event"]) {
      useGlobalHistoryStore.getState().push({
        kind: "chronicle",
        label: entityId,
        entityId,
        undo: async () => {},
        redo: async () => {},
      });
    }

    await expect(
      processExternalEventsForTest(
        [
          ev({
            domain: "event",
            entityType: "event",
            entityId: "cause-event",
            opType: "event.relation_remove",
            payload: "{not-json",
          }),
        ],
        "p1",
      ),
    ).resolves.toBeUndefined();

    expect(
      useGlobalHistoryStore.getState().past.map((command) => command.entityId),
    ).toEqual(["effect-event"]);
  });

  const restoreNotice = (sequence: number) =>
    ev({
      sequence,
      domain: "revision",
      opType: "project.snapshot.restore",
      entityType: "project_snapshot",
      entityId: "snapshot",
    });

  const pushStep = (kind: "codex" | "tags") =>
    useGlobalHistoryStore.getState().push({
      kind,
      label: kind,
      undo: async () => {},
      redo: async () => {},
    });

  it("作品の復元の通知で、元に戻す段とやり直す段を両方消す", async () => {
    pushStep("codex");
    pushStep("tags");
    await useGlobalHistoryStore.getState().undo();
    expect(useGlobalHistoryStore.getState()).toMatchObject({
      canUndo: true,
      canRedo: true,
    });

    await processExternalEventsForTest([restoreNotice(5)], "p1");

    expect(useGlobalHistoryStore.getState()).toMatchObject({
      past: [],
      future: [],
      canUndo: false,
      canRedo: false,
    });
  });

  it("復元でない通知では、履歴を消さない", async () => {
    pushStep("tags");

    await processExternalEventsForTest(
      [
        ev({ domain: "revision", opType: "revision.create" }),
        ev({ sequence: 2, domain: "codex", opType: "entry.update" }),
      ],
      "p1",
    );

    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
  });

  it("同じ復元の通知を読み直しても、後から積んだ段は残る", async () => {
    await processExternalEventsForTest([restoreNotice(5)], "p1");
    pushStep("codex");

    await processExternalEventsForTest([restoreNotice(5)], "p1");

    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
  });

  it("次の復元の通知では、もう一度消す", async () => {
    await processExternalEventsForTest([restoreNotice(5)], "p1");
    pushStep("codex");

    await processExternalEventsForTest([restoreNotice(9)], "p1");

    expect(useGlobalHistoryStore.getState().past).toEqual([]);
  });

  it("同じ回の読み直しが失敗しても、復元の通知の分は消えている", async () => {
    pushStep("codex");
    h.loadCodex.mockRejectedValueOnce(new Error("not reloaded"));

    await expect(
      processExternalEventsForTest(
        [restoreNotice(5), ev({ sequence: 6, domain: "codex" })],
        "p1",
      ),
    ).rejects.toThrow("not reloaded");

    expect(useGlobalHistoryStore.getState().past).toEqual([]);
  });

  it("feed を開き直すと、前に消した復元の通知を覚えていない", async () => {
    await processExternalEventsForTest([restoreNotice(5)], "p1");
    stopExternalWriteFeed();
    pushStep("codex");

    await processExternalEventsForTest([restoreNotice(5)], "p1");

    expect(useGlobalHistoryStore.getState().past).toEqual([]);
  });

  it.each(["undo", "redo"] as const)(
    "段の再生を待つ間の復元の通知は、再生中の印を変えず、終わった後も段を残さない（%s）",
    async (direction) => {
      const history = useGlobalHistoryStore.getState;
      const gate = deferred<void>();
      history().push({
        kind: "codex",
        label: "codex",
        undo: () => (direction === "undo" ? gate.promise : Promise.resolve()),
        redo: () => gate.promise,
      });
      if (direction === "redo") await history().undo();
      const replay = history()[direction]();
      expect(history().isReplaying).toBe(true);

      const notice = processExternalEventsForTest([restoreNotice(5)], "p1");
      expect(history()).toMatchObject({
        isReplaying: true,
        past: [],
        future: [],
      });
      gate.resolve();
      await Promise.all([replay, notice]);

      expect(history()).toMatchObject({
        isReplaying: false,
        past: [],
        future: [],
        canUndo: false,
        canRedo: false,
      });
    },
  );

  it("移動の再生中に保留した段は、復元の通知の後には積まない", async () => {
    const history = useGlobalHistoryStore.getState;
    const gate = deferred<void>();
    history().push({
      kind: "scenes",
      label: "move",
      treeMove: true,
      undo: () => gate.promise,
      redo: async () => {},
    });
    const replay = history().undo();
    await vi.waitFor(() => expect(history().duringMove).toBeDefined());
    expect(
      history().duringMove?.push({
        kind: "codex",
        label: "held",
        undo: async () => {},
        redo: async () => {},
      }),
    ).toBe(true);

    const notice = processExternalEventsForTest([restoreNotice(5)], "p1");
    gate.resolve();
    await Promise.all([replay, notice]);

    expect(history()).toMatchObject({ past: [], future: [] });
  });
});

// A stalled db_execute (e.g. the change_events poll firing while the native save
// dialog blocks IPC during timelapse export) hits ipcQueue's 10s timeout and
// rejects. pollTick is fired via `void pollTick()` in setInterval, so an
// unguarded reject escapes as a [Global] unhandled rejection. pollTick must
// swallow it and retain the cursor for the next tick.
describe("externalWriteFeed pollTick resilience", () => {
  beforeEach(() => {
    stopExternalWriteFeed();
    h.dbReject = false;
    h.dbRejectMessage = "IPC timeout after 10000ms: db_execute";
    h.dbResponses = [];
    useGlobalHistoryStore.getState().clear();
  });

  it("does not reject when the poll's DB read fails (IPC timeout)", async () => {
    // Arm the poller for project p1 without touching db (processExternalEventsForTest
    // sets state.projectId directly), then make the next DB read reject.
    await processExternalEventsForTest([], "p1");
    h.dbReject = true;

    await expect(pollExternalWritesForTest()).resolves.toBeUndefined();
    // Cursor is never advanced on the failing path, so the next tick retries.
    expect(getExternalWriteCursorForTest()).toBe(0);
  });

  it("作品の一覧を読めない回は位置を進めず、次の回でもう一度扱う", async () => {
    registerExternalWriteProjectors({
      reloadForeshadows: (projectId) => h.loadForeshadows(projectId),
      bumpChronicleRevision: () => h.bumpChronicle(),
      reloadPlotThreads: (projectId) => h.loadPlot(projectId),
      reloadLabels: (projectId) => h.loadLabels(projectId),
      reloadProjects: () => h.loadProjects(),
    });
    await processExternalEventsForTest([], "p1");
    h.loadProjects.mockClear();
    h.loadProjects.mockRejectedValueOnce(new Error("not reloaded"));
    const row = ev({
      sequence: 3,
      domain: "project",
      entityType: "project",
      entityId: "p1",
    });

    h.dbResponses.push([row]);
    await pollExternalWritesForTest();
    expect(getExternalWriteCursorForTest()).toBe(0);

    h.dbResponses.push([row]);
    await pollExternalWritesForTest();
    expect(h.loadProjects).toHaveBeenCalledTimes(2);
    expect(getExternalWriteCursorForTest()).toBe(3);
  });

  it("skips an identity-correction row without blocking later feed updates", async () => {
    registerExternalWriteProjectors({
      reloadForeshadows: (projectId) => h.loadForeshadows(projectId),
      bumpChronicleRevision: () => h.bumpChronicle(),
      reloadPlotThreads: (projectId) => h.loadPlot(projectId),
      reloadLabels: (projectId) => h.loadLabels(projectId),
      reloadProjects: () => h.loadProjects(),
    });
    await processExternalEventsForTest([], "p1");
    h.loadCodex.mockClear();
    h.dbResponses.push([
      ev({
        sequence: 1,
        domain: "identity-correction",
        opType: "rule.revise",
        sceneId: null,
        payload: JSON.stringify({
          ruleRevisionId: "r1",
          kind: "must-link-surface",
        }),
      }),
      ev({
        sequence: 2,
        domain: "codex",
        entityType: "codex_entry",
        entityId: "after-identity-correction",
      }),
    ]);

    await expect(pollExternalWritesForTest()).resolves.toBeUndefined();
    expect(h.loadCodex).toHaveBeenCalledTimes(1);
    expect(getExternalWriteCursorForTest()).toBe(2);
  });

  // DA-2b (Negative (11); DR-DA2-29 P3-5, DR-DA2B-R5): the change_events read
  // is an own-data-read; its D2a refusal is temporary from activation stage 2
  // to 7. The poll keeps its cursor and retries a bounded number of times,
  // then stops (never an endless retry).
  it("retries D2a refusals with the cursor kept, then stops after the bound", async () => {
    await processExternalEventsForTest([], "p1");
    h.dbReject = true;
    h.dbRejectMessage =
      "db_execute rejected: D2A_EGRESS_DENIED: plaintext-publication: route db_execute is unavailable in profile local-only mode";
    for (let i = 0; i < 159; i++) await pollExternalWritesForTest();
    // Still polling: once reads are allowed again, the kept range arrives.
    h.dbReject = false;
    h.dbResponses.push([
      ev({
        domain: "codex",
        entityType: "codex_entry",
        entityId: "after-stage-7",
      }),
    ]);
    await pollExternalWritesForTest();
    expect(h.loadCodex).toHaveBeenCalled();

    // A success resets the count; 160 refusals in a row stop the feed.
    h.loadCodex.mockClear();
    h.dbReject = true;
    for (let i = 0; i < 160; i++) await pollExternalWritesForTest();
    h.dbReject = false;
    h.dbResponses.push([
      ev({ domain: "codex", entityType: "codex_entry", entityId: "late" }),
    ]);
    await pollExternalWritesForTest();
    expect(h.loadCodex).not.toHaveBeenCalled();
  });

  // A tick that was in flight when the project switched is stale: its D2a
  // refusal must not spend the new feed's bounded budget (reviewer F-7).
  it("does not count a stale tick's D2a refusal against the new feed", async () => {
    const denial =
      "db_execute rejected: D2A_EGRESS_DENIED: plaintext-publication: route db_execute is unavailable in profile local-only mode";
    await processExternalEventsForTest([], "p1");
    let rejectOld!: (error: unknown) => void;
    h.dbResponses.push(
      new Promise<unknown[]>((_, reject) => {
        rejectOld = reject;
      }),
    );
    const oldTick = pollExternalWritesForTest();

    // The project switches while the old tick waits for its read.
    stopExternalWriteFeed();
    await processExternalEventsForTest([], "p2");
    rejectOld(new Error(denial));
    await oldTick;

    // The new feed still has its whole budget: 159 refusals do not stop it.
    h.dbReject = true;
    h.dbRejectMessage = denial;
    for (let i = 0; i < 159; i++) await pollExternalWritesForTest();
    h.dbReject = false;
    h.dbResponses.push([
      ev({ domain: "codex", entityType: "codex_entry", entityId: "p2-late" }),
    ]);
    await pollExternalWritesForTest();
    expect(h.loadCodex).toHaveBeenCalled();
    h.loadCodex.mockClear();
  });

  it("retains local history when a self-write reaches the poll boundary", async () => {
    await processExternalEventsForTest([], "p1");
    const writerSessionId = getRecorderSessionId();
    useGlobalHistoryStore.getState().push({
      kind: "codex",
      label: "local codex edit",
      entityId: "self-write",
      undo: async () => {},
      redo: async () => {},
    });
    h.dbResponses.push([
      ev({
        domain: "codex",
        entityType: "codex_entry",
        entityId: "self-write",
        sessionId: writerSessionId,
      }),
    ]);

    await pollExternalWritesForTest();

    expect(h.loadCodex).not.toHaveBeenCalled();
    expect(
      useGlobalHistoryStore.getState().past.map((command) => command.entityId),
    ).toEqual(["self-write"]);
  });

  it("drops an old Project poll after stop/start without fan-out or cursor corruption", async () => {
    const oldRows = deferred<ReturnType<typeof ev>[]>();
    let oldPoll: Promise<void> | null = null;
    try {
      h.dbResponses.push([]);
      await startExternalWriteFeed("project-a");

      h.dbResponses.push(oldRows.promise);
      oldPoll = pollExternalWritesForTest();
      await vi.waitFor(() => expect(h.dbResponses).toHaveLength(0));

      h.dbResponses.push([{ sequence: 4 }]);
      await startExternalWriteFeed("project-b");
      h.dbResponses.push([
        {
          ...ev({ sequence: 5, domain: "codex" }),
          projectId: "project-b",
        },
      ]);
      await pollExternalWritesForTest();

      expect(h.loadCodex).toHaveBeenCalledOnce();
      expect(getExternalWriteCursorForTest()).toBe(5);

      oldRows.resolve([
        {
          ...ev({ sequence: 99, domain: "grid" }),
          projectId: "project-a",
        },
      ]);
      await oldPoll;

      expect(h.reloadTree).not.toHaveBeenCalled();
      expect(getExternalWriteCursorForTest()).toBe(5);
    } finally {
      oldRows.resolve([]);
      await Promise.allSettled(oldPoll ? [oldPoll] : []);
      stopExternalWriteFeed();
    }
  });

  it("ignores a stale initial cursor read after a later feed start wins", async () => {
    const oldTail = deferred<Array<{ sequence: number }>>();
    let oldStart: Promise<void> | null = null;
    try {
      h.dbResponses.push(oldTail.promise);
      oldStart = startExternalWriteFeed("project-a");
      await vi.waitFor(() => expect(h.dbResponses).toHaveLength(0));

      h.dbResponses.push([{ sequence: 7 }]);
      await startExternalWriteFeed("project-b");
      expect(getExternalWriteCursorForTest()).toBe(7);

      oldTail.resolve([{ sequence: 99 }]);
      await oldStart;
      expect(getExternalWriteCursorForTest()).toBe(7);
    } finally {
      oldTail.resolve([]);
      await Promise.allSettled(oldStart ? [oldStart] : []);
      stopExternalWriteFeed();
    }
  });
});

// Importing this module registers handleUndoConflict via setUndoConflictHandler
// (a top-level side effect). These tests pin that the conflict-surfacing logic —
// moved out of globalHistoryStore to break the projectStore↔treeStore import
// cycle — still fires. (This file has been the site of two regressions across
// three touches; the feature was previously asserted only by "body copied
// correctly", never by a test.)
describe("undo version-conflict surfacing (registered handler)", () => {
  beforeEach(() => {
    h.dirtyTabs = new Set();
    useExternalWriteStore.getState().clear();
    useGlobalHistoryStore.getState().clear();
  });

  function pushConflicting(entityId: string) {
    useGlobalHistoryStore.getState().push({
      kind: "codex",
      label: "stale",
      entityId,
      undo: async () => {
        throw new Error(
          `codex entry '${entityId}' version 2 conflict during journal restore`,
        );
      },
      redo: async () => {},
    });
  }

  function pushConflictingChronicle(entityId: string) {
    useGlobalHistoryStore.getState().push({
      kind: "chronicle",
      label: "stale event",
      entityId,
      undo: async () => {
        throw new Error(
          `event '${entityId}' version 2 conflict during journal restore`,
        );
      },
      redo: async () => {},
    });
  }

  it("帯を出す時も、段が外れた知らせを一緒に出す", async () => {
    const warning = vi.spyOn(toast, "warning");
    h.dirtyTabs.add("entry-1");
    pushConflicting("entry-1");
    await useGlobalHistoryStore.getState().undo();

    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      i18next.t("history.droppedByConflict", { label: "stale" }),
      { id: HISTORY_DROPPED_TOAST_ID },
    );
    warning.mockRestore();
  });

  it("pushes a conflict banner when the entity's tab is dirty", async () => {
    h.dirtyTabs.add("entry-1");
    pushConflicting("entry-1");
    await useGlobalHistoryStore.getState().undo();

    const conflicts = useExternalWriteStore.getState().conflicts;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      sceneId: "entry-1",
      domain: "codex",
      opType: "undo.version_conflict",
      entityId: "entry-1",
    });
    // Conflict drops only the failed entry; history is not wiped.
    expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
  });

  it("bumps reload nonce (no banner) when the entity's tab is clean", async () => {
    pushConflicting("entry-2");
    await useGlobalHistoryStore.getState().undo();

    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
    expect(
      useExternalWriteStore.getState().reloadNonce[
        editorStateKey({ kind: "codex", id: "entry-2", phaseId: null })
      ],
    ).toBe(1);
  });

  it("surfaces a Chronicle undo conflict against the exact event document", async () => {
    h.dirtyTabs.add("event-undo");
    pushConflictingChronicle("event-undo");
    await useGlobalHistoryStore.getState().undo();

    expect(useExternalWriteStore.getState().conflicts).toEqual([
      expect.objectContaining({
        documentKey: { kind: "chronicle-event", id: "event-undo" },
        sceneId: "event-undo",
        domain: "event",
        opType: "undo.version_conflict",
      }),
    ]);
  });

  it("surfaces and retains a Phase undo conflict against the exact Phase document", async () => {
    const documentKey: DocumentKey = {
      kind: "codex",
      id: "entry-phase",
      phaseId: "phase-undo",
    };
    h.dirtyTabs.add("entry-phase");
    useGlobalHistoryStore.getState().push({
      kind: "phase",
      label: "stale phase",
      entityId: "phase-undo",
      documentKey,
      retainOnVersionConflict: true,
      undo: async () => {
        throw new PhaseVersionConflictError("phase-undo");
      },
      redo: async () => {},
    });

    await useGlobalHistoryStore.getState().undo();

    expect(useExternalWriteStore.getState().conflicts).toEqual([
      expect.objectContaining({
        documentKey,
        sceneId: "entry-phase",
        domain: "codex",
        opType: "undo.version_conflict",
        entityId: "phase-undo",
      }),
    ]);
    expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
    expect(useGlobalHistoryStore.getState().future).toEqual([]);
  });
});

describe("「保持」の途中の未通知の行の照合", () => {
  const scene: DocumentKey = { kind: "tree", id: "s1", storage: "database" };
  const conflicts = () => useExternalWriteStore.getState().conflicts;
  const push = () =>
    useExternalWriteStore.getState().pushConflict({
      documentKey: scene,
      sceneId: "s1",
      domain: "editor",
      opType: "doc.step",
      entityId: "s1",
    });
  const row = (sequence: number, partial: Parameters<typeof ev>[0] = {}) =>
    ev({
      sequence,
      domain: "editor",
      sceneId: "s1",
      opType: "doc.step",
      entityType: null,
      entityId: null,
      ...partial,
    });
  const interrupted = (run: Promise<void>) =>
    expect(run).rejects.toBeInstanceOf(KeepInterruptedError);

  beforeEach(async () => {
    stopExternalWriteFeed();
    registerExternalWriteProjectors({
      reloadForeshadows: async () => {},
      bumpChronicleRevision: () => {},
      reloadPlotThreads: async () => {},
      reloadLabels: async () => {},
      reloadProjects: async () => {},
    });
    h.dirtyTabs = new Set(["s1"]);
    h.reads = [];
    h.table = [row(4)];
    await startExternalWriteFeed("p1");
    push();
  });
  afterEach(() => {
    stopExternalWriteFeed();
    useExternalWriteStore.getState().clear();
    h.dirtyTabs = new Set();
    h.dbReject = false;
    h.table = null;
  });

  it("押した時の位置から、ほかの session の行の宛先だけを読む（payload は読まない）", async () => {
    await holdConflict(scene).confirmRead();
    expect(h.reads).toEqual([
      {
        columns: [
          "sequence",
          "sessionId",
          "domain",
          "opType",
          "entityType",
          "entityId",
          "sceneId",
        ],
        sql: '("change_events"."project_id" = ? and "change_events"."sequence" > ? and "change_events"."session_id" <> ?)',
        params: ["p1", 4, getRecorderSessionId()],
      },
    ]);
  });

  it("保持の宛先読みも登録済みの別欄だけを除き、組にならない項目通知は除かない", async () => {
    const key = {
      kind: "codex",
      id: "detail-override:ph1:d1",
      phaseId: null,
      draftOnly: true,
    } as const;
    const close = registerDetailTarget({
      key,
      entryId: "c1",
      definitionId: "d1",
      dirty: () => true,
      compare: vi.fn(),
    });
    const unregister = registerDetailValues({
      projectId: "p1",
      entryId: "c1",
      byValueId: new Map([["v2", "d2"]]),
    });
    try {
      useExternalWriteStore.getState().pushConflict({
        documentKey: key,
        sceneId: key.id,
        domain: "codex",
        opType: "phase.update",
        entityId: "ph1",
      });
      const value = entity("detail", "v2", "detail.value.upsert");
      const entry = entity("codex_entry", "c1", "entry.update");
      h.table!.push(value, { ...entry, sequence: 10 });
      const held = holdConflict(key);
      await held.confirmRead();
      expect(h.reads).toHaveLength(1);
      expect(h.reads[0].columns).not.toContain("payload");
      h.table!.push({ ...value, sequence: 11 }, { ...entry, sequence: 13 });
      await interrupted(held.confirmRead());
    } finally {
      unregister();
      close();
    }
  });

  it("未通知の行で 1 回だけ取りやめ、帯の配列は変えず、押し直しと後の poll では止めない", async () => {
    const shown = conflicts();
    h.table!.push(row(5));
    await interrupted(holdConflict(scene).confirmRead());
    expect(conflicts()).toBe(shown);
    const again = holdConflict(scene);
    await again.confirmRead();
    again.release();
    expect(conflicts()).toEqual([]);
    await pollExternalWritesForTest();
    expect(getExternalWriteCursorForTest()).toBe(5);
    expect(conflicts()).toEqual([]);
    h.table!.push(row(6));
    await pollExternalWritesForTest();
    expect(conflicts()).toHaveLength(1);
  });

  it.each([
    ["帯を積まない経路（dirty でない）", {}],
    [
      "宛先に入らない行（列の更新）",
      { domain: "tree", opType: "scene.update" },
    ],
  ])(
    "押した後に poll が通り過ぎた行でも取りやめる：%s",
    async (_label, partial) => {
      h.dirtyTabs = new Set();
      const held = holdConflict(scene);
      await held.confirmRead();
      h.table!.push(row(5, partial));
      await pollExternalWritesForTest();
      expect(getExternalWriteCursorForTest()).toBe(5);
      await interrupted(held.confirmRead());
    },
  );

  it("自分の session の行と、別の文書の行では取りやめない", async () => {
    h.table!.push(
      row(5, { sessionId: getRecorderSessionId() }),
      row(6, { sceneId: "s2" }),
    );
    await holdConflict(scene).confirmRead();
    await interrupted(holdConflict({ ...scene, id: "s2" }).confirmRead());
  });

  it("読めなければ通さず、停止・作品の切替は知らせない失敗にし、feed が無ければ今までどおり通す", async () => {
    h.dbReject = true;
    await expect(holdConflict(scene).confirmRead()).rejects.toThrow(
      "IPC timeout",
    );
    h.dbReject = false;

    const switched = holdConflict(scene).confirmRead();
    stopExternalWriteFeed();
    await expect(switched).rejects.toBeInstanceOf(AlreadyNotifiedSaveError);
    await expect(switched).rejects.not.toBeInstanceOf(KeepInterruptedError);

    push();
    await holdConflict(scene).confirmRead();
  });

  const codex: DocumentKey = { kind: "codex", id: "c1", phaseId: null };
  const phase: DocumentKey = { kind: "codex", id: "c1", phaseId: "ph1" };
  const snippet: DocumentKey = { kind: "snippet", id: "n1" };
  const event: DocumentKey = { kind: "chronicle-event", id: "e1" };
  const entity = (entityType: string, entityId: string, opType: string) =>
    row(9, { domain: "codex", sceneId: null, entityType, entityId, opType });
  it("保持中の未読の codex_tags は同じ項目の保持だけを一度止める", async () => {
    const held = holdConflict(codex);
    h.table!.push(entity("codex_tags", "c1", "codex.tags.set"));
    await holdConflict(phase).confirmRead();
    await holdConflict({ ...codex, id: "c2" }).confirmRead();
    await interrupted(held.confirmRead());
    expect(conflicts().at(-1)).toMatchObject({
      documentKey: codex,
      opType: "codex.tags.set",
    });
    await holdConflict(codex).confirmRead();
  });

  it.each([
    [codex, entity("codex_entry", "c1", "entry.update"), true],
    [codex, entity("codex_entry", "c2", "entry.update"), false],
    [codex, entity("phase", "ph1", "phase.update"), false],
    [phase, entity("phase", "ph1", "phase.update"), true],
    [phase, entity("codex_entry", "c1", "entry.update"), false],
    [snippet, entity("snippet", "n1", "snippet.update"), true],
    [snippet, entity("snippet", "n2", "snippet.update"), false],
    [event, entity("event", "e1", "event.update"), true],
    [event, entity("event", "e1", "event.link"), false],
    [scene, row(9, { domain: "revision", opType: "scene.restore" }), true],
    [scene, row(9, { domain: "codex", opType: "codex.update" }), false],
    ...[
      "codex.renamePropagate",
      "codex.renameUndo",
      "project.snapshot.restore",
      "narrative.commit.apply",
      "narrative.commit.undo",
      "narrative.commit.redo",
    ].map((opType) => [snippet, entity("other", "x", opType), true] as const),
  ] as const)("宛先の判定 %#", (document, target, expected) => {
    expect(mayRewriteDocument(target, document)).toBe(expected);
  });
});
