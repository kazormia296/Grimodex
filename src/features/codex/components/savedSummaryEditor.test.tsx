// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { Editor } from "@tiptap/core";
import { SummaryField } from "./SummaryField";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
  summaryDisplay,
  summaryDocFromPlain,
} from "@/../electron/shared/summaryDocument";
import { agentMarkdownToProseMirrorJson } from "@/../electron/shared/agentMarkdownToProseMirror";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { markCodexContentAsAi } from "@/features/agent-writes/codex";
import { codexEntries } from "@/db/schema";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import * as chat from "@/features/chat/chatApi";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
import { prosemirrorToText } from "@/lib/prosemirror";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { CodexDetailContent } from "./CodexDetailContent";
import { summaryEditorDoc } from "./summaryDraft";
import * as drafts from "./codexDraftRestore";
import {
  appendSummary,
  isSummaryEditable,
  replaceSummary,
  summaryMarks,
  summaryText,
  undoSummary,
} from "./summaryField.testSupport";

import * as policy from "@/features/ai-policy/policyGuard";
import * as license from "@/features/license/gate";
vi.spyOn(policy, "blockIfPolicyOff").mockReturnValue(false);
vi.spyOn(license, "blockIfUnlicensed").mockReturnValue(false);
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<object>()),
  scheduleCodexIndex: vi.fn(),
}));
vi.mock("./DetailsSection", () => ({ DetailsSection: () => null }));
vi.mock("./TimelineTab", () => ({
  TimelineTab: ({ baseSummary }: { baseSummary: string }) => (
    <output>{baseSummary}</output>
  ),
}));

const attrs = (source: string, manualOverride = false) => ({
  source,
  timestamp: "09:00",
  model: "123",
  chatMessageId: "msg",
  traceId: "trace",
  toolName: "tool",
  toolVersion: "1.0",
  manualOverride,
  originalLength: 3,
});
const authors = [
  attrs("human"),
  attrs("ai"),
  attrs("unknown"),
  attrs("ai", true),
];
const text = (text: string, attrs?: object) => ({
  type: "text",
  text,
  ...(attrs && { marks: [{ type: "authorship", attrs }] }),
});
const doc = (...content: object[]) =>
  JSON.stringify({ type: "doc", content: [{ type: "paragraph", content }] });
const runs = authors.map((a, i) => text("甲乙丙丁"[i], a));
const marked = doc(...runs);
const edited = doc(...runs, text("追"));
const spans = authors.map((attrs, from) => ({ from, to: from + 1, attrs }));
const plain = (s: string) => s && summaryDocFromPlain(s);
const field = () => screen.getByTestId("codex-detail-summary");
const key = { kind: "codex", id: "item", phaseId: null } as const;
const external = () => useExternalWriteStore.getState();
const conflict = () => screen.queryByTestId("external-edit-conflict");
const dirty = () => useEditorSessionStore.getState().isDocumentDirty(key);
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const button = () => screen.getByTestId("codex-generate-summary");
let row: CodexEntry;
let failed = false;
const writes: string[] = [];
const notes: string[] = [];
const bodies: string[] = [];
const generate = vi.spyOn(chat, "generateSynopsisFromContent");

// 保存後の行はキーの順・既定値の省略が送信値と異なる。
function stored(value: string) {
  if (!value) return "";
  try {
    const parsed = JSON.parse(value);
    if (parsed.type === "doc")
      return JSON.stringify({ content: parsed.content, type: "doc" }, (_, v) =>
        v === false || v === null ? undefined : v,
      );
  } catch {
    /* 旧平文 */
  }
  return plain(value);
}

