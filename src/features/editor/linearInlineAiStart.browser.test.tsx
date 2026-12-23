import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Editor, JSONContent } from "@tiptap/core";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useProjectStore } from "@/features/project/projectStore";
import { loadSceneFull } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  discardAllAutoSaves,
  hasPendingOrFailedAutoSaveForDocument,
} from "@/hooks/useAutoSave";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import i18next from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { runGridBeatMutation } from "./beat/gridBeatMutationQueue";
import { documentKeyForEditor } from "./document/documentKey";
import { awaitAllCoordinatedDocumentMutations } from "./document/documentSaveCoordinator";
import {
  _resetRetainedEditorRecoveryDraftsForTests,
  collectEditorRecoveryDrafts,
  saveScene,
} from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { generateInlineAi } from "./inlineAi/inlineAiApi";
import { getInlineAiCommands } from "./inlineAi/inlineAiCommands";
import { useInlineAiStore } from "./inlineAi/inlineAiStore";
import { resetPendingGuardThrottle } from "./inlineAi/pendingGuard";
import { useLinearEditorStore } from "./linearEditorStore";
import { LinearSceneBlock } from "./LinearSceneBlock";

vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  loadSceneFull: vi.fn(),
  getSceneVersion: async (id: string) => db[id].version,
  getNode: async () => null,
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => null,
}));
vi.mock("@/features/attribution/api", async (original) => ({
  ...(await original<typeof import("@/features/attribution/api")>()),
  loadAuthorshipSpans: async () => [],
}));
vi.mock("./inlineAi/inlineAiApi", async (original) => ({
  ...(await original<typeof import("./inlineAi/inlineAiApi")>()),
  generateInlineAi: vi.fn(),
}));

const A = "linear-a";
const B = "linear-b";
const projectId = "linear-project";
const scenes = [A, B].map((id) =>
  makeNodeData({ id, projectId, status: "draft" }),
);
const key = (id: string) => documentKeyForEditor("scene", id);
const pending = (id = A) => hasPendingOrFailedAutoSaveForDocument(key(id));
const owner = () => useLinearEditorStore.getState().inlineAiOwnerSceneId;
const ai = useInlineAiStore.getState;
const send = vi.mocked(generateInlineAi);
const delay = 2000;
const db: Record<string, { content: string; version: number }> = {};
const issues: { id: string; base: number; text: string }[] = [];
const atStart: {
  id: string;
  pending: boolean;
  version: number;
  text: string;
  issued: number;
}[] = [];
const ownedWrites: string[] = [];
const gates: (() => void)[] = [];
const saves: Promise<void>[] = [];
const foreshadowReply: { rows: unknown[] } = { rows: [] };
let unsubscribe: () => void;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  gates.push(release);
  return { promise, release };
}

function holdSave() {
  const hold = gate();
  saves.push(hold.promise);
  return hold.release;
}

function body(content: string) {
  const doc: JSONContent = JSON.parse(content);
  return doc.content![0].content!.map((node) => node.text).join("");
}

function installBridge() {
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: async (
      cmd: string,
      args?: {
        payload: { sceneId: string; baseVersion: number; contentJson: string };
      },
    ) => {
      if (cmd === "db_execute") return { ok: true, value: { rows: [] } };
      if (cmd === "narrative_extraction_capture_workspace_binding")
        return { ok: true, value: { authorityInstanceId: "1" } };
      if (cmd !== "save_scene_body_bundle") return { ok: true, value: null };
      const {
        sceneId: id,
        baseVersion: base,
        contentJson: content,
      } = args!.payload;
      if (
        ai().status !== "idle" &&
        ai().activeEditor === useLinearEditorStore.getState().editorsById[id]
      )
        ownedWrites.push(id);
      issues.push({ id, base, text: body(content) });
      await saves.shift();
      db[id].content = content;
      return {
        ok: true,
        value: {
          contentVersion: ++db[id].version,
          contentUpdatedAt: new Date().toISOString(),
          placedBeatPreview: null,
          unplacedBeatPreview: null,
          foreshadowRows: foreshadowReply.rows,
          dbTransactionCount: 1,
        },
      };
    },
  });
}

