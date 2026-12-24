// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { attachLiveReaderComments } from "./liveReaderRuntime";

const { invoke, handlers } = vi.hoisted(() => ({
  invoke: vi.fn(),
  handlers: new Map<string, (event: unknown) => void>(),
}));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke,
  listen: async (event: string, handler: (event: unknown) => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  },
}));

it("設定の応答が差分の決着と重なっても 1 回", async () => {
  vi.useFakeTimers();
  vi.spyOn(crypto.subtle, "digest").mockResolvedValue(new ArrayBuffer(32));
  publishCurrentProjectId("test-project");
  seedWritableProject();
  setCurrentWorkspaceIdentity({ path: "/test.gdx", openRevision: 1 });
  const editor = new Editor({ extensions: [StarterKit] });
  const cleanup = attachLiveReaderComments({
    editor,
    sceneId: "scene",
    enabled: true,
    persona: "一般読者",
    genre: null,
    targetReaders: null,
    lang: "ja",
    ownerId: 1,
  });
  try {
    let release!: () => void;
    const settings = new Promise<object>((resolve) => {
      release = () => resolve({});
    });
    invoke
      .mockReturnValueOnce(settings)
      .mockImplementation(async (cmd) =>
        cmd === "start_post_effect_run"
          ? { run_id: "run" }
          : { annotations: [] },
      );
    const starts = () =>
      invoke.mock.calls.filter(([cmd]) => cmd === "start_post_effect_run");
    const added = "追記".repeat(80) + "。";
    editor.commands.insertContent(added);
    const from = 1 + added.length;
    const ai = useInlineAiStore.getState();
    ai.startGeneration({
      commandId: "continue",
      mode: "insert",
      originalRange: null,
      originalText: "",
      activeEditor: editor,
      abortController: new AbortController(),
      insertPos: from,
    });
    editor.view.dispatch(
      editor.state.tr
        .insertText("候補", from)
        .setMeta("programmaticInsert", true),
    );
    ai.finishGeneration("test");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(invoke).toHaveBeenCalledWith("get_ai_settings");
    expect(starts()).toHaveLength(0);

    // 設定の継続を、決着時の microtask より先に予約する。
    release();
    ai.reset();
    editor.view.dispatch(
      editor.state.tr.delete(from, from + 2).setMeta("preventUpdate", true),
    );
    await vi.advanceTimersByTimeAsync(2_500);
    expect(starts()).toHaveLength(1);
    expect(starts()[0][1].args.scene_text).toBe(
      `[RECENTLY_ADDED]\n${added}\n[/RECENTLY_ADDED]`,
    );
    handlers.get("post_effect:done")!({
      run_id: "run",
      annotation_count: 0,
      from_cache: true,
    });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(starts()).toHaveLength(1);
    expect(handlers.has("post_effect:done")).toBe(false);
  } finally {
    cleanup();
    useInlineAiStore.getState().reset();
    editor.destroy();
    setCurrentWorkspaceIdentity(null);
    publishCurrentProjectId(null);
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
