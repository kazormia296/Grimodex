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
  scheduleSceneIndex: vi.fn(),
  scheduleMentionBackfill: vi.fn(),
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
vi.mock("../mentionBackfill", () => ({
  scheduleMentionBackfill: h.scheduleMentionBackfill,
}));
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<typeof import("@/features/semantic-search/scheduler")>()),
  scheduleSceneIndex: h.scheduleSceneIndex,
}));

import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { IpcInvokeError } from "@/lib/tauri";
import { setAuthoritativeForeshadowRowsSink } from "@/features/foreshadow/authoritativeRows";
import { SummaryHeldError } from "./replaceSummaryText";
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
  h.scheduleSceneIndex.mockClear();
  h.scheduleMentionBackfill.mockClear();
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

it("本文の印と一緒に動いた伏線を、適用と取り消しの後に反映する", async () => {
  const published = vi.fn();
  setAuthoritativeForeshadowRowsSink(published);
  let version = 7;
  h.invoke.mockImplementation(async () => ({
    maintenanceTransactionId: "tx-1",
    undoJournalId: "undo-1",
    foreshadowRows: [{ id: "f-1", project_id: PROJECT_ID, version: version++ }],
  }));

  await apply([sceneBodyOf("s1")]);
  await useGlobalHistoryStore.getState().undo();

  expect(
    published.mock.calls.map(([rows, moved]) => [rows[0].version, moved]),
  ).toEqual([
    [7, true],
    [8, true],
  ]);
});

