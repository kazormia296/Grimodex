/**
 * ビートの入力欄（Matrix の「ビート追加」）に打ちかけの字がある間に、AI が本文を書く。
 * 打った字、保存済みのビート、本文が DB にどう入るかを、手順ごとに確かめる。
 * 採用と却下をマウスで押す手順では、欄の外のクリックと同じ扱いで字を破棄する。
 * 本文の面、欄、保存の関数は実物を使い、IO の境界だけを置き換える。
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { getTableColumns, getTableName } from "drizzle-orm";
import { useState } from "react";
import initSqlJs, { type SqlValue } from "sql.js";
import wasm from "sql.js/dist/sql-wasm.wasm?url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { narrativeSceneScopeBindings, treeNodes } from "@/db/schema";
import { autoApplyProseProposal } from "@/features/agent-writes/autoApplyProse";
import {
  type PendingProseProposal,
  useProseStagingStore,
} from "@/features/agent-writes/proseStagingStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { EditorPane } from "@/features/editor/EditorPane";
import { LinearSceneBlock } from "@/features/editor/LinearSceneBlock";
import { addUnplacedBeatFromGrid } from "@/features/editor/beat/addUnplacedBeatFromGrid";
import { gridBeatScope } from "@/features/editor/beat/gridBeatMutationQueue";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "@/features/editor/beat/unplacedBeatsStore";
import { discardAllRegisteredEditorDrafts } from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { getInlineAiCommands } from "@/features/editor/inlineAi/inlineAiCommands";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import i18n from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { finishBeatDraft, getBeatDraft } from "./beatDraft";
import { BeatPopover } from "./menu/BeatPopover";

const ai = vi.hoisted(() => ({
  finished: null as Promise<void> | null,
  finish: () => {},
}));
vi.mock("@/features/editor/inlineAi/inlineAiApi", async (original) => ({
  ...(await original<
    typeof import("@/features/editor/inlineAi/inlineAiApi")
  >()),
  generateInlineAi: vi.fn(
    async (_a: unknown, _b: unknown, chunk: (text: string) => void) => {
      chunk("生成");
      await ai.finished;
      chunk("した文");
      return {
        model: "test",
        text: "生成した文",
        stopReason: "end_turn",
        promptText: "",
      };
    },
  ),
}));

const projectId = "p";
const nodes = ["s", "o"].map((id) => makeNodeData({ id, projectId }));
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const seed: UnplacedBeat = {
  id: "b",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text: "seed" }],
};

const SQL = await initSqlJs({ locateFile: () => wasm });
const db = new SQL.Database();
for (const table of [treeNodes, narrativeSceneScopeBindings]) {
  const columns = Object.values(getTableColumns(table)).map(
    ({ name }) => `"${name}"`,
  );
  db.run(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
}

const versionOf = (id: SqlValue) =>
  Number(
    db.exec("SELECT version FROM tree_nodes WHERE id=?", [id])[0].values[0][0],
  );

interface WritePayload {
  sceneId?: string;
  nodeId?: string;
  contentJson?: string;
  unplacedBeatsDoc?: string;
  patch?: { unplacedBeatsDoc?: string };
  baseVersion: number;
  updatedAt: string;
}

const ok = (value: unknown = null) => ({ ok: true, value });

/** 本文の書きが届いた時の、送られた版と DB の版。 */
const bodyWrites: { base: number; current: number }[] = [];
let holdReply: ((sql: string) => Promise<void> | undefined) | null = null;
let releaseHeld = () => {};
/** 条件に合う最初の読みの応答を、release まで止める。読んだ値は止める前の物。 */
function holdRead(match: (sql: string) => boolean) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  releaseHeld = release;
  let held = false;
  holdReply = (sql) => {
    if (held || !match(sql)) return undefined;
    held = true;
    return released;
  };
  return { release, held: () => waitFor(() => expect(held).toBe(true)) };
}
/** 欄の確定が、送る前に読むビートの列と版。 */
const readsBeats = (sql: string) =>
  /"unplaced_beats_doc"/.test(sql) && /left join/i.test(sql);
/** 自動の書き足しが、送る前に読む本文とビートの列と版。 */
const readsBodyAndBeats = (sql: string) =>
  /^select .*"content".*"unplaced_beats_doc".*from "tree_nodes"/i.test(sql) &&
  !/left join/i.test(sql);

