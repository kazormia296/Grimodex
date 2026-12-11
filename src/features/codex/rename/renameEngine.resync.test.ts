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
  runOrdinaryTimelapseBodyReplacement: async (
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

import { summaryPlain } from "@/../electron/shared/summaryDocument";
import { useCodexStore } from "../codexStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import {
  applyRenamePropagation,
  prepareRenamePropagation,
} from "./renameEngine";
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

it("概要の表示文字だけを検出し、forward と Undo は平文を渡す", async () => {
  const marked = (text: string) =>
    JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text,
              marks: [{ type: "authorship", attrs: { traceId: "Alice" } }],
            },
          ],
        },
      ],
    });
  h.invoke.mockImplementation(async (command, { sql }) => {
    if (command !== "db_execute")
      return { maintenanceTransactionId: "tx", undoJournalId: "undo" };
    if (!sql.includes('from "codex_entries"')) return { rows: [] };
    return {
      rows: sql.includes('"summary"')
        ? [
            ["a", "A", 3, marked("😺 Alice"), "", null],
            ["b", "B", 3, marked("別"), "", null],
          ]
        : [["e1", "Bobby", "person", null, null, null, "mentioned"]],
    };
  });
  const { occurrences } = await prepareRenamePropagation({
    projectId: PROJECT_ID,
    entryId: "e1",
    oldName: "Alice",
    newName: "Bobby",
  });
  expect(occurrences.map((o) => [o.source.refId, o.from, o.to])).toEqual([
    ["a", 3, 8],
  ]);
  await apply(occurrences);
  await useGlobalHistoryStore.getState().undo();
  for (const [command, value] of [
    ["codex_rename_apply", "😺 Bobby"],
    ["codex_rename_undo", "😺 Alice"],
  ]) {
    expect(h.invoke).toHaveBeenCalledWith(command, {
      payload: expect.objectContaining({
        updates: [expect.objectContaining({ refId: "a", value })],
      }),
    });
  }
});

it.each([
  [pmDoc("旧名"), "旧名", "新名"], // forward・Undo ともに文書
  ['{"type":"旧名"}', "旧名", "doc"], // forward だけが文書
  ['{"type":"doc"}', "doc", "新名"], // Undo だけが文書
])(
  "概要の平文が再読で変わる選択は、他の行も含め適用しない (%s)",
  async (text, oldName, newName) => {
    let stored = pmDoc(text);
    let safe = pmDoc(oldName);
    const params = { projectId: PROJECT_ID, entryId: "e1", oldName, newName };
    h.invoke.mockImplementation(async (command, { sql, payload }) => {
      if (command === "db_execute") {
        if (!sql.includes('from "codex_entries"')) return { rows: [] };
        return {
          rows: sql.includes('"summary"')
            ? [
                ["safe", "A", 3, safe, "", null],
                ["nested", "B", 3, stored, "", null],
              ]
            : [["e1", newName, "person", null, null, null, "mentioned"]],
        };
      }
      for (const update of payload.updates) {
        if (update.refId === "nested") stored = update.value;
        if (update.refId === "safe") safe = update.value;
      }
      return { maintenanceTransactionId: "tx", undoJournalId: "undo" };
    });
    const { occurrences } = await prepareRenamePropagation(params);
    expect(occurrences.map((o) => o.source.refId)).toEqual(["safe", "nested"]);
    await expect(
      applyRenamePropagation({ ...params, selected: occurrences }),
    ).rejects.toThrow("Codex summary cannot round-trip as plain text");
    expect(summaryPlain(stored)).toBe(text);
    await useGlobalHistoryStore.getState().undo();
    await useGlobalHistoryStore.getState().redo();
    expect(summaryPlain(stored)).toBe(text);
    expect(stored).toBe(pmDoc(text));
    expect(h.invoke.mock.calls.map(([command]) => command)).not.toContain(
      "codex_rename_apply",
    );
    expect(h.invoke.mock.calls.map(([command]) => command)).not.toContain(
      "codex_rename_undo",
    );
    expect(h.notify).not.toHaveBeenCalled();
    // 保留対象を外せば既存の平文書込みを使える。
    await expect(
      applyRenamePropagation({ ...params, selected: occurrences.slice(0, 1) }),
    ).resolves.toEqual({ applied: 1 });
    expect(summaryPlain(safe)).toBe(newName);
    await useGlobalHistoryStore.getState().undo();
    expect(summaryPlain(safe)).toBe(oldName);
    await useGlobalHistoryStore.getState().redo();
    expect(summaryPlain(safe)).toBe(newName);
    expect(summaryPlain(stored)).toBe(text);
  },
);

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

/**
 * undo／redo の baseVersion。native は sort key 順（場面：本文 < 概要 < 題、項目：本文 < メモ < 要約）に
 * 1 件ごと +1 して `versions[payload の index]` に返すので、payload の順（選んだ順）とは版の大小が
 * 一致しない。集約（同じ場面・同じ項目）ごとの最終の版は、その集約の版の最大。
 */