beforeEach(() => {
  vi.useFakeTimers();
  row = {
    id: key.id,
    projectId: "project-1",
    type: "character",
    name: "項目",
    summary: marked,
    content: plain("本文"),
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    parentId: null,
    version: 1,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
  failed = false;
  writes.length = notes.length = bodies.length = 0;
  generate.mockReset();
  publishCurrentProjectId(row.projectId);
  setCurrentWorkspaceIdentity({ path: "/summary.gdx", openRevision: 1 });
  external().clear();
  useEditorSessionStore.getState().resetForProject();
  useCodexStore.setState({
    previewPhaseByEntry: {},
    entries: [row],
    selectedEntry: row,
  });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args: {
        sql?: string;
        payload?: {
          summary?: string;
          content?: string | null;
          notes?: string;
          baseVersion: number;
        };
      },
    ) => {
      if (command === "db_execute") {
        const cols = Object.entries(getTableColumns(codexEntries));
        const data = Object.fromEntries(
          cols.map(([k, col]) => [col.name, row[k as keyof CodexEntry]]),
        );
        return {
          ok: true,
          value: {
            rows: args.sql?.includes('from "codex_entries"') ? [data] : [],
          },
        };
      }
      if (command !== "codex_update") return { ok: true, value: [] };
      const { summary, content, notes: memo, baseVersion } = args.payload!;
      if (summary !== undefined) writes.push(summary);
      if (content !== undefined) bodies.push(content ?? "");
      if (memo !== undefined) notes.push(memo);
      if (failed || baseVersion !== row.version)
        return { ok: false, error: "not saved" };
      row = {
        ...row,
        summary: summary === undefined ? row.summary : stored(summary),
        notes: memo ?? row.notes,
        content: content === undefined ? row.content : (content ?? ""),
        version: row.version + 1,
      };
      return {
        ok: true,
        value: {
          entityId: row.id,
          version: row.version,
          changeEventUid: "event",
          maintenanceTransactionId: "tx",
          undoJournalId: "undo",
        },
      };
    },
  });
});
afterEach(async () => {
  discardAllAutoSaves();
  await act(async () => cleanup());
  useAttributionStore.setState({ showAttribution: false });
  external().clear();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function detail(activeTab = "details", readOnly = false) {
  return (
    <CodexDetailContent
      key={row.id}
      entry={row}
      activeTab={activeTab}
      readOnly={readOnly}
      onDelete={vi.fn()}
    />
  );
}
async function reload(summary: string) {
  row = { ...row, summary, version: row.version + 1 };
  await act(async () => {
    external().bumpReloadNonce(key);
  });
}
function showConflict() {
  act(() =>
    external().pushConflict({
      documentKey: key,
      sceneId: row.id,
      domain: "codex",
      opType: "codex.update",
      entityId: row.id,
    }),
  );
}
async function choose(action: string) {
  await act(async () => {
    fireEvent.click(screen.getByTestId(`external-edit-${action}`));
  });
  await tick(1100);
}

it.each([false, true])(
  "追記した概要を出典ごと一度保存する（取り消し %s）",
  async (undo) => {
    render(detail());
    appendSummary(field(), "追");
    if (undo) undoSummary(field());
    expect(dirty()).toBe(true);
    await tick(1100);
    expect(writes).toEqual([undo ? marked : edited]);
    expect(summaryMarks(field())).toEqual(spans);
    expect(dirty()).toBe(false);
  },
);

it("文書と同じ文字列に打ち替えた後も続けて書き、再表示できる", async () => {
  const create = vi.spyOn(drafts, "createCodexDraftBase");
  onTestFinished(() => {
    create.mockRestore();
  });
  const view = render(detail());
  const base = create.mock.results[0].value;
  expect(base.saved.summary).toBe(marked);
  replaceSummary(field(), marked);
  for (const s of [marked, marked + "追"]) {
    if (s !== marked) appendSummary(field(), "追");
    expect(dirty()).toBe(true);
    await tick(1100);
    expect(writes.at(-1)).toBe(plain(s));
    expect(base.saved.summary).toBe(plain(s));
    expect(row.summary).not.toBe(plain(s));
    expect(summaryDisplay(row.summary)).toBe(s);
    expect(dirty()).toBe(false);
    expect(conflict()).toBeNull();
    view.rerender(detail());
    expect(summaryText(field())).toBe(s);
    expect(summaryMarks(field())).toEqual([]);
  }
  expect(writes).toEqual([plain(marked), plain(marked + "追")]);
  view.unmount();
  render(detail());
  expect(summaryText(field())).toBe(marked + "追");
});

it.each(["保存", "keep", "reload", "未知属性"])(
  "失敗後に出典ごと下書きを戻し土台を照合する（%s）",
  async (action) => {
    const view = render(detail());
    failed = true;
    appendSummary(field(), "追");
    await tick(1100);
    await act(async () => view.unmount());
    await tick();
    expect(writes.length).toBeGreaterThan(0);
    writes.length = 0;
    failed = false;
    const outside = doc(
      text("甲乙丙丁", {
        ...attrs("unknown"),
        ...(action === "未知属性" && { extra: true }),
      }),
    );
    row = {
      ...row,
      summary: action === "保存" ? stored(marked) : outside,
      version: 2,
    };
    render(detail());
    await tick(1200);
    expect(summaryText(field())).toBe("甲乙丙丁追");
    if (action !== "保存") {
      expect(writes).toEqual([]);
      expect(conflict()).toBeVisible();
      if (action === "未知属性") return;
      await choose(action);
    }
    expect(writes).toEqual(action === "reload" ? [] : [edited]);
    expect(row.summary).toBe(action === "reload" ? outside : stored(edited));
    expect(summaryMarks(field())).toEqual(
      action === "reload"
        ? [{ from: 0, to: 4, attrs: attrs("unknown") }]
        : spans,
    );
  },
);

// 概要は、本文が同じでも出典の印だけが違えば「変わった」と数える。
async function leaveDraft() {
  const view = render(detail());
  failed = true;
  appendSummary(field(), "追");
  await tick(1100);
  await act(async () => view.unmount());
  await tick();
  writes.length = 0;
  failed = false;
}

it("戻した下書きは、保存先と本文が同じで出典の印だけが違っても、書かずに競合にする", async () => {
  await leaveDraft();
  row = { ...row, summary: doc(text("甲乙丙丁", attrs("human"))), version: 2 };
  render(detail());
  await tick(1200);
  expect(writes).toEqual([]);
  expect(conflict()).toBeVisible();
});

it("「保持」は、本文が同じで出典の印だけを変えた概要も手元の変更として書く", async () => {
  render(detail());
  const remarked = doc(text("甲乙丙丁", attrs("human")));
  const { editor } = field() as HTMLElement & { editor: Editor };
  act(() => {
    editor.commands.setContent(summaryEditorDoc(remarked));
  });
  // 別の欄への外の書込み。
  row = { ...row, version: 2 };
  showConflict();
  await choose("keep");
  expect(writes).toEqual([remarked]);
});

it("保存先が平文だけの古い形なら、出典が分からないだけでは競合にせず、戻した下書きを書く", async () => {
  row = { ...row, summary: "甲乙丙丁" };
  await leaveDraft();
  render(detail());
  await tick(1200);
  expect(conflict()).toBeNull();
  expect(writes).toEqual([plain("甲乙丙丁追")]);
});

// メモの欄は doc の JSON を返すので、保存が平文や空でも同じ文書として比べる。
/** 表示中の本文かメモの欄。 */
const miniEditor = () =>
  (
    document.querySelector(
      '[data-testid="codex-content-editor"] .ProseMirror',
    ) as HTMLElement & { editor: Editor }
  ).editor;
function editNotes(undo: boolean) {
  const editor = miniEditor();
  act(() => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "追");
  });
  if (undo)
    act(() => {
      editor.commands.undo();
    });
}
async function keepAfterOutside(patch: Partial<CodexEntry>) {
  row = { ...row, ...patch, version: 2 };
  showConflict();
  await choose("keep");
  await act(async () => {
    await flushAllAutoSaves();
  });
}
const keepAfterOutsideNotes = () => keepAfterOutside({ notes: "外の変更" });