function reply(text: string, wait?: Promise<void>) {
  send.mockImplementationOnce(async (_command, _context, chunk) => {
    if (text) chunk(text);
    await wait;
    return { text, model: "test", stopReason: "done", promptText: "" };
  });
}

beforeEach(() => {
  installBridge();
  vi.spyOn(toast, "info");
  publishCurrentProjectId(projectId);
  setCurrentWorkspaceIdentity({ path: "/linear.gdx", openRevision: 1 });
  useProjectStore.setState({ currentProjectId: projectId });
  seedWritableProject();
  useTreeStore.setState({
    nodes: scenes,
    scenes,
    activeSceneId: A,
    projectId,
    nodePreviews: {},
    charCounts: {},
  });
  useEditorSessionStore.getState().resetForProject();
  for (const { id } of scenes) {
    db[id] = {
      version: 0,
      content: JSON.stringify({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "稿" }] },
        ],
      }),
    };
  }
  vi.mocked(loadSceneFull).mockImplementation(async (id) => ({
    ...db[id],
    unplacedBeatsDoc: "[]",
    projectId,
  }));
  send.mockResolvedValue({
    text: "",
    model: "test",
    stopReason: "done",
    promptText: "",
  });
  unsubscribe = useInlineAiStore.subscribe((state, previous) => {
    if (previous.status !== "idle" || state.status !== "generating") return;
    const editors = useLinearEditorStore.getState().editorsById;
    const id = Object.keys(editors).find(
      (id) => editors[id] === state.activeEditor,
    )!;
    atStart.push({
      id,
      pending: pending(id),
      version: db[id].version,
      text: body(db[id].content),
      issued: issues.length,
    });
  });
});

