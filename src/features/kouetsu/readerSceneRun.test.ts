// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import * as sceneBeats from "@/lib/withoutSceneBeats";
import { computeInputHash } from "@/features/post-effect/canonicalize";
import type { StartPostEffectRunMultiRequest } from "@/features/post-effect/types";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { usePostEffectRunStore } from "@/features/post-effect/runStore";
import { runFullCheck, useFullCheckStore } from "./fullCheck";
import { runCategoryCheck } from "./triage/issueActions";
import { usePseudoCommentRun } from "./usePseudoCommentRun";
import { runTypoCheck } from "./runners";

vi.mock("sonner", () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock("./runners", async () => ({
  ...(await import("./runners/typo")),
  runReviewCheck: async () => ({ ok: true, count: 1, fromCache: false }),
}));
const where = vi.hoisted(() => vi.fn());
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where }) }) },
}));

const beat = JSON.stringify({
  type: "doc",
  content: [
    { type: "sceneBeat", content: [{ type: "text", text: "作者メモ" }] },
  ],
});
const html =
  '<p>前</p><div data-type="scene-beat" class="scene-beat">メモ</div><p>後</p>';
const broken = '<p>前</p><div data-type="scene-beat">メモ<p>後</p>';
const listeners = new Map<string, (payload: unknown) => void>();
const notice = "この場面には本文が無いため、AI に送りませんでした";
const invoke = vi.fn(async (cmd: string, _args: unknown) => ({
  ok: true,
  value:
    cmd === "list_annotations_for_scene"
      ? { annotations: [] }
      : { run_id: "r", from_cache: true },
}));
const starts = () =>
  invoke.mock.calls.filter(([cmd]) => cmd.startsWith("start_post_effect_run"));
const single = () => runCategoryCheck("typo", { type: "scene" });
const full = () =>
  runFullCheck(
    { type: "scene" },
    {
      typo: true,
      review: true,
      consistency: false,
      lint: false,
      meta: false,
      timeline: false,
      intent: false,
    },
  );
async function comment() {
  const hook = renderHook(() =>
    usePseudoCommentRun({
      sceneId: "s1",
      persona: "一般読者",
      genre: null,
      targetReaders: null,
      lang: "ja",
      onCompleted: vi.fn(),
    }),
  );
  await act(() => hook.result.current.run());
  hook.unmount();
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18next.changeLanguage("ja");
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke,
    listen: (event: string, handler: (payload: unknown) => void) => {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
  });
  setCurrentWorkspaceIdentity({ path: "test", openRevision: 1 });
  useProjectStore.setState({
    currentProjectId: "p",
    projectPublication: { projectId: "p", revision: 1 },
  });
  seedWritableProject();
  useTreeStore.setState({
    projectId: "p",
    hydratedWorkspaceOpenRevision: 1,
    activeSceneId: "s1",
    nodes: ["s1", "s2"].map((id) => makeNodeData({ id, parentId: "folder" })),
  });
  where.mockReset().mockResolvedValue([{ content: beat }]);
});
afterEach(() => {
  usePostEffectRunStore.getState().remove("r");
  setCurrentWorkspaceIdentity(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  listeners.clear();
});

function expectNoRun() {
  expect(starts()).toEqual([]);
  expect(usePostEffectRunStore.getState().runs).toEqual({});
}

it("空の場面の案内は日英で同じキーを使う", () => {
  expect(ja.kouetsu.emptySceneNotSent).toBe(notice);
  expect(en.kouetsu.emptySceneNotSent).toBe(
    "This scene has no text, so it wasn't sent to the AI.",
  );
});

it.each([beat, "", "　 \n"])(
  "空の場面は各ボタンで一度だけ案内し、まとめて確認では0件にする：%s",
  async (content) => {
    where.mockResolvedValue([{ content }]);
    for (const run of [single, comment]) {
      await run();
      expectNoRun();
      expect(toast.info).toHaveBeenCalledExactlyOnceWith(notice);
      vi.mocked(toast.info).mockClear();
    }
    await full();
    expect(useFullCheckStore.getState().steps.typo).toEqual({
      state: "done",
      count: 0,
    });
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expectNoRun();
  },
);

it("章の全場面がビートだけでも一覧と進捗の分母を保つ", async () => {
  const result = await runTypoCheck({ type: "folder", anchorId: "folder" });
  expect(starts()).toEqual([
    [
      "start_post_effect_run_multi",
      expect.objectContaining({
        args: expect.objectContaining({
          scenes: ["s1", "s2"].map((scene_id) => ({
            scene_id,
            scene_text: "",
            codex_payload_json: "[]",
          })),
        }),
      }),
    ],
  ]);
  expect(usePostEffectRunStore.getState().runs.r.totalScenes).toBe(2);
  expect(result).toMatchObject({ ok: true, count: 0 });
  expect(toast.info).not.toHaveBeenCalled();
});

it.each([single, comment])(
  "本文を読む間に作品が変われば案内しない：%s",
  async (run) => {
    vi.spyOn(sceneBeats, "withoutSceneBeats").mockImplementationOnce(
      async () => {
        useTreeStore.setState({ projectId: "other" });
        return "";
      },
    );
    await run();
    expect(toast.info).not.toHaveBeenCalled();
    expectNoRun();
  },
);

it("対象なしと作品切替では空の本文の案内を出さない", async () => {
  useTreeStore.setState({ activeSceneId: "", nodes: [] });
  await single();
  await runCategoryCheck("typo", { type: "project" });
  expect(
    await runTypoCheck(
      { type: "scene", sceneId: "s1" },
      { canDispatch: () => false },
    ),
  ).toEqual({ ok: true, skipped: true });
  expect(toast.info).not.toHaveBeenCalled();
  expectNoRun();
});

it("本文の読み取り失敗は単発の起動失敗になり、まとめて確認は次へ進む", async () => {
  const strip = vi.spyOn(sceneBeats, "withoutSceneBeats");
  const error = new Error("読取失敗");
  for (const run of [single, comment, full]) {
    strip.mockRejectedValueOnce(error);
    await run();
    expectNoRun();
  }
  strip.mockRejectedValueOnce(error);
  await expect(runTypoCheck({ type: "project" })).rejects.toThrow(error);
  expectNoRun();
  expect(toast.info).not.toHaveBeenCalled();
  expect(vi.mocked(toast.error).mock.calls.map(([title]) => title)).toEqual([
    "チェックを起動できませんでした",
    "疑似コメントを起動できませんでした",
  ]);
  expect(useFullCheckStore.getState().steps).toMatchObject({
    typo: { state: "error", error: error.message },
    review: { state: "done", count: 1 },
  });
});

it.each([single, comment])("旧 HTML から本文だけを送る：%s", async (run) => {
  where.mockResolvedValue([{ content: html }]);
  await run();
  expect(starts()).toEqual([
    [
      "start_post_effect_run",
      expect.objectContaining({
        args: expect.objectContaining({ scene_text: "前\n後\n" }),
      }),
    ],
  ]);
});

it("閉じ忘れは単発の起動失敗とまとめて確認の段に一度ずつ説明し、次へ進む", async () => {
  where.mockResolvedValue([{ content: broken }]);
  await single();
  await comment();
  await full();
  expectNoRun();
  const error = ja.common.unreadableScene;
  expect(vi.mocked(toast.error).mock.calls).toEqual([
    [
      "チェックを起動できませんでした",
      expect.objectContaining({ description: error }),
    ],
    [
      "疑似コメントを起動できませんでした",
      expect.objectContaining({ description: error }),
    ],
  ]);
  expect(useFullCheckStore.getState().failures).toEqual([
    { step: "typo", error },
  ]);
  expect(useFullCheckStore.getState().steps).toMatchObject({
    typo: { state: "error", error },
    review: { state: "done", count: 1 },
  });
  expect(toast.info).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(toast.warning).mock.calls)).not.toContain(
    "unreadable-scene-body",
  );
});