it.each(["甲\r\n乙", "甲\n乙", null])(
  "メモを打って戻しただけなら、「保持」で外の値を古い文で上書きしない（%#）",
  async (memo) => {
    row = { ...row, notes: memo };
    render(detail("research"));
    editNotes(true);
    await keepAfterOutsideNotes();
    expect(notes).toEqual([]);
    expect(row.notes).toBe("外の変更");
  },
);

it("戻したメモの下書きは、保存先の改行の形だけが違っても競合にせず書く", async () => {
  row = { ...row, notes: "甲\r\n乙" };
  const view = render(detail("research"));
  failed = true;
  editNotes(false);
  await tick(2500);
  await act(async () => view.unmount());
  await tick();
  notes.length = 0;
  failed = false;
  row = { ...row, notes: "甲\n乙", version: 2 };
  render(detail("research"));
  await tick(2500);
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(conflict()).toBeNull();
  expect(notes.map(summaryDisplay)).toEqual(["甲\n乙追"]);
});

it("打ったままのメモは、「保持」で今までどおり書く", async () => {
  row = { ...row, notes: "甲\r\n乙" };
  render(detail("research"));
  editNotes(false);
  await keepAfterOutsideNotes();
  expect(notes.map(summaryDisplay)).toEqual(["甲\n乙追"]);
});

