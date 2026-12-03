// @vitest-environment happy-dom
/**
 * 改名の波及の適用（forward／undo／redo）の後、開いている面へ書込みを知らせる。
 * 項目の版は codex-content／summary／notes で進む（native は項目の集約で版を数える）ので、
 * その項目の面（中央・詳細欄）に通知して、保存済みの面は版を取り直し、未保存の面は
 * 本文を保って衝突の帯を出す。codex-detail などは別の版なので通知しない。
 * 場面（tree_nodes）の版は scene-body／node-title／node-synopsis で進む（1 件ごとに +1）ので、
 * その場面の面（tree の DocumentKey）にも同じ契約で通知する。file-backed の場面は storage "file"。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  notify: vi.fn(),
  currentProjectId: "project-1",
}));

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: h.invoke,
}));

vi.mock("@/features/timelapse/bodyWriteMode", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/timelapse/bodyWriteMode")
  >()),
  // fence と genesis の待ちは見ない。commit → project の順だけを写す。
  runTimelapseBodyReplacement: async (
    _input: unknown,
    callbacks: {
      commit(): Promise<unknown>;
      project(committed: unknown): Promise<unknown>;
    },
  ) => callbacks.project(await callbacks.commit()),
}));

vi.mock("@/features/timelapse/recorder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/timelapse/recorder")>()),
  getRecorderSessionId: () => "session-1",
}));

vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: h.notify,
}));

vi.mock("@/features/project/projectStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/project/projectStore")>()),
  getCurrentProjectId: () => h.currentProjectId,
}));

vi.mock("../mentionRescanQueue", () => ({ enqueueRescan: vi.fn() }));

import { useCodexStore } from "../codexStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { applyRenamePropagation } from "./renameEngine";
import type { RenameOccurrence, RenameSourceText } from "./detectOccurrences";

const PROJECT_ID = "project-1";

const pmDoc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

function occurrence(
  source: Omit<RenameSourceText, "text" | "refLabel" | "baseVersion"> &
    Partial<Pick<RenameSourceText, "text" | "baseVersion">>,
): RenameOccurrence {
  const text = source.text ?? "Alice met";
  return {
    source: {
      refLabel: "label",
      baseVersion: 3,
      text,
      ...source,
    },
    from: 0,
    to: 5,
    before: "",
    hit: "Alice",
    after: " met",
    ruby: false,
  } as RenameOccurrence;
}

const summaryOf = (refId: string) =>
  occurrence({ kind: "codex-summary", refId });
const contentOf = (refId: string) =>
  occurrence({
    kind: "codex-content",
    refId,
    rawContent: pmDoc("Alice met"),
    isRubyByOffset: Array(9).fill(false),
  });
const notesOf = (refId: string) =>
  occurrence({
    kind: "codex-notes",
    refId,
    rawContent: pmDoc("Alice met"),
    isRubyByOffset: Array(9).fill(false),
  });

const sceneBodyOf = (refId: string) =>
  occurrence({
    kind: "scene-body",
    refId,
    rawContent: pmDoc("Alice met"),
    isRubyByOffset: Array(9).fill(false),
  });
const sceneTitleOf = (refId: string) =>
  occurrence({ kind: "node-title", refId });
const sceneSynopsisOf = (refId: string) =>
  occurrence({ kind: "node-synopsis", refId });

const treeKey = (id: string, storage: "database" | "file" = "database") =>
  ({ kind: "tree", id, storage }) as const;
const treeNotification = (id: string) => ({
  domain: "tree",
  opType: "node.update",
  entityId: id,
});

function apply(selected: RenameOccurrence[], entryId = "e1") {
  return applyRenamePropagation({
    projectId: PROJECT_ID,
    entryId,
    oldName: "Alice",
    newName: "Bobby",
    selected,
  });
}

const notified = () =>
  h.notify.mock.calls.map(([key, notification]) => ({ key, notification }));

beforeEach(() => {
  h.invoke.mockReset();
  h.notify.mockReset();
  h.notify.mockReturnValue("reload");
  h.currentProjectId = PROJECT_ID;
  h.invoke.mockResolvedValue({
    maintenanceTransactionId: "tx-1",
    undoJournalId: "undo-1",
  });
  useTreeStore.setState({
    nodes: [],
    reloadTreeOrThrow: vi.fn(async () => {}),
  } as never);
  useCodexStore.setState({ loadEntries: vi.fn(async () => {}) } as never);
});

afterEach(() => {
  useGlobalHistoryStore.getState().clear();
});

describe("applyRenamePropagation の後の通知", () => {
  it("要約・本文・メモを書いた項目に、項目の書込みとして 1 回ずつ通知する", async () => {
    await apply([summaryOf("e1"), contentOf("e1"), notesOf("e1")]);
    expect(notified()).toEqual([
      {
        key: { kind: "codex", id: "e1", phaseId: null },
        notification: {
          domain: "codex",
          opType: "entry.update",
          entityId: "e1",
        },
      },
    ]);
  });

  it("書いた項目ごとに通知する（別の項目の要約も）", async () => {
    await apply([contentOf("e1"), summaryOf("e2")]);
    expect(notified().map((n) => n.key)).toEqual([
      { kind: "codex", id: "e1", phaseId: null },
      { kind: "codex", id: "e2", phaseId: null },
    ]);
  });

  it("codex-detail だけを書いた時は通知しない（別の版）", async () => {
    await apply([
      occurrence({
        kind: "codex-detail",
        refId: "e1",
        detailDefinitionId: "def-1",
      }),
    ]);
    expect(h.invoke).toHaveBeenCalledWith(
      "codex_rename_apply",
      expect.anything(),
    );
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("codex-relation-label だけを書いた時も通知しない", async () => {
    await apply([occurrence({ kind: "codex-relation-label", refId: "r1" })]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("undo でも、書き戻した項目に通知する", async () => {
    await apply([summaryOf("e1")]);
    h.notify.mockClear();
    await useGlobalHistoryStore.getState().undo();
    expect(h.invoke).toHaveBeenLastCalledWith(
      "codex_rename_undo",
      expect.anything(),
    );
    expect(notified().map((n) => n.key)).toEqual([
      { kind: "codex", id: "e1", phaseId: null },
    ]);
  });

  it("適用の後にプロジェクトが切り替わっていたら通知しない", async () => {
    h.invoke.mockImplementation(async () => {
      h.currentProjectId = "project-2";
      return { maintenanceTransactionId: "tx-1", undoJournalId: "undo-1" };
    });
    await apply([summaryOf("e1")]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("未保存の面（衝突になった）の本文は、写しで上書きしない", async () => {
    const key = { kind: "codex", id: "e1", phaseId: null } as const;
    const mirrored = vi.fn();
    const unsubscribe = useSceneContentStore
      .getState()
      .subscribe(key, mirrored);
    try {
      h.notify.mockReturnValue("conflict");
      await apply([contentOf("e1")]);
      expect(mirrored).not.toHaveBeenCalled();

      h.notify.mockReturnValue("reload");
      await apply([contentOf("e1")]);
      expect(mirrored).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
});

describe("applyRenamePropagation の後の通知（場面）", () => {
  it.each([
    ["scene-body", sceneBodyOf],
    ["node-title", sceneTitleOf],
    ["node-synopsis", sceneSynopsisOf],
  ])(
    "%s を書いた場面に、場面の書込みとして通知する（項目には通知しない）",
    async (_kind, make) => {
      await apply([make("s1")]);
      expect(notified()).toEqual([
        { key: treeKey("s1"), notification: treeNotification("s1") },
      ]);
    },
  );

  it("同じ場面に本文・題・概要を書いても、通知は 1 回だけ", async () => {
    await apply([sceneBodyOf("s1"), sceneTitleOf("s1"), sceneSynopsisOf("s1")]);
    expect(h.invoke).toHaveBeenCalledWith(
      "codex_rename_apply",
      expect.objectContaining({
        payload: expect.objectContaining({
          updates: [
            expect.objectContaining({ kind: "scene-body" }),
            expect.objectContaining({ kind: "node-title" }),
            expect.objectContaining({ kind: "node-synopsis" }),
          ],
        }),
      }),
    );
    expect(notified()).toEqual([
      { key: treeKey("s1"), notification: treeNotification("s1") },
    ]);
  });

  it("書いた場面ごとに通知する", async () => {
    await apply([sceneTitleOf("s1"), sceneBodyOf("s2"), sceneSynopsisOf("s1")]);
    expect(notified().map((n) => n.key)).toEqual([
      treeKey("s1"),
      treeKey("s2"),
    ]);
  });

  it("項目と場面の両方を書いた時は、両方に通知する", async () => {
    await apply([contentOf("e1"), sceneBodyOf("s1"), sceneTitleOf("s2")]);
    expect(notified()).toEqual([
      {
        key: { kind: "codex", id: "e1", phaseId: null },
        notification: {
          domain: "codex",
          opType: "entry.update",
          entityId: "e1",
        },
      },
      { key: treeKey("s1"), notification: treeNotification("s1") },
      { key: treeKey("s2"), notification: treeNotification("s2") },
    ]);
  });

  it("場面と一緒に codex-detail を書いた時は、場面だけに通知する", async () => {
    await apply([
      occurrence({
        kind: "codex-detail",
        refId: "e1",
        detailDefinitionId: "def-1",
      }),
      sceneTitleOf("s1"),
    ]);
    expect(notified().map((n) => n.key)).toEqual([treeKey("s1")]);
  });

  it("undo と redo でも、書き戻した（書き直した）場面に通知する", async () => {
    await apply([sceneBodyOf("s1"), sceneTitleOf("s1")]);
    h.notify.mockClear();

    await useGlobalHistoryStore.getState().undo();
    expect(h.invoke).toHaveBeenLastCalledWith(
      "codex_rename_undo",
      expect.anything(),
    );
    expect(notified().map((n) => n.key)).toEqual([treeKey("s1")]);

    h.notify.mockClear();
    await useGlobalHistoryStore.getState().redo();
    expect(h.invoke).toHaveBeenLastCalledWith(
      "codex_rename_apply",
      expect.anything(),
    );
    expect(notified().map((n) => n.key)).toEqual([treeKey("s1")]);
  });

  it("適用の後にプロジェクトが切り替わっていたら、場面にも通知しない", async () => {
    h.invoke.mockImplementation(async () => {
      h.currentProjectId = "project-2";
      return { maintenanceTransactionId: "tx-1", undoJournalId: "undo-1" };
    });
    await apply([sceneTitleOf("s1")]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("file-backed の場面（外部 file に結ばれた場面）は storage が file の key で通知する", async () => {
    useTreeStore.setState({
      nodes: [
        { id: "s-file", sourceUri: "external-root://r/a.md" },
        { id: "s-mount", sourceUri: "external-root://r/.mount" },
        { id: "s-plain", sourceUri: null },
      ],
    } as never);
    await apply([
      sceneTitleOf("s-file"),
      sceneTitleOf("s-mount"),
      sceneTitleOf("s-plain"),
      sceneTitleOf("s-unknown"),
    ]);
    expect(notified().map((n) => n.key)).toEqual([
      treeKey("s-file", "file"),
      treeKey("s-mount"),
      treeKey("s-plain"),
      treeKey("s-unknown"),
    ]);
  });

  it("未保存の場面（衝突になった）の本文は、写しで上書きしない", async () => {
    const mirrored = vi.fn();
    const unsubscribe = useSceneContentStore
      .getState()
      .subscribe(treeKey("s1"), mirrored);
    try {
      h.notify.mockReturnValue("conflict");
      await apply([sceneBodyOf("s1")]);
      expect(mirrored).not.toHaveBeenCalled();

      h.notify.mockReturnValue("reload");
      await apply([sceneBodyOf("s1")]);
      expect(mirrored).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("undo でも、衝突した場面には写しを当てない", async () => {
    const mirrored = vi.fn();
    const unsubscribe = useSceneContentStore
      .getState()
      .subscribe(treeKey("s1"), mirrored);
    try {
      await apply([sceneBodyOf("s1")]);
      expect(mirrored).toHaveBeenCalledTimes(1);

      h.notify.mockReturnValue("conflict");
      await useGlobalHistoryStore.getState().undo();
      expect(mirrored).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });

  it("場面の衝突は項目の写しを止めず、項目の衝突は場面の写しを止めない", async () => {
    const codexMirrored = vi.fn();
    const treeMirrored = vi.fn();
    const codexKey = { kind: "codex", id: "e1", phaseId: null } as const;
    const offCodex = useSceneContentStore
      .getState()
      .subscribe(codexKey, codexMirrored);
    const offTree = useSceneContentStore
      .getState()
      .subscribe(treeKey("s1"), treeMirrored);
    try {
      // 場面だけが衝突。
      h.notify.mockImplementation((key: { kind: string }) =>
        key.kind === "tree" ? "conflict" : "reload",
      );
      await apply([contentOf("e1"), sceneBodyOf("s1")]);
      expect(codexMirrored).toHaveBeenCalledTimes(1);
      expect(treeMirrored).not.toHaveBeenCalled();

      // 項目だけが衝突。
      h.notify.mockImplementation((key: { kind: string }) =>
        key.kind === "codex" ? "conflict" : "reload",
      );
      await apply([contentOf("e1"), sceneBodyOf("s1")]);
      expect(codexMirrored).toHaveBeenCalledTimes(1);
      expect(treeMirrored).toHaveBeenCalledTimes(1);
    } finally {
      offCodex();
      offTree();
    }
  });

  it("通知が投げても、他の面への通知と写しは止まらない", async () => {
    const mirrored = vi.fn();
    const unsubscribe = useSceneContentStore
      .getState()
      .subscribe(treeKey("s2"), mirrored);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      h.notify.mockImplementation((key: { id: string }) => {
        if (key.id === "s1") throw new Error("boom");
        return "reload";
      });
      await apply([sceneTitleOf("s1"), sceneBodyOf("s2")]);
      expect(notified().map((n) => n.key)).toEqual([
        treeKey("s1"),
        treeKey("s2"),
      ]);
      expect(mirrored).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      unsubscribe();
    }
  });
});