async function invoke(
  command: string,
  args: {
    sql?: string;
    method?: string;
    params?: SqlValue[];
    payload?: WritePayload & { body?: WritePayload };
  } = {},
) {
  if (command === "db_execute") {
    try {
      const [result] = db.exec(args.sql!, args.params ?? []);
      const rows = result?.values ?? [];
      const reply = ok({
        rows: ["all", "get", "values"].includes(args.method!)
          ? rows
          : rows.map((row) =>
              Object.fromEntries(result.columns.map((key, i) => [key, row[i]])),
            ),
      });
      await holdReply?.(args.sql!);
      return reply;
    } catch (error) {
      if (!String(error).includes("no such table")) throw error;
      return ok({ rows: [] });
    }
  }
  const payload =
    command === "agent_apply_prose_stage" ? args.payload?.body : args.payload;
  const beats = payload?.patch?.unplacedBeatsDoc ?? payload?.unplacedBeatsDoc;
  if (payload && beats !== undefined) {
    const id = payload.sceneId ?? payload.nodeId ?? null;
    if (command === "agent_apply_prose_stage")
      bodyWrites.push({ base: payload.baseVersion, current: versionOf(id) });
    // 実物と同じく、版の条件が合わなければ何も書かずに断る。
    db.run(
      "UPDATE tree_nodes SET unplaced_beats_doc=?, content=COALESCE(?,content), version=version+1 WHERE version=? AND id=?",
      [beats, payload.contentJson ?? null, payload.baseVersion, id],
    );
    if (!db.getRowsModified())
      return {
        ok: false,
        error: "scene content conflict or scene not found in project",
      };
    const version = payload.baseVersion + 1;
    return ok(
      payload.patch
        ? {
            id: payload.nodeId,
            projectId,
            version,
            updatedAt: payload.updatedAt,
          }
        : {
            contentVersion: version,
            contentUpdatedAt: payload.updatedAt,
            foreshadowRows: [],
            dbTransactionCount: 1,
            placedBeatPreview: null,
            unplacedBeatPreview: null,
          },
    );
  }
  if (command === "foreshadow_list_with_labels")
    return ok({ foreshadows: [], setups: [] });
  if (command === "list_annotations_for_scene") return ok({ annotations: [] });
  if (command === "narrative_extraction_capture_workspace_binding")
    return ok({ authorityInstanceId: "test" });
  return ok([]);
}

const fieldOf = (sceneId: string) =>
  JSON.stringify([gridBeatScope(sceneId), null]);

beforeEach(() => {
  bodyWrites.length = 0;
  holdReply = null;
  db.run("DELETE FROM tree_nodes").run(
    "DELETE FROM narrative_scene_scope_bindings",
  );
  for (const [id, body, beats] of [
    ["s", doc("本文"), JSON.stringify([seed])],
    ["o", doc("別"), "[]"],
  ]) {
    db.run(
      "INSERT INTO tree_nodes (id,project_id,node_type,version,content,unplaced_beats_doc) VALUES(?,?,'scene',0,?,?)",
      [id, projectId, body, beats],
    );
    db.run(
      "INSERT INTO narrative_scene_scope_bindings (project_id,scene_id,scene_incarnation_id) VALUES(?,?,'test')",
      [projectId, id],
    );
  }
  Object.defineProperty(window, "grimodex", {
    configurable: true,
    value: {
      shell: "electron",
      invoke,
      listen: () => () => {},
      emit: async () => {},
    },
  });
  publishCurrentProjectId(projectId);
  useProjectStore.setState({ currentProjectId: projectId });
  seedWritableProject();
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  useTreeStore.setState({
    nodes,
    scenes: nodes,
    projectId,
    activeSceneId: "s",
  });
  useTabStore.getState().ensureTab("s");
  ai.finished = new Promise<void>((resolve) => {
    ai.finish = resolve;
  });
});

afterEach(async () => {
  ai.finish();
  // 途中で落ちた試験が止めたままの読みを、次の試験へ持ち越さない。
  releaseHeld();
  for (const { id } of nodes) {
    const draft = getBeatDraft(fieldOf(id));
    if (draft) await finishBeatDraft(fieldOf(id), draft);
  }
  act(() => {
    useProseStagingStore.getState().clear();
    useInlineAiStore.getState().reset();
    discardAllAutoSaves();
    discardAllRegisteredEditorDrafts();
  });
  cleanup();
  useProseStagingStore.setState(useProseStagingStore.getInitialState(), true);
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  useUnplacedBeatsStore.getState().resetForProject();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  Reflect.deleteProperty(window, "grimodex");
});