afterEach(async () => {
  unsubscribe();
  await act(async () => {
    for (const release of gates) release();
    await awaitAllCoordinatedDocumentMutations();
  });
  expect.soft(ownedWrites).toEqual([]);
  expect
    .soft(toast.info)
    .not.toHaveBeenCalledWith(i18next.t("inlineAi.pendingBlocked"));
  discardAllAutoSaves();
  cleanup();
  useInlineAiStore.getState().reset();
  useLinearEditorStore.getState().setInlineAiOwner(null);
  useExternalWriteStore.getState().clear();
  _resetRetainedEditorRecoveryDraftsForTests();
  _resetEditorAnalysisSchedulerForTests();
  resetPendingGuardThrottle();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  issues.length =
    atStart.length =
    ownedWrites.length =
    saves.length =
    gates.length =
      0;
  foreshadowReply.rows = [];
  send.mockReset();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function mount(pair = false) {
  const blocks = scenes.slice(0, pair ? 2 : 1);
  const view = render(
    <>
      {blocks.map((scene) => (
        <LinearSceneBlock
          key={scene.id}
          sceneId={scene.id}
          scene={scene}
          isActive={scene.id === A}
          isMounted
          placeholderHeight={200}
          onFocus={() => {}}
          onHeightChange={() => {}}
        />
      ))}
    </>,
  );
  const editors = await waitFor(() => {
    const all = useLinearEditorStore.getState().editorsById;
    for (const { id } of blocks) expect(all[id]?.getText()).toBe("稿");
    return all;
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  for (const { id } of blocks) editors[id].commands.setTextSelection(2);
  return { ...view, editor: editors[A], neighbor: editors[B] };
}

const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
function type(editor: Editor, text = "甲") {
  act(() => {
    editor.commands.insertContent(text);
  });
}
async function slash(editor: Editor, arg?: string) {
  const command = getInlineAiCommands().find(
    (cmd) => cmd.id === (arg ? "describe" : "continue"),
  );
  await act(async () => {
    fireEvent(
      editor.view.dom,
      new CustomEvent("inlineai:slash-command", { detail: { command } }),
    );
  });
  if (arg) {
    await act(async () => {
      await import("./inlineAi/InlineAIPalette");
    });
    const input = screen.getByPlaceholderText(command!.argPlaceholder!);
    fireEvent.change(input, { target: { value: arg } });
    fireEvent.keyDown(input, { key: "Enter" });
  }
  await tick();
}
function conflict() {
  act(() =>
    useExternalWriteStore.getState().pushConflict({
      sceneId: A,
      documentKey: key(A),
      domain: "editor",
      opType: "scene.update",
      entityId: A,
    }),
  );
}
function started(version: number, text: string, issued: number, id = A) {
  return { id, pending: false, version, text, issued };
}
const first = { id: A, base: 0, text: "稿甲" };

it.each(["slash", "引数パレット"])(
  "L1 予約だけの稿を一度前倒しで保存し、確定の後に始める（%s）",
  async (entry) => {
    const { editor } = await mount();
    const release = holdSave();
    type(editor);
    expect(pending()).toBe(true);
    await slash(editor, entry === "slash" ? undefined : "続き");
    expect({ issues, atStart }).toEqual({ issues: [first], atStart: [] });
    expect(db[A].version).toBe(0);
    expect(send).not.toHaveBeenCalled();
    release();
    await tick();
    expect(atStart).toEqual([started(1, "稿甲", 1)]);
    expect(send).toHaveBeenCalledOnce();
    if (entry !== "slash") expect(send.mock.calls[0][1].arg).toBe("続き");
    await tick(delay);
    expect(issues).toEqual([first]);
  },
);

it("L2 直接保存で確定した後は書き直さず、開始の時に予約が無く、旧期限の後も書かない", async () => {
  const { editor } = await mount();
  const stream = gate();
  reply("", stream.promise);
  type(editor);
  await saveScene(A);
  expect(issues).toEqual([first]);
  expect(pending()).toBe(true);
  await slash(editor);
  expect.soft(atStart).toEqual([started(1, "稿甲", 1)]);
  await tick(delay + 50);
  expect(issues).toEqual([first]);
  expect(db[A].version).toBe(1);
  expect(send).toHaveBeenCalledOnce();
});

it("L3 通常の保存の途中に直接保存が並んでも、最新稿の確定の後に一度だけ始める", async () => {
  const { editor, neighbor } = await mount(true);
  async function sequence(id: string, ed: Editor, start: boolean) {
    const offset = issues.length;
    const normal = holdSave();
    const direct = holdSave();
    type(ed);
    await tick(delay);
    expect(issues.slice(offset)).toEqual([{ ...first, id }]);
    type(ed, "乙");
    const saved = Promise.allSettled([saveScene(id)]);
    if (start) await slash(ed);
    expect.soft(atStart).toEqual([]);
    normal();
    await tick();
    expect.soft(issues[offset + 1]).toEqual({ id, base: 1, text: "稿甲乙" });
    expect.soft(db[id].version).toBe(1);
    expect.soft(atStart).toEqual([]);
    direct();
    expect(await saved).toEqual([{ status: "fulfilled", value: undefined }]);
    await tick(delay + 50);
    expect(body(db[id].content)).toBe("稿甲乙");
    expect(pending(id)).toBe(false);
    return { count: issues.length - offset, version: db[id].version };
  }
  const baseline = await sequence(B, neighbor, false);
  expect(baseline).toEqual({ count: 3, version: 3 });
  const actual = await sequence(A, editor, true);
  expect(actual.count).toBeLessThanOrEqual(baseline.count);
  expect(actual.version).toBeLessThanOrEqual(baseline.version);
  expect(atStart).toEqual([started(2, "稿甲乙", baseline.count + 2)]);
  expect(send).toHaveBeenCalledOnce();
});

it("L4 生成の応答を待つ間にブロックを外しても、作者の稿だけが DB に残り、控えは空", async () => {
  const { editor, unmount } = await mount();
  const stream = gate();
  reply("案", stream.promise);
  type(editor);
  await slash(editor);
  expect(editor.getText()).toBe("稿甲案");
  expect(ai().status).toBe("generating");
  unmount();
  stream.release();
  await tick(delay);
  expect(ai().status).toBe("idle");
  expect(owner()).toBeNull();
  expect.soft(collectEditorRecoveryDrafts(true)).toEqual([]);
  expect.soft(issues).toEqual([first]);
  expect(body(db[A].content)).toBe("稿甲");
  expect(atStart).toEqual([started(1, "稿甲", 1)]);
});

it.each(["ブロックを外す", "場面の読み直し", "本文の追加入力"])(
  "L5 保存の途中で%sなら始めず、持ち主を残さない",
  async (change) => {
    const { editor, unmount } = await mount();
    const release = holdSave();
    type(editor);
    await tick(delay);
    expect(issues).toEqual([first]);
    await slash(editor);
    expect(atStart).toEqual([]);
    expect(owner()).toBe(A);
    if (change === "ブロックを外す") unmount();
    else if (change === "場面の読み直し") {
      act(() => useExternalWriteStore.getState().bumpReloadNonce(key(A)));
      await tick();
      expect(loadSceneFull).toHaveBeenCalledTimes(2);
    } else type(editor, "乙");
    release();
    await tick(50);
    expect(owner()).toBeNull();
    expect(pending()).toBe(change === "本文の追加入力");
    await tick(delay);
    expect(atStart).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    const expected =
      change === "本文の追加入力"
        ? [first, { id: A, base: 1, text: "稿甲乙" }]
        : [first];
    expect(issues).toEqual(expected);
    expect(db[A].version).toBe(expected.length);
    expect(body(db[A].content)).toBe(expected.at(-1)!.text);
  },
);

it("L6 保存を待つ間に隣のブロックが先に始まれば降り、隣の持ち主を変えない", async () => {
  const { editor, neighbor } = await mount(true);
  const release = holdSave();
  type(editor);
  await tick(delay);
  await slash(editor);
  expect(atStart).toEqual([]);
  await slash(neighbor);
  expect(owner()).toBe(B);
  release();
  await tick(delay);
  expect(owner()).toBe(B);
  expect(ai().activeEditor).toBe(neighbor);
  expect(atStart).toEqual([started(0, "稿", 1, B)]);
  expect(issues).toEqual([first]);
  expect(db[A].version).toBe(1);
  expect(send).toHaveBeenCalledOnce();
});

it.each(["採用", "一部を生成した後の却下", "空の却下"])(
  "L7 %s の後の保存は本文の変更時だけ一回",
  async (decision) => {
    const { editor } = await mount();
    const empty = decision === "空の却下";
    const partial = decision === "一部を生成した後の却下";
    const stream = gate();
    reply(empty ? "" : "案", partial ? stream.promise : undefined);
    await slash(editor);
    expect(atStart).toEqual([started(0, "稿", 0)]);
    expect(editor.getText()).toBe(empty ? "稿" : "稿案");
    if (partial) {
      fireEvent.keyDown(window, { key: "Escape" });
      stream.release();
    }
    await tick(delay);
    expect(ai().status).toBe("diffShown");
    expect(pending()).toBe(false);
    expect(issues).toEqual([]);
    fireEvent.keyDown(window, { key: decision === "採用" ? "Tab" : "Escape" });
    expect(ai().status).toBe("idle");
    expect(pending()).toBe(!empty);
    await tick(delay * 2);
    const text = decision === "採用" ? "稿案" : "稿";
    expect(issues).toEqual(empty ? [] : [{ id: A, base: 0, text }]);
    expect(db[A].version).toBe(empty ? 0 : 1);
    expect(body(db[A].content)).toBe(text);
    expect(send).toHaveBeenCalledOnce();
  },
);

it("L8 再試行は却下の後の稿を確定してから始める", async () => {
  const { editor } = await mount();
  reply("案");
  await slash(editor);
  expect(atStart).toEqual([started(0, "稿", 0)]);
  expect(editor.getText()).toBe("稿案");
  const release = holdSave();
  fireEvent.click(screen.getByText(/↺/));
  expect(editor.getText()).toBe("稿");
  expect(pending()).toBe(true);
  expect(issues).toEqual([]);
  await tick(50);
  expect({ issues, atStart }).toEqual({
    issues: [{ id: A, base: 0, text: "稿" }],
    atStart: [started(0, "稿", 0)],
  });
  release();
  await tick(delay);
  expect(atStart).toEqual([started(0, "稿", 0), started(1, "稿", 1)]);
  expect(issues).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["競合の帯", "Grid の未反映", "変換中"])(
  "L9 %s では始めず、解けた後も古い要求を始めない",
  async (reason) => {
    const { editor } = await mount();
    const grid = gate();
    if (reason === "競合の帯") conflict();
    if (reason === "Grid の未反映")
      void runGridBeatMutation(A, () => grid.promise);
    if (reason === "変換中") fireEvent.compositionStart(editor.view.dom);
    await slash(editor);
    expect(atStart).toEqual([]);
    expect(owner()).toBeNull();
    grid.release();
    if (reason === "変換中") fireEvent.compositionEnd(editor.view.dom);
    act(() => useExternalWriteStore.getState().shiftConflict(key(A)));
    await tick(10_000);
    expect(atStart).toEqual([]);
    expect(issues).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  },
);

it("L10 隣のブロックの編集は、差分の間も自分の期限で保存される", async () => {
  const { editor, neighbor } = await mount(true);
  reply("案");
  await slash(editor);
  expect(atStart).toEqual([started(0, "稿", 0)]);
  type(neighbor, "乙");
  await tick(delay - 1);
  expect(issues).toEqual([]);
  expect(pending(B)).toBe(true);
  await tick(1);
  expect(issues).toEqual([{ id: B, base: 0, text: "稿乙" }]);
  expect(db[B].version).toBe(1);
  expect(db[A].version).toBe(0);
  expect(ai().status).toBe("diffShown");
  expect(owner()).toBe(A);
});

it("L11 「自分の版を残す」の直後の AI は前倒しで書かず、通常の期限の保存が一度確定してから始める", async () => {
  const { editor } = await mount();
  type(editor);
  db[A].version = 4;
  conflict();
  fireEvent.click(screen.getByTestId("external-edit-keep"));
  await tick();
  expect(screen.queryByTestId("external-edit-conflict")).toBeNull();
  const release = holdSave();
  await slash(editor);
  await tick(delay - 1);
  expect({ issues, atStart, reserved: pending() }).toEqual({
    issues: [],
    atStart: [],
    reserved: true,
  });
  await tick(1);
  expect(issues).toEqual([{ ...first, base: 4 }]);
  expect(atStart).toEqual([]);
  expect(db[A].version).toBe(4);
  release();
  await tick(50);
  expect(atStart).toEqual([started(5, "稿甲", 1)]);
  await tick(delay);
  expect(issues).toHaveLength(1);
  expect(db[A].version).toBe(5);
  expect(send).toHaveBeenCalledOnce();
});

it("保存の応答に伏線の行がある場面でも、本文の保存の後に連続表示の AI が始まる", async () => {
  foreshadowReply.rows = [{ id: "foreshadow-linear", version: 1 }];
  const errors = vi.spyOn(toast, "error");
  const { editor } = await mount();
  type(editor);
  await slash(editor);
  await tick(delay + 50);
  expect({ issues, atStart, sends: send.mock.calls.length }).toEqual({
    issues: [first],
    atStart: [started(1, "稿甲", 1)],
    sends: 1,
  });
  expect(errors).not.toHaveBeenCalledWith(
    i18next.t("inlineAi.saveNotConfirmed"),
  );
});