// 本文の欄も doc の JSON を返す。保存の形が欄の書く形と違っても、同じ文書として比べる。
const aiBody = (markdown: string) =>
  markCodexContentAsAi(agentMarkdownToProseMirrorJson(markdown), {
    chatMessageId: "msg-1",
  });
// grimodex-mcp の Markdown の変換に、agent_writes が出典の印を足した形。
const mcpAttrs = {
  source: "ai",
  model: null,
  timestamp: "2026-12-25T00:00:00.000000000+00:00",
  chatMessageId: null,
  traceId: null,
};
const mcpBody = doc(text("甲", mcpAttrs));
// 同じ本文を欄が書いた形：属性を全部持ち、順も違う。
const mcpShown = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      attrs: { lintDisabled: null },
      content: [
        text("甲", {
          ...attrs("ai"),
          ...mcpAttrs,
          toolName: null,
          toolVersion: null,
          originalLength: null,
        }),
      ],
    },
  ],
});
const shownBody = () => JSON.stringify(miniEditor().getJSON());
/** 実際の打鍵と同じく、末尾に打つ。 */
function typeInBody() {
  act(() => {
    miniEditor().commands.focus("end");
    miniEditor().commands.insertContent("追");
  });
}
/** 打った 1 文字を、消すか元に戻すで戻す。 */
function revertBody(how: "消す" | "undo") {
  const editor = miniEditor();
  act(() => {
    if (how === "undo") {
      editor.commands.undo();
      return;
    }
    const { from } = editor.state.selection;
    editor.commands.deleteRange({ from: from - 1, to: from });
  });
}

it.each(
  [
    "甲\n乙",
    "甲\r\n乙",
    aiBody("甲"),
    // 末尾が段落でない本文。欄は打つと末尾に空の段落を足し、消しても残る。
    aiBody("- 甲\n- 乙"),
    aiBody("## 甲"),
    mcpBody,
    "{}",
    '{"type":"doc","content":[]}',
  ].flatMap((body) =>
    (["消す", "undo"] as const).map((how) => [how, body] as const),
  ),
)(
  "本文を打って %s で戻しただけなら、「保持」で外の値を古い文で上書きしない（%#）",
  async (how, body) => {
    row = { ...row, content: body };
    render(detail());
    typeInBody();
    revertBody(how);
    await keepAfterOutside({ content: "外の本文" });
    expect(bodies).toEqual([]);
    expect(row.content).toBe("外の本文");
    expect(conflict()).toBeNull();
  },
);

