// @vitest-environment happy-dom
/**
 * 改名の波及の適用（forward／undo／redo）の後、開いている面へ書込みを知らせる。
 * 項目の版は codex-content／summary／notes で進む（native は項目の集約で版を数える）ので、
 * その項目の面（中央・詳細欄）に通知して、保存済みの面は版を取り直し、未保存の面は
 * 本文を保って衝突の帯を出す。codex-detail などは別の版なので通知しない。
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
  useTreeStore.setState({ reloadTreeOrThrow: vi.fn(async () => {}) } as never);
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
