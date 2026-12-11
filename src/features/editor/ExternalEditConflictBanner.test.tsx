// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/features/editor/inlineAi/pendingGuard", () => ({
  guardInlineAiPending: () => false,
}));

import { toast } from "sonner";
import { ExternalEditConflictBanner } from "./ExternalEditConflictBanner";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import { useCodexStore } from "@/features/codex/codexStore";

function renderBanner(onKeepMine: () => Promise<void>) {
  act(() => {
    useExternalWriteStore.getState().pushConflict({
      sceneId: "node-1",
      domain: "codex",
      opType: "update",
      entityId: "node-1",
    });
  });
  render(
    <ExternalEditConflictBanner nodeId="node-1" onKeepMine={onKeepMine} />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useExternalWriteStore.getState().clear();
});

describe("ExternalEditConflictBanner の完了", () => {
  const documentKey = { kind: "codex", id: "entry", phaseId: "phase" } as const;
  const key = externalDocumentStateKey(documentKey);

  const a = {
    documentKey,
    sceneId: "entry",
    domain: "codex",
    opType: "update",
    entityId: "entry",
  };

  it("押下前に差し替わった帯では処理を開始しない", async () => {
    const store = useExternalWriteStore.getState();
    store.pushConflict(a);
    const start = vi.fn();
    render(
      <ExternalEditConflictBanner
        nodeId="entry"
        documentKey={documentKey}
        onKeepMine={start}
      />,
    );
    await act(async () => {
      store.shiftConflict(documentKey);
      store.pushConflict({ ...a });
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    expect(start).not.toHaveBeenCalled();
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
  });

  it.each([
    ["keep", false],
    ["keep", true],
    ["reload", false],
    ["reload", true],
  ] as const)("%s の完了（同じキーで差替え: %s）", async (choice, replace) => {
    const store = useExternalWriteStore.getState();
    const codex = useCodexStore.getState();
    codex.setPreviewPhase(documentKey.id, null);
    const b = { ...a };
    store.pushConflict(a);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const start = vi.fn<(pressed: unknown) => Promise<void>>(() => pending);
    render(
      <>
        <ExternalEditConflictBanner
          nodeId="entry"
          documentKey={documentKey}
          onKeepMine={start}
          onReload={start}
        />
        <ExternalEditConflictBanner nodeId="entry" documentKey={documentKey} />
      </>,
    );
    fireEvent.click(screen.getAllByTestId(`external-edit-${choice}`)[0]!);
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]?.[0]).toBe(a);
    if (replace) {
      await act(async () => {
        fireEvent.click(screen.getAllByTestId("external-edit-keep")[1]!);
      });
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
      act(() => store.pushConflict(b));
    }
    await act(async () => finish());

    const { conflicts, reloadNonce } = useExternalWriteStore.getState();
    expect(reloadNonce[key] ?? 0).toBe(choice === "reload" && !replace ? 1 : 0);
    if (replace || choice === "reload") {
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]).toBe(replace ? b : a);
      expect(screen.getAllByTestId("external-edit-conflict")).toHaveLength(2);
      codex.setPreviewPhase("entry", "other");
      expect(
        useCodexStore.getState().previewPhaseByEntry.entry,
      ).toBeUndefined();
    } else {
      expect(conflicts).toHaveLength(0);
      codex.setPreviewPhase("entry", "other");
      expect(useCodexStore.getState().previewPhaseByEntry.entry).toBe("other");
    }
  });
});

describe("ExternalEditConflictBanner の失敗 toast", () => {
  it("AlreadyNotifiedSaveError（store が通知済み）では toast を重ねない。cause があっても文面を変えない", async () => {
    renderBanner(() =>
      Promise.reject(
        new AlreadyNotifiedSaveError("snippet save not persisted", {
          cause: new Error("WORKSPACE_QUARANTINED: fenced"),
        }),
      ),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    expect(toast.error).not.toHaveBeenCalled();
    // 解消できていないので conflict は残る。
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
  });

  it("ほかの error は従来どおり autoSave.failed の toast を出す", async () => {
    renderBanner(() => Promise.reject(new Error("boom")));
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toContain("boom");
  });
});