const folder = { type: "folder", anchorId: "folder" } as const;
function bodies(...contents: string[]) {
  for (const content of contents) where.mockResolvedValueOnce([{ content }]);
}
function request() {
  return (starts().at(-1)![1] as { args: StartPostEffectRunMultiRequest }).args;
}
function expectWarning(scenes: string) {
  expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
    i18next.t("common.unreadableScenes", { scenes }),
    { duration: Infinity, closeButton: true },
  );
}

// キャッシュ以外は実際のイベント購読を通し、完了前の通知も検出する。
function terminal(event: "done" | "error", payload: object) {
  invoke.mockResolvedValueOnce({
    ok: true,
    value: { run_id: "r", from_cache: false },
  });
  return {
    onRunStarted(run_id: string) {
      expect(toast.warning).not.toHaveBeenCalled();
      listeners.get(`post_effect:${event}`)!({ run_id, ...payload });
    },
  };
}

it("章の読めない場面を送信と入力鍵から除き、キャッシュでも知らせ、修復後は再送する", async () => {
  useTreeStore.setState({
    nodes: [
      makeNodeData({ id: "s1", parentId: "folder" }),
      makeNodeData({ id: "bad-id", title: "未確認の題", parentId: "folder" }),
      makeNodeData({ id: "s3", parentId: "folder" }),
    ],
  });
  bodies(html, broken.replace("前", "未確認の本文"), "末尾");
  expect(await runTypoCheck(folder)).toMatchObject({
    ok: true,
    fromCache: true,
  });
  const sent = request();
  expect(sent.scenes).toEqual([
    { scene_id: "s1", scene_text: "前\n後\n", codex_payload_json: "[]" },
    { scene_id: "s3", scene_text: "末尾", codex_payload_json: "[]" },
  ]);
  expect(JSON.stringify(sent)).not.toMatch(
    /bad-id|未確認の題|未確認の本文|メモ/,
  );
  expect(sent.input_hash).toBe(
    await computeInputHash({
      promptVersion: sent.prompt_version,
      model: sent.model,
      effectType: "typo_detection",
      scene: "前\n後|末尾",
      scope: "folder:folder",
    }),
  );
  expectWarning("未確認の題");

  vi.mocked(toast.warning).mockClear();
  bodies(html, html, "末尾");
  const fixed = await runTypoCheck(
    folder,
    terminal("done", { annotation_count: 1 }),
  );
  expect(fixed).toMatchObject({ ok: true, fromCache: false });
  expect(request().input_hash).not.toBe(sent.input_hash);
  expect(request().scenes[1]).toMatchObject({
    scene_id: "bad-id",
    scene_text: "前\n後\n",
  });
  expect(toast.warning).not.toHaveBeenCalled();
});