it.each(["甲\r\n乙", aiBody("- 甲\n- 乙"), "{}"])(
  "打ったままの本文は、「保持」で欄の文をそのまま書く（%#）",
  async (body) => {
    row = { ...row, content: body };
    render(detail());
    typeInBody();
    const typed = shownBody();
    await keepAfterOutside({ content: "外の本文" });
    expect(bodies).toEqual([typed]);
  },
);

it.each(["甲", aiBody("- 甲")])(
  "文があった本文を空にした操作は、「保持」で書く（%#）",
  async (body) => {
    row = { ...row, content: body };
    render(detail());
    act(() => {
      miniEditor().commands.selectAll();
      miniEditor().commands.deleteSelection();
    });
    const emptied = shownBody();
    await keepAfterOutside({ content: "外の本文" });
    expect(bodies).toEqual([emptied]);
    expect(prosemirrorToText(row.content).trim()).toBe("");
  },
);

it("本文の lint の無効化を切り替えた変更は、「保持」で書く", async () => {
  row = { ...row, content: aiBody("甲") };
  render(detail());
  act(() => {
    miniEditor().commands.updateAttributes("paragraph", {
      lintDisabled: ["*"],
    });
  });
  const toggled = shownBody();
  expect(toggled).toContain('"lintDisabled":["*"]');
  await keepAfterOutside({ content: "外の本文" });
  expect(bodies).toEqual([toggled]);
});

async function leaveBodyDraft() {
  const view = render(detail());
  failed = true;
  typeInBody();
  await tick(2500);
  await act(async () => view.unmount());
  await tick();
  bodies.length = 0;
  failed = false;
}
async function reopenWith(content: string) {
  row = { ...row, content, version: 2 };
  render(detail());
  await tick(2500);
  // 競合で保存が止まると、待つ側は止まったと知らされる。ここでは衝突の表示を見る。
  await act(async () => {
    await flushAllAutoSaves().catch(() => undefined);
  });
}

it.each([
  ["甲\r\n乙", "甲\n乙"],
  [mcpBody, mcpShown],
])(
  "戻した本文の下書きは、保存先の形だけが違っても競合にせず書く（%#）",
  async (body, moved) => {
    row = { ...row, content: body };
    await leaveBodyDraft();
    await reopenWith(moved);
    expect(conflict()).toBeNull();
    expect(bodies).toHaveLength(1);
    expect(prosemirrorToText(bodies[0])).toContain("追");
  },
);

it.each([
  ["甲\n乙", "甲\n丙"],
  ["甲", aiBody("甲")],
])(
  "戻した本文の下書きは、保存先の文か出典の印が違えば競合にして書かない（%#）",
  async (body, moved) => {
    row = { ...row, content: body };
    await leaveBodyDraft();
    await reopenWith(moved);
    expect(conflict()).toBeVisible();
    expect(bodies).toEqual([]);
    expect(row.content).toBe(moved);
  },
);

it("打って戻して保持した後に打ち足すと、保存先と照合して知らせ、外の値を残す", async () => {
  row = { ...row, content: "甲\r\n乙" };
  render(detail());
  typeInBody();
  revertBody("undo");
  await keepAfterOutside({ content: "外の本文" });
  expect(conflict()).toBeNull();
  typeInBody();
  await tick(2500);
  expect(bodies).toEqual([]);
  expect(conflict()).toBeVisible();
  expect(row.content).toBe("外の本文");
});

function mockSummaryRead(reject: () => boolean) {
  const original = Object.getOwnPropertyDescriptor(
    Editor.prototype,
    "commands",
  )!.get!;
  const commands = vi
    .spyOn(Editor.prototype, "commands", "get")
    .mockImplementation(function (this: Editor) {
      const commands = original.call(this);
      if (
        reject() &&
        this.options.editorProps.attributes &&
        "data-ui-typography" in this.options.editorProps.attributes
      )
        commands.setContent = () => {
          throw new Error("summary read");
        };
      return commands;
    });
  onTestFinished(() => {
    commands.mockRestore();
  });
}