type Node = { text?: string; content?: Node[] };
const textOf = (node: Node): string =>
  node.text ?? (node.content ?? []).map(textOf).join("");
function stored(sceneId: string) {
  const [result] = db.exec(
    "SELECT unplaced_beats_doc, content FROM tree_nodes WHERE id=?",
    [sceneId],
  );
  const [beats, body] = result.values[0].map((value) =>
    JSON.parse(String(value)),
  ) as [Node[], Node];
  return { beats: beats.map(textOf), body: textOf(body) };
}

const input = () =>
  document.querySelector<HTMLInputElement>(
    `input[placeholder="${i18n.t("matrix.beatPopover.placeholder")}"]`,
  );
const bands = () =>
  document.querySelectorAll('[data-testid="external-edit-conflict"]').length;
const status = () => useInlineAiStore.getState().status;

function Field({ sceneId }: { sceneId: string }) {
  const [open, setOpen] = useState(true);
  return open ? (
    <BeatPopover
      field={fieldOf(sceneId)}
      anchorX={400}
      anchorY={10}
      initialText=""
      onConfirm={(text) => addUnplacedBeatFromGrid(sceneId, text)}
      onClose={() => setOpen(false)}
    />
  ) : null;
}

async function setup(surface: "中央" | "Linear", beatScene = "s") {
  const view = render(
    surface === "Linear" ? (
      <LinearSceneBlock
        sceneId="s"
        isMounted
        isActive
        placeholderHeight={300}
        onHeightChange={() => {}}
        onFocus={() => {}}
      />
    ) : (
      <EditorPane
        nodeId="s"
        contentType="scene"
        groupIndex={0}
        onFocus={() => {}}
      />
    ),
  );
  const body = await waitFor(() => {
    const element = view.container.querySelector<
      HTMLElement & { editor: Editor }
    >('[data-editor-loaded-document-id="s"] .ProseMirror');
    if (!element?.editor.isEditable || element.editor.getText() !== "本文")
      throw new Error("本文の読込み中");
    return element.editor;
  });
  render(<Field sceneId={beatScene} />);
  await waitFor(() => expect(input()).not.toBeNull());

  const focusField = () => act(async () => input()!.focus());
  const button = (key: string) =>
    waitFor(() => {
      const found = [...document.querySelectorAll("button")].find((element) =>
        element.textContent?.startsWith(i18n.t(key)),
      );
      if (!found || found.disabled) throw new Error(`押せない: ${key}`);
      return found;
    });
  // 採用・却下の後、焦点は次の描画で本文へ移る。移る前に欄で打つと、字が本文に入る。
  const settled = () =>
    waitFor(() => {
      expect(status()).toBe("idle");
      expect(document.activeElement).toBe(body.view.dom);
    });
  const click = async (key: string) => {
    const target = await button(key);
    await act(() => userEvent.click(target));
    await settled();
  };
  const keyInField = async (key: string) => {
    expect(document.activeElement).toBe(input());
    await act(() => userEvent.keyboard(key));
    await settled();
  };
  return {
    body,
    async type() {
      await focusField();
      await act(() => userEvent.keyboard("note"));
      expect(input()!.value).toBe("note");
    },
    async compose() {
      await focusField();
      await act(async () => {
        const target = input()!;
        target.dispatchEvent(
          new CompositionEvent("compositionstart", { bubbles: true }),
        );
        target.setRangeText("note", 0, target.value.length, "end");
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            data: "note",
            inputType: "insertCompositionText",
            isComposing: true,
          }),
        );
      });
    },
    /** 変換の確定に使う Enter。欄の確定にはしない。 */
    async enterInComposition() {
      await act(async () => {
        input()!.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            keyCode: 229,
            isComposing: true,
            bubbles: true,
            cancelable: true,
          } as KeyboardEventInit),
        );
      });
      expect(input()!.value).toBe("note");
      expect(stored(beatScene).beats).not.toContain("note");
      await act(async () => {
        input()!.dispatchEvent(
          new CompositionEvent("compositionend", {
            bubbles: true,
            data: "note",
          }),
        );
      });
    },
    async confirm() {
      await focusField();
      await act(() => userEvent.keyboard("{Enter}"));
      await waitFor(() => expect(input()).toBeNull());
    },
    async start() {
      const command = getInlineAiCommands().find(({ id }) => id === "continue");
      await act(async () => {
        body.view.dom.dispatchEvent(
          new CustomEvent("inlineai:slash-command", { detail: { command } }),
        );
      });
      await waitFor(() => expect(status()).toBe("generating"));
    },
    async finish() {
      await act(async () => ai.finish());
      await waitFor(() => expect(status()).toBe("diffShown"));
    },
    clickAccept: () => click("inlineAi.accept"),
    clickReject: () => click("inlineAi.reject"),
    acceptFromField: () => keyInField("{Tab}"),
    rejectFromField: () => keyInField("{Escape}"),
    /** 欄から Tab で却下のボタンへ移り、Enter で押す。 */
    async tabToReject() {
      const target = await button("inlineAi.reject");
      for (let i = 0; i < 10 && document.activeElement !== target; i++)
        await act(() => userEvent.keyboard("{Tab}"));
      expect(document.activeElement).toBe(target);
      await act(() => userEvent.keyboard("{Enter}"));
      await settled();
    },
    async propose() {
      act(() =>
        useProseStagingStore.getState().enqueue({
          sceneId: "s",
          mode: "insert",
          stagingId: "test",
          text: "提案の文",
        } as PendingProseProposal),
      );
      await waitFor(() => expect(status()).toBe("diffShown"));
    },
    async flush() {
      await act(async () => {
        await flushAllAutoSaves();
      });
    },
  };
}
type Steps = Awaited<ReturnType<typeof setup>>;

