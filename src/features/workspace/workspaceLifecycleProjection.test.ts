import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceState } from "./workspaceState";

vi.mock("@/lib/tauri", () => ({
  listen: vi.fn(),
}));
vi.mock("@/application/project/workspaceProjectCommands", () => ({
  invalidateWorkspaceProjectLoads: vi.fn(),
}));
vi.mock("@/features/timelapse/recorder", () => ({
  invalidateWorkspaceBindingForLifecycle: vi.fn(),
  pauseWorkspaceBindingForLifecycle: vi.fn(),
  resumeWorkspaceBindingAfterExplicitOpen: vi.fn(() => true),
  resumeWorkspaceBindingAfterLifecycleUnchanged: vi.fn(() => true),
}));

import {
  applyWorkspaceLifecycleProjectionForTest,
  applyWorkspaceLifecycleUnchangedProof,
  beginExplicitWorkspaceHydration,
  cancelExplicitWorkspaceHydration,
  isExplicitWorkspaceHydrationCurrent,
  noteExplicitWorkspaceHydration,
  resetWorkspaceLifecycleProjectionForTest,
} from "./workspaceLifecycleProjection";
import {
  resumeWorkspaceBindingAfterExplicitOpen,
  resumeWorkspaceBindingAfterLifecycleUnchanged,
} from "@/features/timelapse/recorder";
import { invalidateWorkspaceProjectLoads } from "@/application/project/workspaceProjectCommands";
import {
  getCurrentImeWorkspaceIdentity,
  setCurrentImeWorkspaceIdentity,
} from "@/features/ime/workspaceScope";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  collectEditorRecoveryDrafts,
  retainEditorRecoveryDraft,
  clearRetainedEditorRecoveryDraft,
  _resetRetainedEditorRecoveryDraftsForTests,
} from "@/features/editor/editorSaveRegistry";

type TestState = WorkspaceState & Record<string, unknown>;

function makeState(overrides: Partial<TestState> = {}): TestState {
  return {
    view: "editor",
    activeWorkspacePath: "W1",
    activeWorkspaceId: "w1",
    activeWorkspaceName: "W1",
    workspaceOpenRevision: 1,
    workspaceSwitchInProgress: false,
    workspaceHydrated: true,
    workspaceLifecycleRevision: 1,
    workspaceLifecycleStatus: "ready",
    workspaceLifecycleActivation: "ready",
    workspaceLifecycleBindingToken: "old-token",
    recoveryShell: null,
    ...overrides,
  } as TestState;
}

function lifecycle(
  revision: number,
  status: "ready" | "transition",
  bindingToken: string,
) {
  return {
    schemaVersion: 1,
    revision,
    status,
    bindingToken,
    activation: status === "ready" ? "ready" : "none",
  };
}