it.each(["生成", "再表示"])(
  "読込み失敗中は予約した概要を自動保存も書き切りもしない（%s）",
  async (mode) => {
    let reject = false;
    mockSummaryRead(() => reject);
    if (mode === "生成") row = { ...row, summary: "" };
    const view = render(detail());
    if (mode === "生成") {
      reject = true;
      generate.mockResolvedValueOnce("生成");
      await act(async () => {
        fireEvent.click(button());
      });
    } else {
      appendSummary(field(), "追");
      view.rerender(detail("research"));
      reject = true;
      view.rerender(detail());
    }
    const expected = mode === "生成" ? plain("生成") : edited;
    expect(isSummaryEditable(field())).toBe(false);
    expect(summaryText(field())).toBe(summaryDisplay(expected));
    await tick(1100);
    expect(writes).toEqual([]);
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    await expect(flushAllAutoSaves()).rejects.toThrow();
    expect(writes).toEqual([]);
    view.rerender(detail("research"));
    reject = false;
    view.rerender(detail());
    expect(isSummaryEditable(field())).toBe(true);
    expect(summaryMarks(field())).toEqual(mode === "生成" ? [] : spans);
    await tick(1100);
    expect(writes).toEqual([expected]);
    expect(dirty()).toBe(false);
  },
);

it("照合を待つ間に読込みが失敗した概要を送らない", async () => {
  let reject = false;
  mockSummaryRead(() => reject);
  const create = vi.spyOn(drafts, "createCodexDraftBase");
  onTestFinished(() => {
    create.mockRestore();
  });
  const view = render(detail());
  const base = create.mock.results[0].value;
  let finish!: () => void;
  vi.spyOn(base, "assertStillBased").mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  appendSummary(field(), "追");
  const flush = flushAllAutoSaves();
  await tick();
  view.rerender(detail("research"));
  reject = true;
  view.rerender(detail());
  expect(isSummaryEditable(field())).toBe(false);
  await act(async () => {
    finish();
    await expect(flush).rejects.toThrow();
  });
  expect(writes).toEqual([]);
  expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
  view.rerender(detail("research"));
  reject = false;
  view.rerender(detail());
  await tick(1100);
  expect(writes).toEqual([edited]);
});

it.each(["作成直後", "読込み後"])(
  "破棄済みの editor を使わず、新しい欄で全文を読み直す（%s）",
  (when) => {
    const onChange = vi.fn();
    const read = vi.fn();
    const show = () => (
      <SummaryField
        value={marked}
        onChange={onChange}
        onReadState={read}
        readOnly={false}
        rows={3}
        ariaLabel="概要"
        placeholder=""
        testId="codex-detail-summary"
      />
    );
    if (when === "作成直後") {
      const mount = Editor.prototype.mount;
      const spy = vi
        .spyOn(Editor.prototype, "mount")
        .mockImplementationOnce(function (this: Editor, el) {
          mount.call(this, el);
          this.destroy();
        });
      onTestFinished(() => {
        spy.mockRestore();
      });
      expect(() => render(show())).not.toThrow();
    } else {
      const view = render(show());
      const old = (field() as HTMLElement & { editor: Editor }).editor;
      old.destroy();
      view.rerender(show());
      expect((field() as HTMLElement & { editor: Editor }).editor).not.toBe(
        old,
      );
    }
    expect(read.mock.calls).toEqual(
      when === "作成直後" ? [[true]] : [[true], [true]],
    );
    expect(summaryText(field())).toBe("甲乙丙丁");
    expect(summaryMarks(field())).toEqual(spans);
    expect(onChange).not.toHaveBeenCalled();
    appendSummary(field(), "追");
    expect(onChange).toHaveBeenCalledExactlyOnceWith(edited);
  },
);

