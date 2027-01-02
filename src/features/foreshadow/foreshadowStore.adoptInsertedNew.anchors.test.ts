// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";

const { invokeMock, toastError, editorRef } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  toastError: vi.fn(),
  editorRef: { current: null as import("@tiptap/core").Editor | null },
}));

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: invokeMock,
  isTauri: () => false,
}));
vi.mock("sonner", () => ({
  toast: { error: toastError, success: vi.fn(), warning: vi.fn() },
}));
vi.mock("@/features/editor/editorProjection", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/editor/editorProjection")
  >()),
  getActiveEditor: () => editorRef.current,
}));
vi.mock("@/features/tree/treeProjection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/tree/treeProjection")>()),
  getActiveTreeSceneId: () => "scene-1",
}));
vi.mock("@/features/revision/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/revision/api")>()),
  createRevision: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/features/semantic-search/sceneIndexAfterSave", () => ({
  scheduleCommittedSceneIndex: vi.fn(),
}));

import "@/features/editor/persistSceneBody";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { RubyNode } from "@/features/editor/RubyNode";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";
import { onSceneVersionHandoff } from "@/features/editor/sceneVersionHandoff";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { useForeshadowStore } from "./foreshadowStore";
import { ForeshadowPayoffMark } from "./marks/ForeshadowPayoffMark";
import { ForeshadowSetupMark } from "./marks/ForeshadowSetupMark";

const SUGGESTED = "井戸の底に何かが沈んでいた。";
const payoffMark = {
  type: "foreshadowPayoff",
  attrs: { foreshadowId: "f-payoff", baseVersion: 0 },
};
const text = (value: string, ...marks: object[]) => ({
  type: "text",
  text: value,
  marks,
});
const ruby = (...marks: object[]) => ({
  type: "ruby",
  attrs: { base: "井戸", annotation: "いど" },
  marks,
});
const paragraph = (...content: object[]) => ({ type: "paragraph", content });

describe("本文に挿入して採用：本文の印と DB の位置", () => {
  let browser: PersistentBrowserMock;
  let unsubscribe = () => {};

  const sql = async (statement: string, method: "run" | "all" = "run") =>
    (
      await browser.invoke<{ rows: Record<string, unknown>[] }>("db_execute", {
        sql: statement,
        params: [],
        method,
      })
    ).rows;

  beforeEach(async () => {
    delete (window as unknown as Record<string, unknown>).grimodex;
    browser = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    toastError.mockReset();
    invokeMock.mockReset();
    invokeMock.mockImplementation(
      (command: string, args?: Record<string, unknown>) =>
        browser.invoke(command, args),
    );
    publishCurrentProjectId("default-project");
    await sql(`INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order)
               VALUES ('scene-1', 'default-project', 'scene', '場面', 'a0')`);
    await sql(`INSERT INTO foreshadows (id, project_id, title, created_at, updated_at)
               VALUES ('f-new', 'default-project', '採用する伏線', 1, 1),
                      ('f-payoff', 'default-project', '回収のある伏線', 1, 1)`);
    await useForeshadowStore.getState().load("default-project");
    useForeshadowStore.setState({
      proposeResults: {
        "f-new": [
          {
            sceneId: "scene-1",
            kind: "inserted_new",
            suggestedText: SUGGESTED,
            rationale: "後の展開への伏線",
            predictedStrength: "subtle",
          },
        ],
      },
    });
  });

  afterEach(() => {
    unsubscribe();
    editorRef.current?.destroy();
    editorRef.current = null;
    browser.close();
  });

  /** 場面を開き、末尾にカーソルを置いて候補を採用する。返すのは、保存した本文。 */
  async function adopt(...content: object[]) {
    const editor = new Editor({
      extensions: [
        StarterKit,
        RubyNode,
        ForeshadowSetupMark,
        ForeshadowPayoffMark,
        AuthorshipMark,
      ],
      content: { type: "doc", content },
    });
    editorRef.current = editor;
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    unsubscribe = onSceneVersionHandoff(
      "scene-1",
      () => {},
      () => ({ editor, version: 0, dirty: false }),
    );
    await useForeshadowStore.getState().adoptInsertedNewSetup("f-new", 0);

    expect(toastError).not.toHaveBeenCalled();
    const [scene] = await sql(
      "SELECT content FROM tree_nodes WHERE id = 'scene-1'",
      "all",
    );
    expect(scene!.content).toContain(SUGGESTED);
    return editor.schema.nodeFromJSON(JSON.parse(scene!.content as string));
  }

  const payoffRange = async () => {
    const [row] = await sql(
      `SELECT payoff_scene_id, payoff_from_pos, payoff_to_pos
         FROM foreshadows WHERE id = 'f-payoff'`,
      "all",
    );
    return [row!.payoff_scene_id, row!.payoff_from_pos, row!.payoff_to_pos];
  };

  /** 同じ本文を通常の保存に渡した時の位置。同じ回収が離れて 2 つあれば後ろ。 */
  const savedPayoffRange = (doc: Awaited<ReturnType<typeof adopt>>) => {
    const last = deriveSceneBodySnapshot(doc, []).foreshadowPayoffs.at(-1)!;
    return ["scene-1", last.fromPos, last.toPos];
  };

  it("回収が段落をまたいでいても採用でき、位置は通常の保存と同じになる", async () => {
    const doc = await adopt(
      paragraph(text("前の段落", payoffMark)),
      paragraph(text("後の段落", payoffMark), text("。")),
    );

    expect(await payoffRange()).toEqual(["scene-1", 7, 11]);
    expect(await payoffRange()).toEqual(savedPayoffRange(doc));
  });

  it("回収の途中の文字が印の無いルビになっていても採用でき、位置は通常の保存と同じになる", async () => {
    const doc = await adopt(
      paragraph(
        text("古い", payoffMark),
        ruby(),
        text("の底", payoffMark),
        text("。"),
      ),
    );

    expect(await payoffRange()).toEqual(["scene-1", 4, 6]);
    expect(await payoffRange()).toEqual(savedPayoffRange(doc));
  });

  it("回収の途中のルビにも印がある場面で、題を直した後でも採用でき、位置は通常の保存と同じになる", async () => {
    // 前の保存は、ルビの印を数えず「の底」だけを書いていた（4〜6）。題を直して保存が済んだ後は、
    // 印も最新の版に並んでいる（印の版を受け取るのは保存の後）。古い版の印で範囲が広がる場合は、
    // native の試験（foreshadow_mark_tests.rs の a_run_with_a_ruby_widens_the_payoff…）で確かめる。
    await sql(`UPDATE foreshadows
                  SET payoff_scene_id = 'scene-1', payoff_from_pos = 4,
                      payoff_to_pos = 6, title = '直した題', version = 1
                WHERE id = 'f-payoff'`);
    const refreshed = {
      ...payoffMark,
      attrs: { foreshadowId: "f-payoff", baseVersion: 1 },
    };

    const doc = await adopt(
      paragraph(
        text("古い", refreshed),
        ruby(refreshed),
        text("の底", refreshed),
        text("。"),
      ),
    );

    // ルビの印も一続きの範囲に入るので、採用の保存は「古い」から「の底」までを書く。
    expect(await payoffRange()).toEqual(["scene-1", 1, 6]);
    expect(await payoffRange()).toEqual(savedPayoffRange(doc));
  });
});