describe("文書の概要の改名", () => {
  const raw = `{ "type": "doc", "content": [
  { "type": "paragraph", "content": [
    { "type": "text", "text": "😀 Al", "marks": [{ "type": "authorship", "attrs": { "source": "ai", "originalLength": 9007199254740993 } }] },
    { "text": "ice / Alice", "type": "text", "marks": [{ "type": "authorship", "attrs": { "source": "human", "originalLength": 1.0 } }] },
    { "type": "hardBreak" },
    { "type": "text", "text": "Alice" }
  ] },
  { "type": "paragraph" },
  { "type": "paragraph", "content": [{ "type": "text", "text": "Alice の友人", "marks": [{ "type": "authorship", "attrs": { "source": "unknown" } }] }] }
] }`;
  const forward =
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😀 ","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"ai","originalLength":9007199254740993}}]},{"text":" / ","type":"text","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"human","originalLength":1.0}}]},{"type":"hardBreak"},{"type":"text","text":"Bobby"}]},{"type":"paragraph"},{"type":"paragraph","content":[{"type":"text","text":"Alice の友人","marks":[{"type":"authorship","attrs":{"source":"unknown"}}]}]}]}';
  const held =
    '{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y"}]}]}';
  const heldAndSplit =
    '{"type":"doc","content":[{"type":"x","content":[{"type":"text","text":"x Alice y"}]},{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"paragraph","content":[{"type":"text","text":"ice"}]}]}';
  const names = { oldName: "Alice", newName: "Bobby" };
  const changeCase = { oldName: "alice", newName: "Alice" };
  const history = useGlobalHistoryStore.getState;
  const push = history().push;
  const notice = "codex.rename.summaryLeftUnchanged";

  beforeEach(() => {
    vi.spyOn(i18next, "t");
    vi.spyOn(toast, "error").mockReturnValue(0);
    useGlobalHistoryStore.setState({ push: vi.fn(push) });
  });

  afterEach(() => {
    useGlobalHistoryStore.setState({ push });
    vi.restoreAllMocks();
  });

  async function prepare(
    entries: Array<{
      id: string;
      name?: string;
      summary: string;
      content?: string;
      notes?: string;
      hidden?: boolean;
    }>,
    rename = names,
  ) {
    h.invoke.mockImplementation(async (command, { sql }) => {
      if (command !== "db_execute")
        return { maintenanceTransactionId: "tx", undoJournalId: "undo" };
      if (!sql.includes('from "codex_entries"')) return { rows: [] };
      if (sql.includes('"summary"')) {
        return {
          rows: entries.map(({ id, name, summary, content, notes }) => [
            id,
            name ?? id,
            3,
            summary,
            content ?? "",
            notes ?? null,
          ]),
        };
      }
      const targets = entries.some((e) => e.id === "e1")
        ? entries
        : [...entries, { id: "e1", name: rename.newName, hidden: false }];
      return {
        rows: targets.map(({ id, name, hidden }) => [
          id,
          id === "e1" ? rename.newName : (name ?? id),
          "person",
          null,
          null,
          null,
          hidden ? "hidden" : "mentioned",
        ]),
      };
    });
    const { occurrences } = await prepareRenamePropagation({
      projectId: PROJECT_ID,
      entryId: "e1",
      ...rename,
    });
    return occurrences;
  }

  const applyCase = (selected: RenameOccurrence[]) =>
    applyRenamePropagation({
      projectId: PROJECT_ID,
      entryId: "e1",
      ...changeCase,
      selected,
    });

  function lastUpdates(command = "codex_rename_apply") {
    const call = h.invoke.mock.calls.at(-1)!;
    expect(call[0]).toBe(command);
    return call[1].payload.updates as Array<{
      refId: string;
      kind: string;
      value: string;
      baseVersion: number;
    }>;
  }

  function expectNotice(titles: string) {
    expect(
      vi.mocked(i18next.t).mock.calls.filter(([k]) => k === notice),
    ).toEqual([[notice, { titles }]]);
    expect(toast.error).toHaveBeenCalledTimes(1);
  }

  function expectNoWrite() {
    expect(h.invoke).not.toHaveBeenCalledWith(
      "codex_rename_apply",
      expect.anything(),
    );
    expect(history().push).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  }

  it("読みの指定がない改名では本文の各ルビの読みを保った文書を渡す", async () => {
    const paragraphs = (base: string) =>
      ["アリス", "あの子"].map((annotation) => ({
        type: "paragraph",
        content: [{ type: "ruby", attrs: { base, annotation } }],
      }));
    const content = JSON.stringify({
      type: "doc",
      content: paragraphs("Alice"),
    });
    const found = await prepare([{ id: "a", summary: "", content }]);
    expect(found.map((o) => o.rubyReading)).toEqual(["アリス", "あの子"]);
    expect(await apply(found)).toEqual({ applied: 2 });
    const [update] = lastUpdates();
    expect(update).toMatchObject({ kind: "codex-content", refId: "a" });
    expect(JSON.parse(update!.value)).toMatchObject({
      content: paragraphs("Bobby"),
    });
  });

  it("概要の平文から旧名を見つけ、適用は選んだ範囲だけを替えた文書、取り消しは読んだ保存値を渡す", async () => {
    const marked = (text: string) =>
      `{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"${text}","marks":[{"type":"authorship","attrs":{"traceId":"Alice"}}]}]}]}`;
    const saved = marked("😺 Alice");
    const occurrences = await prepare([
      { id: "a", name: "A", summary: saved },
      { id: "b", name: "B", summary: marked("別") },
    ]);
    expect(occurrences.map((o) => [o.source.refId, o.from, o.to])).toEqual([
      ["a", 3, 8],
    ]);
    await apply(occurrences);
    expect(lastUpdates()).toMatchObject([
      {
        refId: "a",
        value:
          '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"😺 ","marks":[{"type":"authorship","attrs":{"traceId":"Alice"}}]},{"type":"text","text":"Bobby"}]}]}',
      },
    ]);
    await history().undo();
    expect(lastUpdates("codex_rename_undo")).toMatchObject([
      { refId: "a", value: saved },
    ]);
  });

  it("最初の三か所だけを替え、取り消しは保存値、やり直しは適用時の値を渡す", async () => {
    const found = await prepare([{ id: "a", summary: raw }]);
    expect(found.map(({ from, to }) => [from, to])).toEqual([
      [3, 8],
      [11, 16],
      [17, 22],
      [24, 29],
    ]);
    expect(await apply(found.slice(0, 3))).toEqual({ applied: 3 });
    const value = lastUpdates()[0]!.value;
    expect(value).toBe(forward);
    await history().undo();
    expect(lastUpdates("codex_rename_undo")[0]!.value).toBe(raw);
    await history().redo();
    expect(lastUpdates()[0]!.value).toBe(value);
  });

  it("同じ表記の印を保ち、同じ表記だけの概要は送らず、件数に数えない", async () => {
    const mixed =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"ALICE "},{"type":"text","text":"Alice","marks":[{"type":"authorship","attrs":{"source":"ai"}}]}]}]}';
    const found = await prepare(
      [
        { id: "a", summary: mixed },
        { id: "b", summary: pmDoc("Alice") },
      ],
      changeCase,
    );
    expect(found.map((o) => o.hit)).toEqual(["ALICE", "Alice", "Alice"]);
    expect(await applyCase(found)).toEqual({ applied: 1 });
    expect(lastUpdates()).toMatchObject([
      { refId: "a", value: mixed.replace("ALICE", "Alice") },
    ]);
    await history().undo();
    expect(lastUpdates("codex_rename_undo")).toMatchObject([
      { refId: "a", value: mixed },
    ]);
    expect(notified().map((n) => n.key.id)).toEqual(["a", "a"]);
  });

  it("選んだ文字がすべて同じ表記なら何も送らない", async () => {
    const found = await prepare(
      [{ id: "a", summary: pmDoc("Alice") }],
      changeCase,
    );
    expect(found).toHaveLength(1);
    h.invoke.mockClear();
    expect(await applyCase(found)).toEqual({ applied: 0 });
    expectNoWrite();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("段落の境目をまたぐ範囲があれば、ほかの概要とメモも送る前に止まる", async () => {
    const split = occurrence({
      kind: "codex-summary",
      refId: "b",
      text: "Al\nice",
      rawContent:
        '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"paragraph","content":[{"type":"text","text":"ice"}]}]}',
    });
    const valid = await prepare([{ id: "a", summary: pmDoc("Alice") }]);
    await expect(
      apply([...valid, { ...split, to: 6 }, notesOf("c")]),
    ).rejects.toThrow();
    expectNoWrite();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("親をまたぐ同じ表記を選んだ時も送る前に止まる", async () => {
    const found = await prepare(
      [
        { id: "a", summary: pmDoc("ALICE met") },
        {
          id: "b",
          summary:
            '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"paragraph","content":[{"type":"text","text":"Al"}]},{"type":"text","text":"ice"}]}]}',
        },
      ],
      changeCase,
    );
    expect(found.map((o) => o.hit)).toEqual(["ALICE", "Alice"]);
    await expect(applyCase(found)).rejects.toThrow();
    expectNoWrite();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["段落でない親だけ", held, 1],
    [
      "印のある段落と段落でない親",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice","marks":[{"type":"authorship","attrs":{"source":"ai"}}]}]},{"type":"x","content":[{"type":"text","text":"Alice"}]}]}',
      2,
    ],
  ] as const)(
    "%s の概要は値と版を保ち、ほかの概要を反映して一度知らせる",
    async (_, summary, count) => {
      const found = await prepare([
        { id: "e1", name: "Alice", summary },
        { id: "a", summary: raw },
      ]);
      expect(found).toHaveLength(count + 4);
      const row = { summary, version: 3 };
      h.invoke.mockClear().mockImplementation(async (_, { payload }) => {
        for (const update of payload.updates) {
          if (update.refId !== "e1") continue;
          row.version++;
          if (update.kind === "codex-summary") row.summary = update.value;
        }
        return { maintenanceTransactionId: "tx", undoJournalId: "undo" };
      });
      expect(await apply(found.slice(0, -1))).toEqual({ applied: 3 });
      expect(h.invoke).toHaveBeenCalledTimes(1);
      expectNotice("Bobby");
      for (const [stage, value] of [
        ["apply", forward],
        ["undo", raw],
        ["redo", forward],
      ] as const) {
        if (stage !== "apply") await history()[stage]();
        const command =
          stage === "undo" ? "codex_rename_undo" : "codex_rename_apply";
        expect(lastUpdates(command)).toMatchObject([
          { refId: "a", kind: "codex-summary", value },
        ]);
        expect(row).toEqual({ summary, version: 3 });
      }
      expectNotice("Bobby");
    },
  );

  it("段落でない親だけの概要が二件なら送らず、題をまとめて一度知らせる", async () => {
    const found = await prepare([
      { id: "a", name: "項目甲", summary: held },
      { id: "b", name: "項目乙", summary: held },
    ]);
    expect(await apply(found)).toEqual({ applied: 0 });
    expectNoWrite();
    expectNotice("項目甲 / 項目乙");
  });

  it.each(["CODEX_RENAME_VERSION_MISMATCH", "DB error"])(
    "適用が拒否された時は残した概要を知らせない（%s）",
    async (message) => {
      const found = await prepare([
        { id: "a", summary: held },
        { id: "b", summary: pmDoc("Alice") },
      ]);
      const error = new IpcInvokeError("codex_rename_apply", {
        code: "UNKNOWN",
        message,
        retryable: false,
        outcome: "failed",
      });
      h.invoke.mockRejectedValueOnce(error);
      await expect(apply(found)).rejects.toBe(error);
      expect(history().push).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("リンクなどの印を持つ概要とメモを同じ回に反映し、保存値に戻す", async () => {
    const link =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Alice / "},{"type":"text","text":"memo","marks":[{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]}]}';
    const marked =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x Alice y","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]},{"type":"paragraph","content":[{"type":"text","text":"Alice","marks":"broken","extra":1},{"type":"text","text":" z","marks":"broken","extra":1}]}]}';
    const replaced =
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"x ","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]},{"type":"text","text":"Bobby","marks":[{"type":"authorship","attrs":{"source":"ai"}}]},{"type":"text","text":" y","marks":[{"type":"authorship","attrs":{"source":"ai"}},{"type":"link","attrs":{"href":"https://example.invalid/"}}]}]},{"type":"paragraph","content":[{"type":"text","text":"Bobby"},{"type":"text","text":" z","marks":"broken","extra":1}]}]}';
    const notes = pmDoc("Alice met");
    const found = await prepare([
      { id: "a", summary: link },
      { id: "b", summary: marked },
      { id: "c", summary: raw, notes },
    ]);
    expect(await apply(found.filter((o) => o.from !== 24))).toEqual({
      applied: 7,
    });
    expect(lastUpdates()).toMatchObject([
      { refId: "a", value: link.replace("Alice", "Bobby") },
      { refId: "b", value: replaced },
      { refId: "c", value: forward },
      { kind: "codex-notes", value: expect.stringContaining("Bobby met") },
    ]);
    await history().undo();
    expect(lastUpdates("codex_rename_undo").map((u) => u.value)).toEqual([
      link,
      marked,
      raw,
      notes,
    ]);
  });

  it("AI から除外した項目の題は画面の知らせにだけ渡る", async () => {
    const logs = (
      ["log", "debug", "info", "warn", "error", "trace"] as const
    ).map((key) => vi.spyOn(console, key));
    const found = await prepare([
      { id: "hidden", name: "題ZZ", summary: held, hidden: true },
      { id: "a", summary: pmDoc("Alice") },
    ]);
    expect(await apply(found)).toEqual({ applied: 1 });
    expectNotice("題ZZ");
    const otherCalls = vi
      .mocked(i18next.t)
      .mock.calls.filter(([k]) => k !== notice);
    expect(
      JSON.stringify([
        otherCalls,
        h.invoke.mock.calls,
        vi.mocked(history().push).mock.calls,
        ...logs.map((log) => log.mock.calls),
      ]),
    ).not.toContain("題ZZ");
  });

  it("改名した項目が AI から除外されていても、知らせの新名と改名の記録を分ける", async () => {
    const found = await prepare([
      { id: "e1", name: "Bobby", summary: held, hidden: true },
      { id: "a", summary: pmDoc("Alice") },
    ]);
    await apply(found);
    expectNotice("Bobby");
    expect(
      JSON.parse(h.invoke.mock.calls.at(-1)![1].payload.eventSummary),
    ).toEqual({
      entryId: "e1",
      ...names,
      applied: 1,
    });
  });

  it("段落でない親の概要を残し、同じ項目の本文だけを反映する", async () => {
    const found = await prepare([
      { id: "a", summary: heldAndSplit, content: pmDoc("start. Alice") },
    ]);
    expect(found.map((o) => [o.source.kind, o.from, o.to])).toEqual([
      ["codex-summary", 2, 7],
      ["codex-content", 7, 12],
    ]);
    expect(await apply(found)).toEqual({ applied: 1 });
    expect(lastUpdates()).toMatchObject([
      { kind: "codex-content", value: expect.stringContaining("start. Bobby") },
    ]);
    await history().undo();
    expect(lastUpdates("codex_rename_undo")).toMatchObject([
      { kind: "codex-content", value: pmDoc("start. Alice"), baseVersion: 4 },
    ]);
  });

  it("段落でない親の後に段落の境目をまたぐ範囲があれば全体を止める", async () => {
    const found = await prepare([
      { id: "a", summary: pmDoc("Alice") },
      { id: "b", summary: heldAndSplit },
    ]);
    expect(found).toHaveLength(2);
    const result = apply([...found, { ...found[1]!, from: 10, to: 16 }]);
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toBeInstanceOf(SummaryHeldError);
    expectNoWrite();
    expect(toast.error).not.toHaveBeenCalled();
  });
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

  it("codex-detail だけを書いた時も、適用・取り消し・やり直しのたびに言及の補いを 1 回予約する", async () => {
    await apply([
      occurrence({
        kind: "codex-detail",
        refId: "e1",
        detailDefinitionId: "def-1",
      }),
    ]);
    expect(h.scheduleMentionBackfill.mock.calls).toEqual([[PROJECT_ID]]);
    for (const replay of ["undo", "redo"] as const) {
      h.scheduleMentionBackfill.mockClear();
      await useGlobalHistoryStore.getState()[replay]();
      expect(h.scheduleMentionBackfill.mock.calls).toEqual([[PROJECT_ID]]);
    }
  });

  it.each([
    ["文書", pmDoc("Alice met"), pmDoc('Ann "A\\B" met')],
    ["旧い平文", undefined, 'Ann "A\\B" met'],
  ])(
    "codex-detail の%sは、引用符を含む名前でも壊さずに書き換える",
    async (_name, rawContent, expected) => {
      const source = {
        kind: "codex-detail" as const,
        refId: "e1",
        detailDefinitionId: "def-1",
      };
      await applyRenamePropagation({
        projectId: PROJECT_ID,
        entryId: "e1",
        oldName: "Alice",
        newName: 'Ann "A\\B"',
        selected: [
          occurrence(
            rawContent === undefined ? source : { ...source, rawContent },
          ),
        ],
      });
      const { updates } = h.invoke.mock.calls.find(
        ([command]) => command === "codex_rename_apply",
      )![1].payload;
      expect(updates).toHaveLength(1);
      const { value } = updates[0];
      // 名前のほかは、節の属性も含めて元の保存値のまま。
      expect(value).toBe(expected);
    },
  );

  it("codex-detail の文書は文字だけから名前を探し、旧い平文は値のまま探す", async () => {
    // 名前が太字の境をまたぐ。印の属性の "Alice" は名前ではない。
    const marked = (...item: object[]) =>
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [{ type: "paragraph", content: item }],
              },
            ],
          },
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                marks: [
                  {
                    type: "authorship",
                    attrs: {
                      source: "ai",
                      timestamp: null,
                      model: null,
                      chatMessageId: null,
                      traceId: "Alice",
                      toolName: null,
                      toolVersion: null,
                      manualOverride: false,
                      originalLength: null,
                    },
                  },
                ],
                text: "Bob",
              },
            ],
          },
        ],
      });
    const bold = (text: string) => ({
      type: "text",
      marks: [{ type: "bold" }],
      text,
    });
    const stored = marked(bold("Al"), { type: "text", text: "ice met" });
    h.invoke.mockImplementation(async (command, { sql }) => {
      if (command !== "db_execute")
        return { maintenanceTransactionId: "tx", undoJournalId: "undo" };
      if (sql.includes('from "codex_detail_values"')) {
        return {
          rows: [
            ["e2", "def-doc", stored, 4, "text", "文書"],
            ["e2", "def-plain", "see Alice", 5, "text", "平文"],
            ["e2", "def-choice", "Alice", 6, "dropdown", "選択"],
          ],
        };
      }
      if (!sql.includes('from "codex_entries"') || sql.includes('"summary"'))
        return { rows: [] };
      return {
        rows: [["e1", "Bobby", "person", null, null, null, "mentioned"]],
      };
    });
    const { occurrences } = await prepareRenamePropagation({
      projectId: PROJECT_ID,
      entryId: "e1",
      oldName: "Alice",
      newName: "Bobby",
    });
    expect(
      occurrences.map(({ source, before, hit, after }) => [
        source.detailDefinitionId,
        before,
        hit,
        after,
      ]),
    ).toEqual([
      ["def-doc", "\n\n", "Alice", " met\nBob"],
      ["def-plain", "see ", "Alice", ""],
    ]);

    await apply(occurrences);
    const { updates } = h.invoke.mock.calls.find(
      ([command]) => command === "codex_rename_apply",
    )![1].payload;
    expect(updates.map((update: { value: string }) => update.value)).toEqual([
      // 新しい名前は 1 文字目の書式を使う。ほかは保存値のまま。
      marked(bold("Bobby"), { type: "text", text: " met" }),
      "see Bobby",
    ]);
  });

  it("codex-detail の文書に欄の編集器が持たない言及があっても、言及を保って書き換える", async () => {
    const document = (text: string) => ({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text },
            { type: "mention", attrs: { id: "e9", label: "Carol" } },
          ],
        },
      ],
    });
    h.invoke.mockImplementation(async (command, { sql }) => {
      if (command !== "db_execute")
        return { maintenanceTransactionId: "tx", undoJournalId: "undo" };
      if (sql.includes('from "codex_detail_values"')) {
        const stored = JSON.stringify(document("Alice met "));
        return { rows: [["e2", "def-1", stored, 4, "text", "文書"]] };
      }
      if (!sql.includes('from "codex_entries"') || sql.includes('"summary"'))
        return { rows: [] };
      return {
        rows: [["e1", "Bobby", "person", null, null, null, "mentioned"]],
      };
    });
    const { occurrences } = await prepareRenamePropagation({
      projectId: PROJECT_ID,
      entryId: "e1",
      oldName: "Alice",
      newName: "Bobby",
    });
    expect(occurrences).toHaveLength(1);
    await apply(occurrences);
    const { updates } = h.invoke.mock.calls.find(
      ([command]) => command === "codex_rename_apply",
    )![1].payload;
    expect(JSON.parse(updates[0].value)).toMatchObject(document("Bobby met "));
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
  it("反映・取消し・やり直しの確定ごとに、本文を変えた場面だけを索引に予約する", async () => {
    await apply([sceneTitleOf("s1"), sceneBodyOf("s2"), sceneBodyOf("s3")]);
    const expected = [["s2"], ["s3"]];
    expect(h.scheduleSceneIndex.mock.calls).toEqual(expected);
    await useGlobalHistoryStore.getState().undo();
    expect(h.scheduleSceneIndex.mock.calls).toEqual([...expected, ...expected]);
    await useGlobalHistoryStore.getState().redo();
    expect(h.scheduleSceneIndex.mock.calls).toEqual([
      ...expected,
      ...expected,
      ...expected,
    ]);
  });

  it("改名の保存に失敗した場面は予約しない", async () => {
    h.invoke.mockRejectedValueOnce(new Error("failed"));
    await expect(apply([sceneBodyOf("s1")])).rejects.toThrow("failed");
    expect(h.scheduleSceneIndex).not.toHaveBeenCalled();
  });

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
