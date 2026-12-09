// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictQuiescenceError } from "@/application/lifecycle/quiescenceCoordinator";
import { resolveRuntimeCapabilities } from "@/runtime/runtimeCapabilities";
import {
  ApplicationBootstrapHost,
  applyCloseFailureToDialogState,
  classifyCloseFailure,
} from "./ApplicationBootstrapHost";

const openState = vi.hoisted(() => ({
  workspace: {
    activeWorkspacePath: "/workspace",
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
    initialize: vi.fn(),
  },
  project: { currentProjectId: null as string | null },
  waitForInput: vi.fn<() => Promise<boolean>>(),
  backfill: vi.fn(),
  semantic: vi.fn(),
}));

vi.mock("@/features/semantic-search/autoIndex", () => ({
  ensureSemanticIndexesOnOpen: openState.semantic,
}));

vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: (select: (state: typeof openState.workspace) => unknown) =>
    select(openState.workspace),
}));
vi.mock("@/features/project/projectStore", () => ({
  useProjectStore: (select: (state: typeof openState.project) => unknown) =>
    select(openState.project),
}));
vi.mock("@/features/editor/tabStore", () => ({
  useTabStore: (select: (state: { tabStateHydrated: boolean }) => unknown) =>
    select({ tabStateHydrated: true }),
}));
vi.mock("@/features/editor/editorInputReady", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/editor/editorInputReady")
  >()),
  waitForForegroundEditorInputReady: openState.waitForInput,
}));
vi.mock("@/features/codex/mentionBackfill", () => ({
  ensureMentionBackfillOnOpen: openState.backfill,
}));
vi.mock("@/features/external-mount/useExternalMountListener", () => ({
  useExternalMountListener: vi.fn(),
}));
vi.mock("@/features/license/useLicenseStateListener", () => ({
  useLicenseStateListener: vi.fn(),
}));
vi.mock("@/features/release-notes/useReleaseNotesGate", () => ({
  useReleaseNotesGate: vi.fn(),
}));
vi.mock("@/features/updater/useUpdateChecker", () => ({
  useUpdateChecker: vi.fn(),
}));
vi.mock("@/features/workspace/useSyncUiScale", () => ({
  useSyncUiScale: vi.fn(),
}));
vi.mock("./applicationTheme", () => ({ useApplicationTheme: vi.fn() }));
vi.mock("./rootDisplaySettings", () => ({ useRootDisplaySettings: vi.fn() }));
vi.mock("./unsavedEditsBootstrap", () => ({
  useUnsavedEditsBootstrap: vi.fn(),
}));

describe("ApplicationBootstrapHost close failure state", () => {
  it("installs a safe fallback dialog failure for a revoked Proxy", () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const setCloseFailures = vi.fn();

    expect(() =>
      applyCloseFailureToDialogState(setCloseFailures, revoked.proxy),
    ).not.toThrow();
    expect(setCloseFailures).toHaveBeenCalledOnce();
    const failures = setCloseFailures.mock.calls[0]?.[0];
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      stage: "participants",
      error: expect.any(Error),
    });
    expect(failures[0].originalError).toBe(revoked.proxy);
    expect(failures[0].error.message).toBe(
      "Document lifecycle did not reach quiescence",
    );
  });

  it("preserves exact StrictQuiescenceError failures for the dialog", () => {
    const first = new Error("first failure");
    const failures = [
      { stage: "autosave" as const, error: first, originalError: first },
    ];
    const strictError = new StrictQuiescenceError(failures);

    expect(classifyCloseFailure(strictError)).toBe(strictError.failures);
  });
});

describe("作品を開いたときの本文紐づけの補完", () => {
  const host = () => (
    <ApplicationBootstrapHost
      onWebEditorImportRequested={() => {}}
      renderCloseFailureDialog={() => null}
      runtimeCapabilities={resolveRuntimeCapabilities("web")}
    />
  );

  afterEach(() => {
    cleanup();
    openState.project.currentProjectId = null;
    openState.waitForInput.mockReset();
    openState.backfill.mockReset();
    openState.semantic.mockReset();
    window.history.replaceState(null, "", "/");
  });

  it("主窓では作品を開いて本文入力の準備ができてから一度だけ始める", async () => {
    let inputReady!: (ready: boolean) => void;
    openState.waitForInput.mockReturnValue(
      new Promise((resolve) => {
        inputReady = resolve;
      }),
    );
    const view = render(host());
    expect(openState.waitForInput).not.toHaveBeenCalled();
    openState.project.currentProjectId = "project";
    view.rerender(host());
    expect(openState.waitForInput).toHaveBeenCalledOnce();
    expect(openState.backfill).not.toHaveBeenCalled();

    await act(async () => inputReady(true));
    await vi.waitFor(() => expect(openState.backfill).toHaveBeenCalledOnce());
    expect(openState.backfill).toHaveBeenCalledWith(
      "project",
      {
        path: "/workspace",
        openRevision: 1,
      },
      expect.any(AbortSignal),
    );
    view.rerender(host());
    expect(openState.backfill).toHaveBeenCalledOnce();
  });

  it("意味検索の索引も、作品と作業場を渡して一度だけ整える", async () => {
    openState.project.currentProjectId = "project";
    openState.waitForInput.mockResolvedValue(true);
    await act(async () => {
      render(
        <ApplicationBootstrapHost
          onWebEditorImportRequested={() => {}}
          renderCloseFailureDialog={() => null}
          runtimeCapabilities={resolveRuntimeCapabilities("electron")}
        />,
      );
    });
    expect(openState.semantic).toHaveBeenCalledExactlyOnceWith(
      "project",
      "/workspace",
    );
  });

  it("パネル別窓では作品を開いても補完を始めない", async () => {
    window.history.replaceState(null, "", "/?window=panel&panel=matrix");
    openState.project.currentProjectId = "project";
    openState.waitForInput.mockResolvedValue(true);
    await act(async () => {
      render(host());
    });
    expect(openState.waitForInput).not.toHaveBeenCalled();
    expect(openState.backfill).not.toHaveBeenCalled();
  });
});
