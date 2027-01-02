// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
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
const { strip, where } = vi.hoisted(() => ({
  strip: vi.fn<(body: string) => Promise<string>>(),
  where: vi.fn(),
}));
vi.mock("@/lib/withoutSceneBeats", async (original) => {
  const actual = await original<typeof import("@/lib/withoutSceneBeats")>();
  strip.mockImplementation(async (body) => actual.withoutSceneBeats(body));
  return { withoutSceneBeats: strip };
});
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where }) }) },
}));

const beat = JSON.stringify({
  type: "doc",
  content: [
    { type: "sceneBeat", content: [{ type: "text", text: "作者メモ" }] },
  ],
});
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
    listen: () => () => {},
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
  where.mockResolvedValue([{ content: beat }]);
});
afterEach(() => {
  usePostEffectRunStore.getState().remove("r");
  setCurrentWorkspaceIdentity(null);
  vi.unstubAllGlobals();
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
    strip.mockImplementationOnce(async () => {
      useTreeStore.setState({ projectId: "other" });
      return "";
    });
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
