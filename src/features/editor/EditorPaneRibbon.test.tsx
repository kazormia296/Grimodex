// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCursorSettingsStore } from "./cursorSettingsStore";
import { createEditorInstanceId } from "./document/documentKey";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/features/license/LicenseRestrictionBanner", () => ({
  LicenseRestrictionBanner: () => <div data-testid="license-warning" />,
}));
vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: ({ isScene }: { isScene?: boolean }) => (
    <div data-testid="conflict-warning" data-scene={String(!!isScene)} />
  ),
}));
vi.mock("@/features/external-mount/components/FileBackedSceneBanner", () => ({
  FileBackedSceneBanner: () => <div data-testid="file-backed-banner" />,
}));
vi.mock("@/features/editor/NoteContextControls", () => ({
  NoteContextControls: () => <div data-testid="note-controls" />,
}));

import { EditorPaneRibbon } from "./EditorPaneRibbon";

function renderRibbon(
  isLockedByPeerDiff = false,
  target: Partial<Parameters<typeof EditorPaneRibbon>[0]> = {},
) {
  return render(
    <EditorPaneRibbon
      nodeId="scene-1"
      isEntryMode={false}
      isFileBacked
      isNote
      isCodexMode
      isSnippetMode
      isChronicleEventMode
      activeCodexEntry={{ name: "人物" }}
      activeSnippetEntry={{ title: "断片" }}
      loadedPhaseLabel="第二幕"
      chronicleEventTitle="事件"
      documentKey={{ kind: "tree", id: "scene-1", storage: "database" }}
      editorInstanceId={createEditorInstanceId("ribbon-test")}
      isLockedByPeerDiff={isLockedByPeerDiff}
      {...target}
    />,
  );
}

describe("EditorPaneRibbon Zen visibility", () => {
  beforeEach(() => {
    useCursorSettingsStore.setState({ zenMode: false });
  });

  it("keeps safety warnings but removes persistent context chrome in Zen", () => {
    useCursorSettingsStore.setState({ zenMode: true });
    renderRibbon();

    expect(screen.getByTestId("license-warning")).toBeInTheDocument();
    expect(screen.getByTestId("conflict-warning")).toBeInTheDocument();
    expect(screen.queryByTestId("file-backed-banner")).toBeNull();
    expect(screen.queryByTestId("note-controls")).toBeNull();
    expect(screen.queryByText("editor.ribbon.codexEditing")).toBeNull();
    expect(screen.queryByText("editor.ribbon.snippetEditing")).toBeNull();
    expect(
      screen.queryByText("editor.ribbon.chronicleEventEditing"),
    ).toBeNull();
  });
});

describe("EditorPaneRibbon の帯の文の区別", () => {
  const tree = { kind: "tree", id: "scene-1", storage: "database" } as const;
  const codex = { kind: "codex-entry", id: "c" } as never;
  it.each([
    ["場面", false, { isNote: false, documentKey: tree }, "true"],
    ["場面（Zen）", true, { isNote: false, documentKey: tree }, "true"],
    ["ノート", false, { isNote: true, documentKey: tree }, "false"],
    ["設定資料", false, { isNote: false, documentKey: codex }, "false"],
    ["読込み前", false, { isNote: false, documentKey: null }, "false"],
  ])("%s", (_, zenMode, target, expected) => {
    useCursorSettingsStore.setState({ zenMode });
    renderRibbon(false, target);
    expect(screen.getByTestId("conflict-warning")).toHaveAttribute(
      "data-scene",
      expected,
    );
  });
});

describe("EditorPaneRibbon peer diff notice", () => {
  it.each([false, true])(
    "shows why the pane is read-only (zen: %s)",
    (zenMode) => {
      useCursorSettingsStore.setState({ zenMode });
      const unlocked = renderRibbon();
      expect(screen.queryByRole("status")).toBeNull();
      unlocked.unmount();

      renderRibbon(true);
      expect(screen.getByRole("status").textContent).toBe(
        "inlineAi.peerLocked",
      );
      useCursorSettingsStore.setState({ zenMode: false });
    },
  );
});