describe("workspace lifecycle projection explicit Open ordering", () => {
  let state: TestState;
  const get = () => state;
  const set = (patch: Partial<WorkspaceState>) => {
    state = { ...state, ...patch };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkspaceLifecycleProjectionForTest();
    _resetRetainedEditorRecoveryDraftsForTests();
    state = makeState();
    setCurrentImeWorkspaceIdentity(null);
    useEditorSessionStore.getState().resetForProject();
  });

  afterEach(() => {
    _resetRetainedEditorRecoveryDraftsForTests();
    useEditorSessionStore.getState().resetForProject();
  });

  it("preserves a dirty detached draft through Unchanged and repeated RecoveryRequired projection", () => {
    const document = {
      kind: "tree",
      id: "recovery-scene",
      storage: "database",
    } as const;
    const instance = createEditorInstanceId("recovery-editor");
    const draft = {
      plainText: "未保存の本文",
      prosemirror: { type: "doc", content: [] },
    };
    useEditorSessionStore.getState().setDocumentDirty(document, true, instance);
    retainEditorRecoveryDraft(document, instance, draft);
    setCurrentImeWorkspaceIdentity({ path: "W1", openRevision: 1 });
    try {
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(1, "ready", "old-token"),
      );
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(2, "transition", "old-token"),
      );
      expect(state.workspaceHydrated).toBe(false);
      expect(
        applyWorkspaceLifecycleUnchangedProof(
          get,
          set,
          lifecycle(3, "ready", "old-token"),
        ),
      ).toBe(true);
      expect(state).toMatchObject({
        view: "editor",
        workspaceHydrated: true,
        workspaceLifecycleRevision: 3,
        workspaceLifecycleStatus: "ready",
        workspaceLifecycleBindingToken: "old-token",
      });
      expect(useEditorSessionStore.getState().isDocumentDirty(document)).toBe(
        true,
      );
      expect(collectEditorRecoveryDrafts()).toContainEqual(
        expect.objectContaining(draft),
      );

      const recovery = {
        schemaVersion: 1,
        revision: 4,
        status: "recovery-required",
        activation: "requires-open",
        bindingToken: "recovery-token",
      };
      applyWorkspaceLifecycleProjectionForTest(get, set, recovery);
      applyWorkspaceLifecycleProjectionForTest(get, set, recovery);
      expect(state).toMatchObject({
        view: "recovery",
        workspaceHydrated: false,
        activeWorkspacePath: null,
        activeWorkspaceId: null,
        workspaceLifecycleBindingToken: "recovery-token",
        recoveryShell: { workspacePath: "W1", mode: "recovery-required" },
      });
      expect(getCurrentImeWorkspaceIdentity()).toBeNull();
      expect(useEditorSessionStore.getState().isDocumentDirty(document)).toBe(
        true,
      );
      expect(collectEditorRecoveryDrafts()).toContainEqual(
        expect.objectContaining(draft),
      );
      expect(resumeWorkspaceBindingAfterExplicitOpen).not.toHaveBeenCalled();
      expect(
        resumeWorkspaceBindingAfterLifecycleUnchanged,
      ).toHaveBeenCalledOnce();
    } finally {
      clearRetainedEditorRecoveryDraft(document, instance);
      useEditorSessionStore.getState().resetForProject();
    }
  });

  it("遅着した Ready の扱いを照合する（照合不能の拒否）", () => {
    const proof = {
      workspacePath: "W1",
      workspaceId: "w1",
      workspaceName: "W1",
      openRevision: 1,
      lifecycleRevision: 3,
      lifecycleBindingToken: "old-token",
    };
    noteExplicitWorkspaceHydration(proof);
    cancelExplicitWorkspaceHydration(true);
    set({ view: "launcher", workspaceHydrated: false });
    const ready = lifecycle(3, "ready", "old-token");
    applyWorkspaceLifecycleProjectionForTest(get, set, ready);
    applyWorkspaceLifecycleProjectionForTest(get, set, ready);
    expect(state).toMatchObject({
      view: "launcher",
      workspaceHydrated: false,
      workspaceLifecycleRevision: 3,
    });
    expect(resumeWorkspaceBindingAfterExplicitOpen).not.toHaveBeenCalled();
    expect(getCurrentImeWorkspaceIdentity()).toBeNull();

    const next = { ...proof, openRevision: 2, lifecycleRevision: 5 };
    beginExplicitWorkspaceHydration(next);
    applyWorkspaceLifecycleProjectionForTest(get, set, ready);
    expect(isExplicitWorkspaceHydrationCurrent(next)).toBe(true);
    set({ workspaceOpenRevision: 2, activeWorkspacePath: "W1" });
    noteExplicitWorkspaceHydration(next);
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(5, "ready", "old-token"),
    );
    expect(state).toMatchObject({
      view: "editor",
      workspaceHydrated: true,
      workspaceOpenRevision: 2,
      workspaceLifecycleRevision: 5,
    });
    expect(resumeWorkspaceBindingAfterExplicitOpen).toHaveBeenCalledOnce();
  });

  it("adopts a Ready event delivered after explicit hydration", () => {
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "transition", "old-token"),
    );
    state = makeState({
      workspaceLifecycleRevision: 2,
      workspaceLifecycleStatus: "transition",
      workspaceLifecycleActivation: "none",
      workspaceLifecycleBindingToken: "old-token",
      activeWorkspacePath: "W2",
      activeWorkspaceId: "w2",
      activeWorkspaceName: "W2",
      workspaceOpenRevision: 2,
      workspaceHydrated: true,
    });
    noteExplicitWorkspaceHydration({
      workspacePath: "W2",
      workspaceId: "w2",
      workspaceName: "W2",
      openRevision: 2,
      lifecycleRevision: 3,
      lifecycleBindingToken: "new-token",
    });

    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(3, "ready", "new-token"),
    );

    expect(state).toMatchObject({
      view: "editor",
      activeWorkspacePath: "W2",
      activeWorkspaceId: "w2",
      workspaceOpenRevision: 2,
      workspaceHydrated: true,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleBindingToken: "new-token",
    });
    expect(resumeWorkspaceBindingAfterExplicitOpen).toHaveBeenCalledOnce();
  });

  it("keeps an in-progress Open draft while exact Ready races hydration", () => {
    const document = {
      kind: "tree",
      id: "open-scene",
      storage: "database",
    } as const;
    const instance = createEditorInstanceId("open-editor");
    const draft = {
      plainText: "未保存のOpen本文",
      prosemirror: { type: "doc", content: [] },
    };
    useEditorSessionStore.getState().setDocumentDirty(document, true, instance);
    retainEditorRecoveryDraft(document, instance, draft);
    state = makeState({
      workspaceLifecycleRevision: 2,
      workspaceLifecycleStatus: "transition",
      workspaceLifecycleActivation: "none",
      workspaceLifecycleBindingToken: "old-token",
      workspaceSwitchInProgress: true,
      workspaceHydrated: false,
    });
    beginExplicitWorkspaceHydration({
      workspacePath: "W2",
      workspaceId: "w2",
      workspaceName: "W2",
      openRevision: 2,
      lifecycleRevision: 3,
      lifecycleBindingToken: "new-token",
    });

    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(3, "ready", "new-token"),
    );

    // Projection-only boundary: model Native's exact Open Ready proof while
    // the renderer's explicit Project hydration owner is still pending. The
    // owner performs old-scope draft cleanup only after hydration succeeds.
    expect(state).toMatchObject({
      workspaceHydrated: false,
      workspaceSwitchInProgress: true,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleBindingToken: "new-token",
    });
    expect(invalidateWorkspaceProjectLoads).not.toHaveBeenCalled();
    expect(useEditorSessionStore.getState().isDocumentDirty(document)).toBe(
      true,
    );
    expect(collectEditorRecoveryDrafts()).toContainEqual(
      expect.objectContaining(draft),
    );
    expect(resumeWorkspaceBindingAfterExplicitOpen).not.toHaveBeenCalled();
    expect(
      isExplicitWorkspaceHydrationCurrent({
        workspacePath: "W2",
        workspaceId: "w2",
        workspaceName: "W2",
        openRevision: 2,
        lifecycleRevision: 3,
        lifecycleBindingToken: "new-token",
      }),
    ).toBe(true);

    // The Open owner publishes its target scope only after the Project
    // snapshot commits, then promotes the pending proof to complete.
    state = makeState({
      workspaceLifecycleRevision: 3,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleActivation: "ready",
      workspaceLifecycleBindingToken: "new-token",
      activeWorkspacePath: "W2",
      activeWorkspaceId: "w2",
      activeWorkspaceName: "W2",
      workspaceOpenRevision: 2,
      workspaceHydrated: true,
    });
    noteExplicitWorkspaceHydration({
      workspacePath: "W2",
      workspaceId: "w2",
      workspaceName: "W2",
      openRevision: 2,
      lifecycleRevision: 3,
      lifecycleBindingToken: "new-token",
    });
    expect(resumeWorkspaceBindingAfterExplicitOpen).toHaveBeenCalledOnce();
  });

  const openProof = {
    workspacePath: "W2",
    workspaceId: "w2",
    workspaceName: "W2",
    openRevision: 2,
    lifecycleRevision: 4,
    lifecycleBindingToken: "new-token",
  };

  it("遅着した Ready の扱いを照合する（照合不能の拒否）", () => {
    noteExplicitWorkspaceHydration({
      workspacePath: "W1",
      workspaceId: "w1",
      workspaceName: "W1",
      openRevision: 1,
      lifecycleRevision: 2,
      lifecycleBindingToken: "old-token",
    });
    cancelExplicitWorkspaceHydration(true);
    set({ view: "launcher", workspaceHydrated: false });
    beginExplicitWorkspaceHydration(openProof);
    state = makeState({
      activeWorkspacePath: "W2",
      activeWorkspaceId: "w2",
      activeWorkspaceName: "W2",
      workspaceOpenRevision: 2,
    });
    noteExplicitWorkspaceHydration(openProof);
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "ready", "old-token"),
    );
    expect(resumeWorkspaceBindingAfterExplicitOpen).not.toHaveBeenCalled();
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(4, "ready", "new-token"),
    );
    expect(state).toMatchObject({
      view: "editor",
      activeWorkspacePath: "W2",
      workspaceOpenRevision: 2,
      workspaceHydrated: true,
      workspaceLifecycleBindingToken: "new-token",
    });
    expect(resumeWorkspaceBindingAfterExplicitOpen).toHaveBeenCalledOnce();
  });

  it.each(["during", "before-begin", "without-exact-ready"])(
    "keeps the original pending Open through background Ready advancement %s",
    (order) => {
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(1, "ready", "old-token"),
      );
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(3, "transition", "transition-token"),
      );
      vi.clearAllMocks();
      if (order === "before-begin") {
        applyWorkspaceLifecycleProjectionForTest(
          get,
          set,
          lifecycle(6, "ready", "new-token"),
        );
        vi.clearAllMocks();
      }
      beginExplicitWorkspaceHydration(openProof);
      if (order === "during")
        applyWorkspaceLifecycleProjectionForTest(
          get,
          set,
          lifecycle(4, "ready", "new-token"),
        );
      if (order !== "before-begin")
        applyWorkspaceLifecycleProjectionForTest(
          get,
          set,
          lifecycle(6, "ready", "new-token"),
        );
      expect(isExplicitWorkspaceHydrationCurrent(openProof)).toBe(true);
      expect(invalidateWorkspaceProjectLoads).not.toHaveBeenCalled();
      expect(state.workspaceHydrated).toBe(false);
      expect(resumeWorkspaceBindingAfterExplicitOpen).not.toHaveBeenCalled();
      // Mandatory hydration and publication remain the Open owner's work.
      state = makeState({
        activeWorkspacePath: "W2",
        activeWorkspaceId: "w2",
        activeWorkspaceName: "W2",
        workspaceOpenRevision: 2,
        workspaceLifecycleRevision: 6,
        workspaceLifecycleBindingToken: "new-token",
      });
      noteExplicitWorkspaceHydration(openProof);
      expect(resumeWorkspaceBindingAfterExplicitOpen).toHaveBeenCalledOnce();
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(7, "ready", "new-token"),
      );
      expect(state).toMatchObject({
        view: "editor",
        activeWorkspacePath: "W2",
        workspaceOpenRevision: 2,
        workspaceHydrated: true,
      });
      expect(openProof.lifecycleRevision).toBe(4);
    },
  );

  it("ignores pre-Open lifecycle notifications overtaken by the Native proof", () => {
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(1, "ready", "old-token"),
    );
    state = makeState({
      workspaceHydrated: false,
      workspaceSwitchInProgress: true,
    });
    beginExplicitWorkspaceHydration(openProof);
    vi.clearAllMocks();
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "ready", "old-token"),
    );
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(3, "transition", "transition-token"),
    );
    expect(isExplicitWorkspaceHydrationCurrent(openProof)).toBe(true);
    expect(invalidateWorkspaceProjectLoads).not.toHaveBeenCalled();
    expect(state.workspaceHydrated).toBe(false);
  });

  const invalidatingViews = [
    ["different Ready token", lifecycle(5, "ready", "different-token")],
    ["same-path new Open", lifecycle(5, "transition", "replacement-token")],
    [
      "close",
      {
        schemaVersion: 1,
        revision: 5,
        status: "closed",
        activation: "none",
        bindingToken: null,
      },
    ],
    [
      "recovery-only",
      {
        schemaVersion: 1,
        revision: 5,
        status: "recovery-required",
        activation: "requires-open",
        bindingToken: "new-token",
      },
    ],
  ] as const;
  it.each(invalidatingViews)(
    "does not resurrect an Open after %s",
    (_label, view) => {
      state = makeState({
        workspaceHydrated: false,
        workspaceSwitchInProgress: true,
      });
      beginExplicitWorkspaceHydration(openProof);
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(4, "ready", "new-token"),
      );
      applyWorkspaceLifecycleProjectionForTest(get, set, view);
      // Unchanged may legitimately reuse the token after a real Transition.
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(6, "ready", "new-token"),
      );
      expect(isExplicitWorkspaceHydrationCurrent(openProof)).toBe(false);
      noteExplicitWorkspaceHydration(openProof);
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(7, "ready", "new-token"),
      );
      expect(state.workspaceHydrated).toBe(false);
      expect(resumeWorkspaceBindingAfterExplicitOpen).not.toHaveBeenCalled();
    },
  );

  it.each(invalidatingViews)(
    "rejects an old Open result received after %s",
    (_label, view) => {
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(4, "ready", "new-token"),
      );
      applyWorkspaceLifecycleProjectionForTest(get, set, view);
      applyWorkspaceLifecycleProjectionForTest(
        get,
        set,
        lifecycle(6, "ready", "new-token"),
      );
      beginExplicitWorkspaceHydration(openProof);
      expect(isExplicitWorkspaceHydrationCurrent(openProof)).toBe(false);
      noteExplicitWorkspaceHydration(openProof);
      expect(resumeWorkspaceBindingAfterExplicitOpen).not.toHaveBeenCalled();
      expect(state.workspaceHydrated).toBe(false);
    },
  );

  it("keeps a completed Open when only a newer same-token Ready is delivered", () => {
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(3, "transition", "transition-token"),
    );
    state = makeState({
      activeWorkspacePath: "W2",
      activeWorkspaceId: "w2",
      workspaceOpenRevision: 2,
      workspaceLifecycleRevision: 3,
      workspaceLifecycleStatus: "transition",
      workspaceLifecycleActivation: "none",
      workspaceLifecycleBindingToken: "transition-token",
    });
    noteExplicitWorkspaceHydration(openProof);
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(6, "ready", "new-token"),
    );
    expect(state).toMatchObject({
      view: "editor",
      activeWorkspacePath: "W2",
      workspaceHydrated: true,
      workspaceLifecycleRevision: 6,
    });
    expect(resumeWorkspaceBindingAfterExplicitOpen).toHaveBeenCalledOnce();
  });

  it("records a Ready event delivered before explicit hydration", () => {
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "transition", "old-token"),
    );
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(3, "ready", "new-token"),
    );
    expect(state).toMatchObject({
      view: "launcher",
      workspaceHydrated: false,
      workspaceLifecycleBindingToken: "new-token",
    });

    state = makeState({
      workspaceLifecycleRevision: 3,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleActivation: "ready",
      workspaceLifecycleBindingToken: "new-token",
      activeWorkspacePath: "W2",
      activeWorkspaceId: "w2",
      activeWorkspaceName: "W2",
      workspaceOpenRevision: 2,
      workspaceHydrated: true,
    });
    noteExplicitWorkspaceHydration({
      workspacePath: "W2",
      workspaceId: "w2",
      workspaceName: "W2",
      openRevision: 2,
      lifecycleRevision: 3,
      lifecycleBindingToken: "new-token",
    });

    // A later snapshot for the adopted binding must remain editor-ready.
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(4, "ready", "new-token"),
    );
    expect(state).toMatchObject({
      view: "editor",
      activeWorkspacePath: "W2",
      workspaceHydrated: true,
      workspaceLifecycleBindingToken: "new-token",
    });
  });

  it("resumes an exact explicit Open after a delayed Transition clears hydration", () => {
    // The Open operation has already hydrated W2 and recorded its exact Native
    // proof, but an older Transition snapshot arrives before the matching
    // Ready event.  The Transition must not turn the proven Open into a
    // launcher state or leave the timelapse pause outstanding.
    state = makeState({
      workspaceLifecycleRevision: 1,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleActivation: "ready",
      workspaceLifecycleBindingToken: "old-token",
      activeWorkspacePath: "W2",
      activeWorkspaceId: "w2",
      activeWorkspaceName: "W2",
      workspaceOpenRevision: 2,
      workspaceHydrated: true,
    });
    noteExplicitWorkspaceHydration({
      workspacePath: "W2",
      workspaceId: "w2",
      workspaceName: "W2",
      openRevision: 2,
      lifecycleRevision: 3,
      lifecycleBindingToken: "new-token",
    });

    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "transition", "old-token"),
    );
    expect(state.workspaceHydrated).toBe(false);

    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(3, "ready", "new-token"),
    );

    expect(state).toMatchObject({
      view: "editor",
      activeWorkspacePath: "W2",
      workspaceOpenRevision: 2,
      workspaceHydrated: true,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleBindingToken: "new-token",
    });
    expect(resumeWorkspaceBindingAfterExplicitOpen).toHaveBeenCalledOnce();
  });

  it("applies an Unchanged proof after Transition when the Ready event is lost", () => {
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "transition", "old-token"),
    );
    expect(state.workspaceHydrated).toBe(false);

    expect(
      applyWorkspaceLifecycleUnchangedProof(
        get,
        set,
        lifecycle(3, "ready", "old-token"),
      ),
    ).toBe(true);
    expect(state).toMatchObject({
      view: "editor",
      workspaceHydrated: true,
      workspaceLifecycleRevision: 3,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleBindingToken: "old-token",
    });
    expect(
      resumeWorkspaceBindingAfterLifecycleUnchanged,
    ).toHaveBeenCalledOnce();
  });

  it("ignores a delayed older Transition after an Unchanged proof", () => {
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(1, "ready", "old-token"),
    );
    expect(
      applyWorkspaceLifecycleUnchangedProof(
        get,
        set,
        lifecycle(3, "ready", "old-token"),
      ),
    ).toBe(true);
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "transition", "old-token"),
    );
    expect(state).toMatchObject({
      view: "editor",
      workspaceHydrated: true,
      workspaceLifecycleRevision: 3,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleBindingToken: "old-token",
    });
    expect(
      resumeWorkspaceBindingAfterLifecycleUnchanged,
    ).toHaveBeenCalledOnce();
  });
});