/** AI が本文へ自動で書き足す（画面の確認を通らない経路）。 */
const autoApply = (baseVersion?: number) =>
  autoApplyProseProposal({
    stagingId: "auto",
    sceneId: "s",
    text: "自動の段落",
    mode: "append",
    ...(baseVersion === undefined ? {} : { baseVersion }),
  } as PendingProseProposal);
const autoApplied = async () => {
  let outcome: unknown;
  await act(async () => {
    outcome = await autoApply();
  });
  expect(outcome).toEqual({ applied: true });
};

const GENERATED = "本文生成した文";
const APPENDED = "本文自動の段落";
const cases: [string, string, (steps: Steps) => Promise<void>][] = [
  [
    "生成中に打ち、欄で Tab（採用）→Enter",
    GENERATED,
    async (s) => {
      await s.start();
      await s.type();
      await s.finish();
      await s.acceptFromField();
      expect(input()!.value).toBe("note");
      await s.confirm();
    },
  ],
  [
    "生成中に打ち、欄で Esc（却下）→Enter",
    "本文",
    async (s) => {
      await s.start();
      await s.type();
      await s.finish();
      await s.rejectFromField();
      expect(input()!.value).toBe("note");
      await s.confirm();
    },
  ],
  [
    "生成中に Enter→採用",
    GENERATED,
    async (s) => {
      await s.start();
      await s.type();
      await s.confirm();
      await s.finish();
      await s.clickAccept();
    },
  ],
  [
    "結果の表示中に Enter→採用",
    GENERATED,
    async (s) => {
      await s.start();
      await s.type();
      await s.finish();
      await s.confirm();
      await s.clickAccept();
    },
  ],
  [
    "生成中に変換の Enter→欄の Enter→採用",
    GENERATED,
    async (s) => {
      await s.start();
      await s.compose();
      await s.enterInComposition();
      await s.confirm();
      await s.finish();
      await s.clickAccept();
    },
  ],
  [
    "打ちかけのまま自動の書き足し→Enter",
    APPENDED,
    async (s) => {
      await s.type();
      await autoApplied();
      expect(input()!.value).toBe("note");
      await s.confirm();
    },
  ],
  [
    "変換中に自動の書き足し→変換の Enter→欄の Enter",
    APPENDED,
    async (s) => {
      await s.compose();
      await autoApplied();
      await s.enterInComposition();
      await s.confirm();
    },
  ],
  [
    "Enter→自動の書き足し",
    APPENDED,
    async (s) => {
      await s.type();
      await s.confirm();
      await autoApplied();
      // 画面の保存が列を書く前の DB を見る。
      expect(stored("s").beats).toEqual(["seed", "note"]);
    },
  ],
  [
    "自動の書き足しの読みの後に Enter：今の版で書き直す",
    APPENDED,
    async (s) => {
      await s.type();
      const read = holdRead(readsBodyAndBeats);
      let applying!: ReturnType<typeof autoApply>;
      await act(async () => {
        applying = autoApply();
      });
      await read.held();
      await s.confirm();
      await act(async () => {
        read.release();
        await expect(applying).resolves.toEqual({ applied: true });
      });
      // 読んだ版（0）では断られ、読み直した版で書く。間に画面の保存が入ると版は 1 より進む。
      expect(bodyWrites.length).toBeGreaterThan(1);
      expect(bodyWrites[0].base).toBe(0);
      expect(bodyWrites[0].current).toBeGreaterThan(0);
      expect(bodyWrites.at(-1)!.base).toBe(bodyWrites.at(-1)!.current);
      expect(stored("s").beats).toEqual(["seed", "note"]);
    },
  ],
  [
    "Enter の読みの後に自動の書き足し：字は欄にあり、次の Enter で保存",
    APPENDED,
    async (s) => {
      await s.type();
      const read = holdRead(readsBeats);
      await act(() => userEvent.keyboard("{Enter}"));
      await read.held();
      await autoApplied();
      await act(async () => read.release());
      await waitFor(() =>
        expect(getBeatDraft(fieldOf("s"))?.failed).toBe(true),
      );
      expect(input()!.value).toBe("note");
      expect(stored("s")).toEqual({ beats: ["seed"], body: APPENDED });
      await s.confirm();
    },
  ],
];

