// @vitest-environment happy-dom
import { paneMockState } from "./editorPaneMocks.testSupport";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  changeEvents,
  codexEntries,
  codexEntryPhases,
  snippets,
} from "@/db/schema";
import {
  pollExternalWritesForTest,
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { hasPendingOrFailedAutoSaveForDocument } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { persistedVersion } from "@/lib/saveOutcome";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { EditorPane } from "./EditorPane";
import { defaultEditorDocumentServices as saves } from "./document/saveEditorDocument";
import { treeDocumentKey } from "./document/treeDocumentStorage";
import { saveScene } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import {
  append,
  doc,
  docText,
  flush,
  installSceneStorage,
} from "./sceneBodyDateSave.testSupport";
import { useSceneContentStore } from "./sceneContentStore";
import { useTabStore } from "./tabStore";

vi.mock("@/application/externalWrites/externalWriteProjectors", () => ({
  getExternalWriteProjectors: () => ({}),
}));
vi.mock("@/features/concurrency/externalWriteCodexFanOut", () => ({
  fanOutCodexChanges: vi.fn(),
}));

const scene = makeNodeData({ id: "reload-version", status: "draft" });
const { id, projectId } = scene;
const other = makeNodeData({ id: "other-scene", status: "draft" });
const banner = () => screen.queryByTestId("external-edit-conflict");
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

function select(
  table:
    | typeof codexEntries
    | typeof snippets
    | typeof codexEntryPhases
    | typeof changeEvents,
  row: Record<string, unknown>,
) {
  const record = Object.fromEntries(
    Object.entries(getTableColumns(table)).map(([key, column]) => [
      column.name,
      row[key] ?? null,
    ]),
  );
  return { ok: true, value: { rows: [record] } };
}

function CentralPane() {
  const tab = useTabStore(
    (s) => s.tabs.find((t) => t.nodeId === s.activeTabId)!,
  );
  return (
    <EditorPane
      nodeId={tab.nodeId}
      contentType={tab.contentType}
      groupIndex={0}
      onFocus={() => {}}
    />
  );
}

async function open(kind: "scene" | "codex" | "snippet", node = scene) {
  // 通知番号を初期化すると再読が始まるため、画面を閉じてから解除する。
  onTestFinished(() => {
    stopExternalWriteFeed();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  paneMockState.editors.length = 0;
  paneMockState.Ribbon = (
    await vi.importActual<typeof import("./EditorPaneRibbon")>(
      "./EditorPaneRibbon",
    )
  ).EditorPaneRibbon;
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "fixture.gdx", openRevision: 1 });
  useProjectStore.setState({ currentProjectId: projectId });
  const nodes = [node, other];
  useTreeStore.setState({ projectId, nodes, scenes: nodes });
  useSceneContentStore.getState().resetForProject();
  useTabStore.setState(useTabStore.getInitialState());
  const tabs = useTabStore.getState();
  tabs.openPinned(other.id);
  if (kind === "codex") tabs.openCodexTab(id, "__base__");
  else if (kind === "snippet") tabs.openSnippetTab(id);
  else tabs.openPinned(id);

  const next = installSceneStorage(other, "[]");
  next.row.content = doc("別の場面");
  const { bridge, row } = installSceneStorage(node, "[]");
  if (kind === "snippet") row.content = "<p>old body</p>";
  const log: string[] = [];
  const latency = vi.fn((_leg: string) => 0);
  const leg = async (name: string) => {
    const ms = latency(name);
    if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
  };
  let sequence = 0;
  vi.stubGlobal("grimodex", {
    ...bridge,
    async invoke(command: string, args: Parameters<typeof bridge.invoke>[1]) {
      if (args?.params?.includes(other.id))
        return next.bridge.invoke(command, args);
      const sql = args?.sql ?? "";
      if (sql.includes('from "change_events"')) {
        sequence++;
        return select(changeEvents, {
          id: sequence,
          sequence,
          projectId,
          sessionId: "other",
          domain: "codex",
          entityType: "codex_entry",
          entityId: "other-entry",
          opType: "codex.renamePropagate",
        });
      }
      if (sql.includes('from "codex_entry_phases"')) {
        await leg("段階");
        log.push("段階");
        await leg("段階の応答");
        return select(codexEntryPhases, {
          id: "phase",
          entryId: id,
          version: 0,
        });
      }
      if (sql.includes('from "codex_phase_detail_overrides"')) {
        await leg("独自項目");
        log.push("独自項目");
        await leg("独自項目の応答");
      }
      if (
        sql.includes('"content"') &&
        /from "(tree_nodes|codex_entries|snippets)"/.test(sql)
      ) {
        await leg("本文");
        log.push(`本文${row.version}`);
        const result =
          kind === "scene"
            ? await bridge.invoke(command, args)
            : select(kind === "snippet" ? snippets : codexEntries, row);
        await leg("本文の応答");
        return result;
      }
      return bridge.invoke(command, args);
    },
  });
  const save = async (content: string, base: number) => {
    await leg("保存");
    expect(base).toBe(row.version);
    row.content = content;
    const version = ++row.version;
    await leg("保存の応答");
    log.push(`保存${version}`);
    return persistedVersion(version);
  };
  vi.spyOn(saves, "updateCodexText").mockImplementation((_, data, options) =>
    save(data.content, options.baseVersion),
  );
  vi.spyOn(saves, "updateSnippet").mockImplementation((_, data, options) =>
    save(data.content, options.baseVersion),
  );
  vi.spyOn(saves, "persistSceneBody").mockImplementation(
    async (_, body, options) => {
      const contentJson = JSON.stringify(body.toJSON());
      await save(contentJson, options.baseVersion);
      return {
        contentJson,
        contentVersion: row.version,
        contentUpdatedAt: row.updatedAt,
        foreshadowRows: [],
      };
    },
  );
  await processExternalEventsForTest([], projectId);
  render(<CentralPane />);
  const editor = paneMockState.editors[0] as Editor;
  await waitFor(() => expect(editor.getText()).toBe("old body"));
  log.length = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return { editor, row, log, latency };
}

async function saveAndNotify(delay = 0) {
  let pending!: Promise<void>;
  await act(async () => {
    pending = saveScene(id);
    await vi.advanceTimersByTimeAsync(delay);
  });
  await act(() => pollExternalWritesForTest());
  await advance(300);
  await pending;
}

it.each([
  ["場面", "scene"],
  ["項目", "codex"],
  ["断片", "snippet"],
] as const)(
  "%sの本文を読んだ後に保存が確定しても、保存の前の編集が残る通知は帯で作者に選ばせる",
  async (_, kind) => {
    const { editor, log, latency } = await open(kind);
    append(editor, "追記");
    latency.mockImplementation((leg) => {
      if (leg === "保存") return 3;
      if (leg === (kind === "codex" ? "段階" : "本文の応答")) return 5;
      return 1;
    });
    await saveAndNotify();
    expect(editor.getText()).toBe("old body追記");
    expect(banner()).toBeVisible();
    expect(log).toEqual(["保存1"]);
  },
);

it("読んだ版が保存の結果と同じでも、保存の前の編集が残る通知は帯で作者に選ばせる", async () => {
  const { editor, log, latency } = await open("codex");
  append(editor, "追記");
  latency.mockImplementation((leg) => (leg === "保存の応答" ? 4 : 1));
  await saveAndNotify(2);
  expect(banner()).toBeVisible();
  expect(log).not.toContain("本文1");
});

it("版を照合して読み直している間も、最新の本文を反映するまで入力を止める", async () => {
  const { editor, row, log, latency } = await open("codex");
  append(editor, "追記");
  await act(() => saveScene(id));
  Object.assign(row, { version: 0, content: doc("old body") });
  log.length = 0;
  latency.mockReturnValue(1);
  await act(() => pollExternalWritesForTest());
  await advance(6);
  expect(log).toEqual(["本文0", "段階", "独自項目"]);
  Object.assign(row, { version: 2, content: doc("外の文") });
  expect(editor.isEditable).toBe(false);
  append(editor, "読取り中");
  expect(editor.getText()).toBe("old body追記");
  await advance(6);
  expect(log).toContain("本文2");
  expect(editor.getText()).toBe("外の文");
  expect(editor.isEditable).toBe(true);
  expect(banner()).toBeNull();
});

it.each(["保持", "読み直し"])(
  "古い版を二度読み直した後の帯で%sを選べる",
  async (choice) => {
    const { editor, row, log } = await open("codex");
    append(editor, "追記");
    await act(() => saveScene(id));
    Object.assign(row, { version: 0, content: doc("old body") });
    log.length = 0;
    await act(() => pollExternalWritesForTest());
    expect(log).toEqual(Array(3).fill(["本文0", "段階", "独自項目"]).flat());
    expect(editor.getText()).toBe("old body追記");
    expect(banner()).toBeVisible();
    Object.assign(row, { version: 2, content: doc("外の文") });
    append(editor, "続き");
    const keep = choice === "保持";
    await act(async () =>
      fireEvent.click(
        screen.getByTestId(
          keep ? "external-edit-keep" : "external-edit-reload",
        ),
      ),
    );
    expect(banner()).toBeNull();
    expect(editor.getText()).toBe(keep ? "old body追記続き" : "外の文");
    if (keep) {
      await act(() => saveScene(id));
      expect(row.content).toContain("続き");
    }
  },
);

it.each([
  ["scene", "保持"],
  ["scene", "読み直す"],
  ["note", "保持"],
  ["note", "読み直す"],
] as const)(
  "%s：保持した本文の保存予約中に次の通知が届いたら、帯で「%s」を選べる",
  async (nodeType, choice) => {
    const { editor, row } = await open("scene", { ...scene, nodeType });
    const key = treeDocumentKey(id);
    const dirty = () => useEditorSessionStore.getState().isDocumentDirty(key);
    const notify = (text: string) => {
      row.content = doc(text);
      const sequence = ++row.version;
      return act(() =>
        processExternalEventsForTest(
          [
            {
              id: sequence,
              sequence,
              eventUid: `event-${sequence}`,
              projectId,
              sessionId: "other",
              domain: "editor",
              opType: "doc.step",
              entityType: nodeType,
              entityId: id,
              sceneId: id,
              payload: "{}",
              timestamp: Date.now(),
              prevHash: String(sequence - 1),
              hash: String(sequence),
            },
          ],
          projectId,
        ),
      );
    };
    const choose = async (button: "keep" | "reload") => {
      await act(async () =>
        fireEvent.click(screen.getByTestId(`external-edit-${button}`)),
      );
      if (nodeType === "scene" && button === "keep") {
        fireEvent.click(
          screen.getByText(i18next.t("externalWrite.merge.useMine")),
        );
        await act(async () =>
          fireEvent.click(
            screen.getByText(i18next.t("externalWrite.merge.apply")),
          ),
        );
      }
    };
    const ai = useInlineAiStore.getState();
    act(() => {
      ai.startGeneration({
        commandId: "insert",
        mode: "insert",
        originalRange: null,
        originalText: "",
        insertPos: 1,
        abortController: new AbortController(),
        activeEditor: editor,
      });
    });
    try {
      await notify("外の文");
    } finally {
      act(() => ai.reset());
    }
    expect(banner()).toBeVisible();
    expect(dirty()).toBe(false);
    await choose("keep");
    expect(banner()).toBeNull();
    expect(dirty()).toBe(true);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);

    await notify("次の外の文");
    expect.soft(editor.getText()).toBe("old body");
    expect.soft(dirty()).toBe(true);
    expect.soft(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
    expect(banner()).toBeVisible();
    const keep = choice === "保持";
    await choose(keep ? "keep" : "reload");
    expect(banner()).toBeNull();
    await flush();
    expect(editor.getText()).toBe(keep ? "old body" : "次の外の文");
    expect(docText(row.content)).toBe(editor.getText());
    expect(row.version).toBe(keep ? 3 : 2);
    expect(dirty()).toBe(false);
    await notify("保存後の通知");
    expect(editor.getText()).toBe("保存後の通知");
    expect(banner()).toBeNull();
  },
);

const switchTo = (target: string) =>
  act(async () => useTabStore.getState().setActiveTab(target));

it.each(["scene", "codex", "snippet"] as const)(
  "%s：通知の読取り中に別の場面へ移り、入り直すと直前に保存した文がある",
  async (kind) => {
    const { editor, row, latency, log } = await open(kind);
    const current = () => paneMockState.editors.at(-1) as Editor;
    append(editor, "追記");
    await act(() => saveScene(id));
    expect(row.content).toContain("old body追記");
    log.length = 0;
    latency.mockImplementation((leg) => (leg === "本文の応答" ? 50 : 0));
    await act(() => pollExternalWritesForTest());
    expect(log).toEqual(["本文1"]);
    expect(editor.isEditable).toBe(false);
    append(editor, "読取り中");
    expect(editor.getText()).toBe("old body追記");
    await switchTo(other.id);
    expect(current().getText()).toBe("別の場面");
    await advance(50);
    expect(current().getText()).toBe("別の場面");
    latency.mockReturnValue(0);
    await switchTo(id);
    expect(current().getText()).toBe("old body追記");
    expect(current().isEditable).toBe(true);
    expect(banner()).toBeNull();
    expect(row.version).toBe(1);
  },
);

it("先の通知の応答前に元の項目へ入り直したら、後で読んだ本文を保つ", async () => {
  const { editor, row, latency, log } = await open("codex");
  latency.mockImplementation((leg) => (leg === "本文の応答" ? 50 : 0));
  await act(() => pollExternalWritesForTest());
  expect(log).toEqual(["本文0"]);
  expect(editor.isEditable).toBe(false);
  await switchTo(other.id);
  Object.assign(row, { version: 1, content: doc("次の文") });
  latency.mockReturnValue(0);
  await switchTo(id);
  const current = paneMockState.editors.at(-1) as Editor;
  expect(current.getText()).toBe("次の文");
  append(current, "続き");
  await advance(50);
  expect(current.getText()).toBe("次の文続き");
  expect(banner()).toBeNull();
});

it.each([1, 2, 3, 4])(
  "項目の保存と通知の間隔と往復の時間を変えても、作者の文を失わず帯か保存後の本文に進む（第%i組）",
  async (group) => {
    const { editor, log, latency } = await open("codex");
    // 同じ順を再現できるよう、片道ごとに固定の種から 1〜13 ms を選ぶ。
    let seed = 25 + group * 20;
    latency.mockImplementation(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return 1 + (seed % 13);
    });
    let bands = 0;
    for (let i = 0; i < 20; i++) {
      // 帯が残ると保存が止まるので、前の回の帯は「保持」で外してから進める。
      const keep = screen.queryByTestId("external-edit-keep");
      if (keep) {
        fireEvent.click(keep);
        await advance(300);
      }
      log.length = 0;
      const before = editor.getText();
      append(editor, "文");
      await saveAndNotify((i * 4 + group - 1) % 24);
      if (banner() !== null) bands++;
      expect(editor.getText()).toBe(before + "文");
      expect(log).toContain(`保存${i + 1}`);
      expect(log.includes("独自項目") || banner() !== null).toBe(true);
    }
    expect(bands).toBeGreaterThan(0);
  },
);