describe("workspace lifecycle projection during startup loading", () => {
  let state: TestState;
  const get = () => state;
  const set = (patch: Partial<WorkspaceState>) => {
    state = { ...state, ...patch };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetWorkspaceLifecycleProjectionForTest();
    state = makeState({
      view: "loading",
      activeWorkspacePath: null,
      activeWorkspaceId: null,
      activeWorkspaceName: null,
      workspaceOpenRevision: 0,
      workspaceHydrated: false,
      workspaceLifecycleRevision: 0,
      workspaceLifecycleStatus: "closed",
      workspaceLifecycleActivation: "none",
      workspaceLifecycleBindingToken: null,
    });
  });

  it("keeps the loading screen when the page-load snapshot is Closed", () => {
    applyWorkspaceLifecycleProjectionForTest(get, set, {
      schemaVersion: 1,
      revision: 0,
      status: "closed",
      bindingToken: null,
      activation: "none",
    });
    expect(state).toMatchObject({
      view: "loading",
      workspaceLifecycleStatus: "closed",
      workspaceHydrated: false,
      activeWorkspacePath: null,
    });
  });

  it("keeps the loading screen when the startup Open's Ready precedes its result", () => {
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(1, "transition", "new-token"),
    );
    applyWorkspaceLifecycleProjectionForTest(
      get,
      set,
      lifecycle(2, "ready", "new-token"),
    );
    expect(state).toMatchObject({
      view: "loading",
      workspaceHydrated: false,
      workspaceLifecycleStatus: "ready",
      workspaceLifecycleBindingToken: "new-token",
    });
    // The replacement is still fail-closed: old-scope loads are invalidated.
    expect(invalidateWorkspaceProjectLoads).toHaveBeenCalled();
  });

  it("still shows the launcher when an open editor's Workspace closes", () => {
    state = makeState();
    applyWorkspaceLifecycleProjectionForTest(get, set, {
      schemaVersion: 1,
      revision: 2,
      status: "closed",
      bindingToken: null,
      activation: "none",
    });
    expect(state).toMatchObject({
      view: "launcher",
      activeWorkspacePath: null,
      workspaceHydrated: false,
    });
  });
});
