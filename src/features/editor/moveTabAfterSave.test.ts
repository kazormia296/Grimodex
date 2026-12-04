// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { moveTabAfterSave } from "./moveTabAfterSave";
import type { EditorInstanceId } from "./document/documentKey";
import { registerSaveHandler } from "./editorSaveRegistry";
import { useEditorSessionStore } from "./editorSessionStore";
import { useTabStore } from "./tabStore";

const h = vi.hoisted(() => ({
  save: vi.fn<(id: string) => Promise<void>>(),
  flush: vi.fn<(kind: string, id: string) => Promise<void>>(),
  pending: false,
  toast: vi.fn(),
  inlineAiPending: false,
  conflict: false,
}));
vi.mock("./editorSaveRegistry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./editorSaveRegistry")>()),
  saveScene: h.save,
}));
vi.mock("@/hooks/useAutoSave", () => ({
  flushAutoSavesForEntity: h.flush,
  hasPendingOrFailedAutoSaveForEntity: () => h.pending,
}));
vi.mock("./inlineAi/pendingGuard", () => ({
  isInlineAiPending: () => h.inlineAiPending,
}));
vi.mock("sonner", () => ({ toast: { error: h.toast } }));
vi.mock("./tabStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tabStore")>()),
  activeDocumentHasExternalConflict: () => h.conflict,
}));

const move = vi.fn();
const onMoved = vi.fn();
const request = { nodeId: "a", fromGroup: 0, toGroup: 1 } as const;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const documentKey = { kind: "codex", id: "a", phaseId: null } as const;
const pane = "pane" as EditorInstanceId;
const detail = "detail" as EditorInstanceId;
const mark = (value: boolean, instance = pane) =>
  useEditorSessionStore
    .getState()
    .setDocumentDirty(documentKey, value, instance);

/** 保存が通った時は、本物と同じく中央の面の未保存の印が下りる。 */
const clean = async () => mark(false);

beforeEach(() => {
  vi.clearAllMocks();
  h.pending = false;
  h.inlineAiPending = false;
  h.conflict = false;
  h.flush.mockImplementation(clean);
  h.save.mockImplementation(clean);
  useTabStore.setState({
    tabs: [{ nodeId: "a", contentType: "scene", isPreview: false }],
    secondaryTabs: [],
    moveTabBetweenGroups: move,
  });
  useEditorSessionStore.getState().resetForProject();
  registerSaveHandler(documentKey, pane, async () => {});
});

const dirty = () => mark(true);

describe("moveTabAfterSave", () => {
  it("未保存でなければ、待たずに移す", () => {
    moveTabAfterSave({ ...request, createDirection: "below" }, onMoved);
    expect(move).toHaveBeenCalledWith("a", 0, 1, undefined, "below");
    expect(onMoved).toHaveBeenCalledOnce();
    expect(h.flush).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it("詳細欄だけが未保存なら、通知せずに移す", async () => {
    mark(true, detail);
    h.flush.mockResolvedValue();
    moveTabAfterSave(request, onMoved);
    await settle();
    expect(move).toHaveBeenCalledOnce();
    expect(h.save).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
  });

  it("印が無くても張られた保存が残れば、その決着を待つ", async () => {
    h.pending = true;
    h.flush.mockRejectedValue(new Error("disk is full"));
    moveTabAfterSave(request, onMoved);
    expect(move).not.toHaveBeenCalled();
    await settle();
    expect(move).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledOnce();
  });

  it("中央の保存が通れば、詳細欄の未保存が残っていても移す", async () => {
    dirty();
    mark(true, detail);
    moveTabAfterSave(request, onMoved);
    await settle();
    expect(move).toHaveBeenCalledOnce();
    expect(h.toast).not.toHaveBeenCalled();
  });

  it("未保存なら、保存が終わってから移す", async () => {
    dirty();
    let finish!: () => void;
    h.flush.mockImplementation(
      () =>
        new Promise<void>(
          (resolve) => (finish = () => void clean().then(resolve)),
        ),
    );
    moveTabAfterSave({ ...request, insertIndex: 2 }, onMoved);
    await settle();
    expect(move).not.toHaveBeenCalled();
    finish();
    await settle();
    expect(h.flush).toHaveBeenCalledWith("tree", "a");
    expect(h.save).not.toHaveBeenCalled();
    expect(move).toHaveBeenCalledWith("a", 0, 1, 2, undefined);
    expect(onMoved).toHaveBeenCalledOnce();
  });

  it.each([
    ["scene", "tree"],
    ["codex", "codex"],
    ["snippet", "snippet"],
    ["chronicle_event", "chronicle-event"],
  ] as const)("%s のタブは %s の保存を流す", async (contentType, kind) => {
    useTabStore.setState({
      tabs: [{ nodeId: "a", contentType, isPreview: false }],
    });
    dirty();
    moveTabAfterSave(request, onMoved);
    await settle();
    expect(h.flush).toHaveBeenCalledWith(kind, "a");
    expect(move).toHaveBeenCalledOnce();
  });

  it("保存を待つ間に打った分は、もう一度保存してから移す", async () => {
    dirty();
    h.flush.mockResolvedValue();
    moveTabAfterSave(request, onMoved);
    await settle();
    expect(h.save).toHaveBeenCalledWith("a");
    expect(move).toHaveBeenCalledOnce();
  });

  it("保存が戻っても未保存の印が残れば、移さずに通知する", async () => {
    dirty();
    h.flush.mockResolvedValue();
    h.save.mockResolvedValue();
    moveTabAfterSave(request, onMoved);
    await settle();
    expect(move).not.toHaveBeenCalled();
    expect(onMoved).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenCalledOnce();
  });

  it.each(["flush", "save"] as const)(
    "%s が失敗すれば、移さずに通知する",
    async (step) => {
      dirty();
      if (step === "save") h.flush.mockResolvedValue();
      h[step].mockRejectedValue(new Error("disk is full"));
      moveTabAfterSave(request, onMoved);
      await settle();
      expect(move).not.toHaveBeenCalled();
      expect(onMoved).not.toHaveBeenCalled();
      expect(h.toast).toHaveBeenCalledOnce();
    },
  );

  it.each(["inlineAiPending", "conflict"] as const)(
    "store が移動を拒む間（%s）は、保存を始めず store に任せる",
    (refusal) => {
      dirty();
      h[refusal] = true;
      moveTabAfterSave(request, onMoved);
      expect(move).toHaveBeenCalledOnce();
      expect(h.flush).not.toHaveBeenCalled();
      expect(h.save).not.toHaveBeenCalled();
      expect(h.toast).not.toHaveBeenCalled();
    },
  );

  it("保存を待つ間にタブが無くなれば、移さない", async () => {
    dirty();
    h.flush.mockImplementation(async () => {
      useTabStore.setState({ tabs: [] });
      await clean();
    });
    moveTabAfterSave(request, onMoved);
    await settle();
    expect(move).not.toHaveBeenCalled();
    expect(onMoved).not.toHaveBeenCalled();
    expect(h.toast).not.toHaveBeenCalled();
  });
});