it.each([true, false])(
  "読み込めない文書を上書きせず、再読で編集可に戻る（初回 %s）",
  async (initial) => {
    let reject = initial;
    mockSummaryRead(() => reject);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      error.mockRestore();
      warn.mockRestore();
    });
    const read = vi.fn();
    const show = (value: string) => (
      <SummaryField
        value={value}
        onReadState={read}
        onChange={vi.fn()}
        testId="probe"
        rows={3}
        readOnly={false}
        ariaLabel="概要"
        placeholder=""
      />
    );
    const probe = render(show(initial ? marked : ""));
    if (!initial) {
      reject = true;
      probe.rerender(show(marked));
    }
    expect(read).toHaveBeenLastCalledWith(false);
    expect(screen.getByTestId("probe")).toHaveValue("甲乙丙丁");
    probe.unmount();
    reject = initial;
    row = { ...row, summary: initial ? "" : marked };
    render(detail());
    if (!initial) {
      reject = true;
      await reload("");
    }
    expect(isSummaryEditable(field())).toBe(false);
    fireEvent.click(button());
    expect(generate).not.toHaveBeenCalled();
    await tick(1100);
    expect(writes).toEqual([]);
    expect(
      JSON.stringify([...error.mock.calls, ...warn.mock.calls]),
    ).not.toMatch(/甲乙丙丁|chatMessageId/);
    reject = false;
    await reload(marked);
    expect(isSummaryEditable(field())).toBe(true);
    expect(summaryMarks(field())).toEqual(spans);
  },
);

const mark = { type: "authorship", attrs: attrs("ai") };
const invalid = [
  doc({ type: "mention" }),
  doc({ type: "paragraph" }),
  doc({ type: "text", text: "甲", marks: [{ type: "bold" }] }),
  doc(text("甲", { ...attrs("ai"), other: 1 })),
  doc(text("甲", { source: "ai", model: 1 })),
  doc(text("甲", {})),
  doc(text("甲", { source: "other" })),
  doc(text("甲", { source: "ai", originalLength: 2 ** 53 + 1 })),
  doc({ type: "hardBreak", marks: [mark] }),
  doc({ ...text("甲"), marks: [mark, mark] }),
  doc({ ...text("甲"), marks: {} }),
  doc({ ...text("甲"), attrs: [] }),
  doc({ type: "text", text: 1 }),
  doc({ ...text("甲"), other: 0 }),
  ...[
    { type: "doc", content: {} },
    { type: "doc", content: [text("甲")] },
    { type: "doc", marks: [mark] },
    { type: "doc", content: [{ type: "paragraph", marks: [mark] }] },
  ].map((x) => JSON.stringify(x)),
];
it.each(invalid)(
  "安全に編集できない概要だけを読み取り専用にする（%#）",
  async (summary) => {
    row = { ...row, summary };
    const view = render(detail());
    expect(summaryText(field())).toBe(summaryDisplay(summary));
    expect(isSummaryEditable(field())).toBe(false);
    view.rerender(detail("research"));
    const memo = screen
      .getByTestId("codex-detail-content")
      .querySelector<HTMLElement>(".ProseMirror")!;
    replaceSummary(memo, "メモ");
    await tick(2100);
    expect(notes).toHaveLength(1);
    expect(writes).toEqual([]);
    view.rerender(detail());
    await reload(marked);
    expect(isSummaryEditable(field())).toBe(true);
    expect(summaryText(field())).toBe("甲乙丙丁");
    expect(summaryMarks(field())).toEqual(spans);
  },
);

it("競合で下書きと同じ概要を再読込みした後は以前の文に戻さない", async () => {
  render(detail());
  appendSummary(field(), "追");
  row = { ...row, summary: stored(edited), version: 2 };
  showConflict();
  await choose("reload");
  expect(conflict()).toBeNull();
  undoSummary(field());
  expect(summaryText(field())).toBe("甲乙丙丁追");
  expect(summaryMarks(field())).toEqual(spans);
  await tick(1100);
  expect(writes).toEqual([]);
  expect(dirty()).toBe(false);
});