describe.each(["中央", "Linear"] as const)(
  "打ちかけのビートと AI の本文（%s）",
  (surface) => {
    it.each(cases)("%s", { timeout: 20_000 }, async (_, body, run) => {
      const steps = await setup(surface);

      await run(steps);
      await steps.flush();

      expect(stored("s")).toEqual({ beats: ["seed", "note"], body });
      expect(steps.body.state.doc.textContent).toBe(body);
      expect(bands()).toBe(0);
    });

    // ボタンは欄の外なので、欄の外のクリックと同じ扱いになる。
    it.each([
      ["採用", "clickAccept", GENERATED],
      ["却下", "clickReject", "本文"],
    ] as const)(
      "生成中に打ち、マウスで%sを押すと、欄を閉じて字を破棄する",
      { timeout: 20_000 },
      async (_, click, body) => {
        const steps = await setup(surface);
        await steps.start();
        await steps.type();
        await steps.finish();
        expect(input()!.value).toBe("note");

        await steps[click]();
        await waitFor(() => expect(input()).toBeNull());
        await steps.flush();

        expect(getBeatDraft(fieldOf("s"))).toBeUndefined();
        expect(stored("s")).toEqual({ beats: ["seed"], body });
      },
    );
  },
);

describe("打ちかけのビートと AI の本文の組", () => {
  it("別の場面の欄では、ビートは欄の場面へ、本文は書いた場面へ入る", async () => {
    const steps = await setup("中央", "o");
    await steps.start();
    await steps.type();
    await steps.confirm();
    await steps.finish();
    await steps.clickAccept();
    await steps.flush();

    expect(stored("s")).toEqual({ beats: ["seed"], body: GENERATED });
    expect(stored("o")).toEqual({ beats: ["note"], body: "別" });
  });

  it("本文の提案の表示中は Enter を断って字は欄にあり、Tab で移って却下した後に保存できる", async () => {
    const steps = await setup("中央");
    await steps.type();
    await steps.propose();

    await act(() => userEvent.keyboard("{Enter}"));
    await waitFor(() => expect(getBeatDraft(fieldOf("s"))?.failed).toBe(true));
    expect(input()!.value).toBe("note");
    expect(stored("s").beats).toEqual(["seed"]);

    await steps.tabToReject();
    expect(input()!.value).toBe("note");
    await steps.confirm();
    await steps.flush();
    expect(stored("s")).toEqual({ beats: ["seed", "note"], body: "本文" });
  });

  it("結果の表示中の自動の書き足しは断られ、字とビートと結果はそのままある", async () => {
    const steps = await setup("中央");
    await steps.start();
    await steps.type();
    await steps.finish();

    await act(async () => {
      await expect(autoApply()).resolves.toEqual({
        applied: false,
        reason: "inline-ai-pending",
      });
    });

    await steps.confirm();
    await steps.clickAccept();
    await steps.flush();
    expect(stored("s")).toEqual({ beats: ["seed", "note"], body: GENERATED });
  });

  it("Enter より前の版の提案は自動で書き足さず、帯で知らせる", async () => {
    const steps = await setup("中央");
    await steps.type();
    await steps.confirm();

    await act(async () => {
      await expect(autoApply(0)).resolves.toEqual({
        applied: false,
        reason: "stale-base-version",
      });
    });

    await waitFor(() => expect(bands()).toBe(1));
    expect(stored("s")).toEqual({ beats: ["seed", "note"], body: "本文" });
  });
});
