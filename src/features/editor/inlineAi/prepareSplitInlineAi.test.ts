// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProseStagingStore } from "@/features/agent-writes/proseStagingStore";
import {
  hasPendingOrFailedAutoSaveForDocument,
  useAutoSave,
} from "@/hooks/useAutoSave";
import { seedWritableProject } from "@/test-utils/writableProject";
import { toast } from "sonner";
import {
  createEditorInstanceId,
  encodeDocumentKey,
  type DocumentKey,
} from "../document/documentKey";
import {
  registerSaveHandler,
  unregisterSaveHandler,
} from "../editorSaveRegistry";
import { useEditorSessionStore } from "../editorSessionStore";
import { useTabStore } from "../tabStore";
import { registerEditorDocument } from "./editorDocumentRegistry";
import { useInlineAiStore } from "./inlineAiStore";
import {
  prepareSplitInlineAi,
  splitInlineAiStartFailure,
} from "./prepareSplitInlineAi";
import {
  proseStagingRecipient,
  useAgentProseStaging,
} from "./useAgentProseStaging";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock("@/features/agent-writes/prose", () => ({
  loadLatestProposedProse: async () => null,
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("./inlineAiApi", () => ({
  generateInlineAi: async () => ({ model: "test", text: "" }),
}));

const key: DocumentKey = { kind: "tree", id: "scene", storage: "database" };
const tab = { nodeId: key.id, isPreview: false, contentType: "scene" } as const;
const clean = {
  sameDocument: true,
  idle: true,
  composing: false,
  dirty: false,
  pendingOrFailedAutoSave: false,
};
const cleanup: Array<() => void> = [];

function openPane(save = vi.fn(async () => {})) {
  const editor = new Editor({
    extensions: [StarterKit],
    content: "<p>本文</p>",
  });
  const unregister = registerEditorDocument(
    editor,
    () => encodeDocumentKey(key),
    () => true,
  );
  const instance = createEditorInstanceId();
  registerSaveHandler(key, instance, save);
  cleanup.push(() => {
    unregister();
    unregisterSaveHandler(key, instance, save);
    editor.destroy();
  });
  return { editor, save };
}

beforeEach(() => {
  seedWritableProject();
  useInlineAiStore.getState().reset();
});

afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((dispose) => dispose());
  useProseStagingStore.getState().clear();
  useTabStore.setState(useTabStore.getInitialState());
  vi.restoreAllMocks();
});

describe("split inline-AI start", () => {
  it.each([
    [{}, null],
    [{ sameDocument: false }, "changed"],
    [{ idle: false }, "busy"],
    [{ composing: true }, "composition"],
    [{ dirty: true }, "save"],
    [{ pendingOrFailedAutoSave: true }, "save"],
  ] as const)("checks the live conditions %j", (changes, reason) => {
    expect(splitInlineAiStartFailure({ ...clean, ...changes })).toBe(reason);
  });

  it("shows a provided diff synchronously without saving when only one pane is open", () => {
    const { editor, save } = openPane();
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    expect(
      hook.result.current.showProvidedText("追加", { mode: "insert" }),
    ).toBe(true);
    expect(useInlineAiStore.getState().status).toBe("diffShown");
    expect(save).not.toHaveBeenCalled();
  });

  it("starts streaming generation synchronously in one pane", async () => {
    const { editor, save } = openPane();
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    const generation = hook.result.current.generate(
      {
        id: "continue",
        label: "Continue",
        description: "",
        mode: "insert",
        needsSelection: false,
      },
      {
        projectTitle: "Project",
        sceneTitle: "Scene",
        sceneText: "本文",
        codexSummaries: "",
      },
    );
    expect(useInlineAiStore.getState().status).toBe("generating");
    expect(save).not.toHaveBeenCalled();
    await generation;
  });

  it("waits for peer composition and both saves before starting", async () => {
    const primary = openPane();
    const secondary = openPane();
    let composing = true;
    vi.spyOn(secondary.editor.view, "composing", "get").mockImplementation(
      () => composing,
    );
    const start = vi.fn(() => {
      expect(primary.save).toHaveBeenCalledOnce();
      expect(secondary.save).toHaveBeenCalledOnce();
      return true;
    });
    const prepared = prepareSplitInlineAi(
      primary.editor,
      key,
      () => true,
      () => true,
      start,
    );
    expect(primary.save).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    composing = false;
    await expect(prepared).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
  });

  it("drains a scheduled autosave for the document before starting", async () => {
    const { editor } = openPane();
    openPane();
    const save = vi.fn(async () => {});
    const autosave = renderHook(() =>
      useAutoSave(save, 60_000, { documentKey: () => key }),
    );
    cleanup.push(autosave.unmount);
    const flush = (canSave?: () => boolean) =>
      autosave.result.current.flush({
        editorStaysOpen: true,
        canSaveBeforeInlineAi: canSave,
      });
    registerSaveHandler(key, flush);
    cleanup.push(() => unregisterSaveHandler(key, flush));
    expect(autosave.result.current.schedule()).toBe(true);
    expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(true);
    const start = vi.fn(() => {
      expect(hasPendingOrFailedAutoSaveForDocument(key)).toBe(false);
      expect(save).toHaveBeenCalledOnce();
      return true;
    });
    await expect(
      prepareSplitInlineAi(
        editor,
        key,
        () => true,
        () => true,
        start,
      ),
    ).resolves.toBeNull();
    expect(start).toHaveBeenCalledOnce();
  });

  it("stops after three retries while the document remains dirty", async () => {
    const primary = openPane();
    openPane();
    const session = useEditorSessionStore.getState();
    session.setDocumentDirty(key, true);
    cleanup.push(() => session.setDocumentDirty(key, false));
    const start = vi.fn(() => true);
    await expect(
      prepareSplitInlineAi(
        primary.editor,
        key,
        () => true,
        () => true,
        start,
      ),
    ).resolves.toBe("save");
    expect(primary.save).toHaveBeenCalledTimes(4);
    expect(start).not.toHaveBeenCalled();
  });

  it("rechecks the selection after saving and refuses a stale insert", async () => {
    const { editor } = openPane();
    openPane(
      vi.fn(async () => {
        editor.commands.setTextSelection(2);
      }),
    );
    const hook = renderHook(() => useInlineAiDiff(editor, 0, undefined, key));
    cleanup.push(hook.unmount);
    vi.spyOn(toast, "error").mockImplementation(() => "");
    await expect(
      hook.result.current.showProvidedText("追加", { mode: "insert" }),
    ).resolves.toBe(false);
    expect(editor.getText()).toBe("本文");
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it("leaves a proposal pending on save failure and shows it when its pane reopens", async () => {
    const primary = openPane();
    const secondary = openPane(
      vi.fn(async () => {}).mockRejectedValueOnce(new Error("save failed")),
    );
    useTabStore.setState({
      tabs: [tab],
      secondaryTabs: [tab],
      activeTabId: key.id,
      secondaryActiveTabId: key.id,
      secondaryGroupOpen: true,
      activeGroupIndex: 1,
    });
    const primaryHook = renderHook(() => {
      const diff = useInlineAiDiff(primary.editor, 0, undefined, key);
      return useAgentProseStaging(primary.editor, key.id, diff, 0);
    });
    cleanup.push(primaryHook.unmount);
    const renderRecipient = () =>
      renderHook(() => {
        const diff = useInlineAiDiff(secondary.editor, 1, undefined, key);
        return useAgentProseStaging(secondary.editor, key.id, diff, 1);
      });
    const recipient = renderRecipient();
    cleanup.push(recipient.unmount);
    const proposal = {
      stagingId: "proposal",
      sceneId: key.id,
      text: "追加",
      mode: "append",
    } as const;
    vi.spyOn(toast, "error").mockImplementation(() => "");
    await act(async () => useProseStagingStore.getState().enqueue(proposal));
    expect(primary.save).toHaveBeenCalledOnce();
    expect(secondary.save).toHaveBeenCalledOnce();
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(useProseStagingStore.getState().pending).toBe(proposal);
    expect(toast.error).not.toHaveBeenCalled();

    recipient.unmount();
    cleanup.push(renderRecipient().unmount);
    await waitFor(() =>
      expect(useProseStagingStore.getState().pending).toBeNull(),
    );
    expect(useInlineAiStore.getState().activeEditor).toBe(secondary.editor);
    expect(secondary.editor.getText()).toContain("追加");
    expect(primary.editor.getText()).toBe("本文");
  });
});

it("routes staging to the active group only when that group displays the scene", () => {
  const tabs = {
    tabs: [tab],
    secondaryTabs: [tab],
    activeTabId: key.id,
    secondaryActiveTabId: key.id,
    secondaryGroupOpen: true,
    activeGroupIndex: 1 as const,
  };
  expect(proseStagingRecipient(key.id, tabs)).toBe(1);
  expect(proseStagingRecipient(key.id, { ...tabs, activeGroupIndex: 0 })).toBe(
    0,
  );
  expect(
    proseStagingRecipient(key.id, { ...tabs, secondaryActiveTabId: null }),
  ).toBe(0);
  expect(
    proseStagingRecipient(key.id, {
      ...tabs,
      activeGroupIndex: 0,
      activeTabId: null,
    }),
  ).toBe(1);
  expect(proseStagingRecipient("unopened", tabs)).toBeNull();
});