it.each([
  ["指摘あり", html, 2, undefined],
  ["指摘なし", html, 0, undefined],
  ["空の場面だけ残る", beat, 0, undefined],
  ["一部失敗", html, 1, "一部の場面で失敗"],
] as const)(
  "作品の完了時に一度だけ知らせる：%s",
  async (_, body, count, summary) => {
    bodies(body, broken);
    const result = await runTypoCheck(
      { type: "project" },
      terminal("done", { annotation_count: count, summary }),
    );
    expect(result).toMatchObject({ ok: true, count, summary });
    expect(request().scenes).toEqual([
      {
        scene_id: "s1",
        scene_text: body === beat ? "" : "前\n後\n",
        codex_payload_json: "[]",
      },
    ]);
    expectWarning("s2");
  },
);

it.each(["ja", "en"])(
  "全部読めなければ木の順で無題も含め、警告だけを出す：%s",
  async (lang) => {
    await i18next.changeLanguage(lang);
    // 配列の並びは、木の表示の順（章も場面も sortOrder）と逆にする。
    useTreeStore.setState({
      nodes: [
        makeNodeData({
          id: "s2",
          title: "後日談",
          parentId: "c2",
          sortOrder: "a0",
        }),
        makeNodeData({ id: "s1", title: "", parentId: "c1", sortOrder: "a1" }),
        makeNodeData({
          id: "s0",
          title: "序章",
          parentId: "c1",
          sortOrder: "a0",
        }),
        makeNodeData({ id: "c2", nodeType: "folder", sortOrder: "a1" }),
        makeNodeData({ id: "c1", nodeType: "folder", sortOrder: "a0" }),
      ],
    });
    where.mockResolvedValue([{ content: broken }]);
    await runCategoryCheck("typo", { type: "project" });
    expectNoRun();
    expectWarning(
      new Intl.ListFormat(lang, { style: "narrow" }).format([
        "序章",
        i18next.t("common.untitled"),
        "後日談",
      ]),
    );
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  },
);

it.each([new Error("DB 読取失敗"), new sceneBeats.UnreadableSceneBodyError()])(
  "DB の失敗は同じ型でも投げ直す：%s",
  async (error) => {
    bodies(broken);
    where.mockRejectedValueOnce(error);
    await expect(runTypoCheck(folder)).rejects.toBe(error);
    expectNoRun();
    expect(toast.warning).not.toHaveBeenCalled();
  },
);

it("本文の変換中の中止を投げ直す", async () => {
  const error = new DOMException("中止", "AbortError");
  vi.spyOn(sceneBeats, "withoutSceneBeats").mockRejectedValueOnce(error);
  await expect(runTypoCheck(folder)).rejects.toBe(error);
  expectNoRun();
  expect(toast.warning).not.toHaveBeenCalled();
});

it.each(["中止", "実行失敗"])(
  "%sで終われば読めない場面を知らせない",
  async (error) => {
    bodies(broken, html);
    expect(await runTypoCheck(folder, terminal("error", { error }))).toEqual({
      ok: false,
      error,
    });
    expect(toast.warning).not.toHaveBeenCalled();
  },
);

it.each([html, broken])("起動前に中止されたら知らせない：%s", async (body) => {
  bodies(broken, body);
  expect(await runTypoCheck(folder, { canDispatch: () => false })).toEqual({
    ok: true,
    skipped: true,
  });
  expectNoRun();
  expect(toast.warning).not.toHaveBeenCalled();
});

it("別の作品へ移った後は、前の作品の場面の名前を知らせない", async () => {
  const leave = () => useTreeStore.setState({ projectId: "other" });
  bodies(html, broken);
  const hooks = terminal("done", { annotation_count: 1 });
  const result = await runTypoCheck(folder, {
    onRunStarted(runId) {
      leave();
      hooks.onRunStarted(runId);
    },
  });
  expect(result).toMatchObject({ ok: true, count: 1 });
  expect(toast.warning).not.toHaveBeenCalled();

  useTreeStore.setState({ projectId: "p" });
  where
    .mockResolvedValueOnce([{ content: broken }])
    .mockImplementationOnce(async () => {
      leave();
      return [{ content: broken }];
    });
  invoke.mockClear();
  expect(await runTypoCheck(folder)).toEqual({ ok: true, skipped: true });
  expect(starts()).toEqual([]);
  expect(toast.warning).not.toHaveBeenCalled();
});