describe("applyRenamePropagation の undo／redo の baseVersion（集約ごとの最終の版）", () => {
  const receipt = (versions?: number[]) => ({
    maintenanceTransactionId: "tx-1",
    undoJournalId: "undo-1",
    ...(versions ? { versions: versions.map((version) => ({ version })) } : {}),
  });

  /** apply／undo／redo（2 回目の apply）が返す版の領収。 */
  function mockReceipts(receipts: {
    apply?: unknown;
    undo?: unknown;
    redo?: unknown;
  }) {
    let applies = 0;
    h.invoke.mockImplementation(async (command: string) => {
      if (command === "codex_rename_undo") return receipts.undo ?? receipt();
      applies += 1;
      return (applies === 1 ? receipts.apply : receipts.redo) ?? receipt();
    });
  }

  const payloadsOf = (command: string) =>
    h.invoke.mock.calls
      .filter(([name]) => name === command)
      .map(
        ([, args]) =>
          (
            args as {
              payload: {
                updates: Array<{
                  kind: string;
                  refId: string;
                  baseVersion: number;
                }>;
              };
            }
          ).payload.updates,
      );
  const basesOf = (updates: Array<{ baseVersion: number }>) =>
    updates.map((u) => u.baseVersion);

  const sceneAt = (
    make: (refId: string) => RenameOccurrence,
    refId: string,
    baseVersion: number,
  ) => {
    const o = make(refId);
    o.source.baseVersion = baseVersion;
    return o;
  };

  it("同じ場面の題・概要・本文：native が [3,2,1] を返しても、undo は最終の版 3 を送る（redo は undo の最終の版）", async () => {
    // payload は題 → 概要 → 本文。native は本文（1）→ 概要（2）→ 題（3）の順に数える。
    mockReceipts({
      apply: receipt([3, 2, 1]),
      undo: receipt([6, 5, 4]),
    });
    await apply([
      sceneAt(sceneTitleOf, "s1", 0),
      sceneAt(sceneSynopsisOf, "s1", 0),
      sceneAt(sceneBodyOf, "s1", 0),
    ]);
    expect(basesOf(payloadsOf("codex_rename_apply")[0]!)).toEqual([0, 0, 0]);

    await useGlobalHistoryStore.getState().undo();
    const [undoUpdates] = payloadsOf("codex_rename_undo");
    expect(undoUpdates!.map((u) => u.kind)).toEqual([
      "node-title",
      "node-synopsis",
      "scene-body",
    ]);
    expect(basesOf(undoUpdates!)).toEqual([3, 3, 3]);

    await useGlobalHistoryStore.getState().redo();
    expect(basesOf(payloadsOf("codex_rename_apply")[1]!)).toEqual([6, 6, 6]);
  });

  it("同じ集約が 1 件のときは、その版を送る", async () => {
    mockReceipts({ apply: receipt([1]), undo: receipt([2]) });
    await apply([sceneAt(sceneBodyOf, "s1", 0)]);
    await useGlobalHistoryStore.getState().undo();
    expect(basesOf(payloadsOf("codex_rename_undo")[0]!)).toEqual([1]);
    await useGlobalHistoryStore.getState().redo();
    expect(basesOf(payloadsOf("codex_rename_apply")[1]!)).toEqual([2]);
  });

  it("native の順と同じ（昇順）で返っても、最終の版を送る", async () => {
    mockReceipts({ apply: receipt([1, 2, 3]) });
    await apply([
      sceneAt(sceneBodyOf, "s1", 0),
      sceneAt(sceneSynopsisOf, "s1", 0),
      sceneAt(sceneTitleOf, "s1", 0),
    ]);
    await useGlobalHistoryStore.getState().undo();
    expect(basesOf(payloadsOf("codex_rename_undo")[0]!)).toEqual([3, 3, 3]);
  });

  it("複数の集約（項目 A の 3 kind と場面 S の 3 kind が混ざる）：集約ごとに最大の版を送る", async () => {
    // A は base 3 の要約・本文・メモ（native は本文 4 → メモ 5 → 要約 6）、
    // S は base 1 の題・概要・本文（native は本文 2 → 概要 3 → 題 4）。
    // payload は A と S を交互に並べ、最終の版は A が 6、S が 4（集約ごとに違う）。
    mockReceipts({
      apply: receipt([
        6, // A 要約
        4, // S 題
        4, // A 本文
        3, // S 概要
        5, // A メモ
        2, // S 本文
      ]),
    });
    const a = (make: (refId: string) => RenameOccurrence) =>
      sceneAt(make, "e1", 3);
    await apply([
      a(summaryOf),
      sceneAt(sceneTitleOf, "s1", 1),
      a(contentOf),
      sceneAt(sceneSynopsisOf, "s1", 1),
      a(notesOf),
      sceneAt(sceneBodyOf, "s1", 1),
    ]);
    await useGlobalHistoryStore.getState().undo();
    const [undoUpdates] = payloadsOf("codex_rename_undo");
    expect(undoUpdates!.map((u) => [u.kind, u.baseVersion])).toEqual([
      ["codex-summary", 6],
      ["node-title", 4],
      ["codex-content", 6],
      ["node-synopsis", 4],
      ["codex-notes", 6],
      ["scene-body", 4],
    ]);
  });

  it("versions が無い時は、集約ごとの件数で進める（base + 件数）", async () => {
    mockReceipts({ apply: receipt() });
    await apply([
      sceneAt(sceneTitleOf, "s1", 0),
      sceneAt(sceneSynopsisOf, "s1", 0),
      sceneAt(sceneBodyOf, "s1", 0),
      sceneAt(contentOf, "e1", 3),
    ]);
    await useGlobalHistoryStore.getState().undo();
    expect(basesOf(payloadsOf("codex_rename_undo")[0]!)).toEqual([3, 3, 3, 4]);
  });

  it("versions の長さが違う時も、集約ごとの件数で進める", async () => {
    // 使われてしまうと最終の版が 9 になる（長さが違う receipt は信用しない）。
    mockReceipts({ apply: receipt([9, 9]) });
    await apply([
      sceneAt(sceneTitleOf, "s1", 0),
      sceneAt(sceneSynopsisOf, "s1", 0),
      sceneAt(sceneBodyOf, "s1", 0),
    ]);
    await useGlobalHistoryStore.getState().undo();
    expect(basesOf(payloadsOf("codex_rename_undo")[0]!)).toEqual([3, 3, 3]);
  });
});