it.each(["甲乙丙丁", "更新"])(
  "外からの読み直しだけでは書かず、新しい出典を残す（%s）",
  async (value) => {
    render(detail());
    const a = attrs("ai");
    await reload(doc(text(value, a)));
    await tick(1200);
    expect(writes).toEqual([]);
    expect(summaryText(field())).toBe(value);
    expect(summaryMarks(field())).toEqual([
      { from: 0, to: value.length, attrs: a },
    ]);
    appendSummary(field(), "追");
    await tick(1100);
    expect(writes).toEqual([doc(text(value, a), text("追"))]);
  },
);
it.each(["平文", " 前\r\n後 ", marked, summaryDocFromPlain(""), "", null])(
  "触れていない概要は保存も退避もしない（%#）",
  async (summary) => {
    row = { ...row, summary };
    const view = render(detail());
    act(() => useAttributionStore.setState({ showAttribution: true }));
    view.rerender(detail("details", true));
    view.rerender(detail());
    act(() =>
      useCodexStore.setState({ previewPhaseByEntry: { item: "__base__" } }),
    );
    act(() => useCodexStore.setState({ previewPhaseByEntry: {} }));
    view.rerender(detail("timeline"));
    expect(view.container.querySelector("output")?.textContent).toBe(
      summaryDisplay(summary),
    );
    view.rerender(detail());
    await act(async () => {
      external().bumpReloadNonce(key);
    });
    await tick(1200);
    expect(dirty()).toBe(false);
    row = { ...row, id: "next" };
    view.rerender(detail());
    view.unmount();
    await tick();
    expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
    expect(writes).toEqual([]);
  },
);

it.each(
  [
    "同じ文",
    "別の文",
    "読取専用",
    "プレビュー",
    "未知の印",
    "別タブで更新",
  ].flatMap((mode) => [false, true].map((tab) => ({ mode, tab }))),
)(
  "生成応答を受け取る時の概要を照合する（$mode・別タブ $tab）",
  async ({ mode, tab }) => {
    row = { ...row, summary: "" };
    const view = render(detail());
    let finish!: (value: string) => void;
    generate.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(button());
    expect(generate).toHaveBeenCalledTimes(1);
    const same = mode === "同じ文" || mode === "別タブで更新";
    if (mode === "同じ文") await reload(marked);
    view.rerender(detail(tab ? "research" : "details", mode === "読取専用"));
    if (mode === "プレビュー")
      act(() =>
        useCodexStore.setState({ previewPhaseByEntry: { item: "__base__" } }),
      );
    if (mode === "別タブで更新") await reload(marked);
    if (mode === "未知の印") await reload(invalid[2]);
    await act(async () => finish(same ? "甲乙丙丁" : "生成"));
    await tick(1100);
    expect(writes).toEqual(mode === "別の文" ? [plain("生成")] : []);
    act(() => useCodexStore.setState({ previewPhaseByEntry: {} }));
    view.rerender(detail());
    expect(summaryText(field())).toBe(summaryDisplay(row.summary));
    expect(summaryMarks(field())).toEqual(same ? spans : []);
  },
);

it.each(
  ["", marked, '{"type":"doc"}', plain("字"), "\ud800"].flatMap((value) =>
    [true, false].map((keep) => ({ value, keep })),
  ),
)("概要の保存要求には文書か空文字を渡す（%#）", async ({ value, keep }) => {
  // 文字で書いた文書から印つきの文書への編集も含む。
  row = { ...row, summary: value === marked ? plain(marked) : marked };
  render(detail());
  if (value === marked) {
    const editor = (
      field() as HTMLElement & { editor: import("@tiptap/core").Editor }
    ).editor;
    act(() => {
      editor.commands.setContent(summaryEditorDoc(marked));
    });
  } else replaceSummary(field(), value);
  if (keep) {
    showConflict();
    await choose("keep");
  } else
    await act(async () => {
      await flushAllAutoSaves();
    });
  expect(writes).toEqual([
    value === marked ? marked : plain(value === "\ud800" ? "�" : value),
  ]);
});
