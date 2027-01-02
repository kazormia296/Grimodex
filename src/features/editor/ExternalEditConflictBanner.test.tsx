// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/features/editor/inlineAi/pendingGuard", () => ({
  guardInlineAiPending: () => false,
}));

import { toast } from "sonner";
import { ExternalEditConflictBanner } from "./ExternalEditConflictBanner";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  holdConflict,
  setUnseenWriteDelivery,
} from "@/features/concurrency/keepConflictHold";

const { default: i18n } = await import("@/lib/i18n");

describe("ExternalEditConflictBanner の競合の説明", () => {
  const documentKey = {
    kind: "tree",
    id: "node-1",
    storage: "database",
  } as const;
  const external = {
    documentKey,
    sceneId: documentKey.id,
    domain: "tree",
    opType: "update",
    entityId: documentKey.id,
  };
  const retired = { ...external, opType: "scene.retired-save" };
  const { pushConflict, shiftConflict, clear } =
    useExternalWriteStore.getState();

  afterEach(async () => {
    await act(async () => {
      clear();
      await i18n.changeLanguage("ja");
    });
  });

  function show(conflict: typeof external, isScene?: boolean) {
    pushConflict(conflict);
    render(
      <ExternalEditConflictBanner
        nodeId={documentKey.id}
        documentKey={documentKey}
        isScene={isScene}
      />,
    );
  }

  it.each([
    [
      "ja",
      "この場面の本文か未配置ビートが、ほかの場所（別の AI セッション、MCP、ほかの画面）で変更されました。再読み込みすると、本文と未配置ビートの保存していない編集は失われます。編集中の内容を保持すると、保存するときにこの変更を上書きすることがあります。",
    ],
    [
      "en",
      "The body or an unplaced beat of this scene was changed elsewhere (another AI session, MCP, or another view). Reloading discards your unsaved edits to the body and unplaced beats. Keeping your edits may overwrite this change when they are saved.",
    ],
  ])("場面では本文と未配置ビートの文を出す (%s)", async (language, body) => {
    await i18n.changeLanguage(language);
    show(external, true);
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(screen.queryByText(i18n.t("externalWrite.conflictBody"))).toBeNull();
  });

  it("場面でも、前の画面の保存が通った時の文は変えない", () => {
    show(retired, true);
    expect(
      screen.getByText(i18n.t("externalWrite.retiredSaveBody")),
    ).toBeInTheDocument();
  });

  it.each([
    [
      "ja",
      "前の画面で保存できていなかった変更が、いま保存されました。再読み込みすると、この内容の保存していない編集は失われます。編集中の内容を保持すると、保存するときにその変更を上書きすることがあります。",
    ],
    [
      "en",
      "Changes that couldn't be saved earlier from a previous view have now been saved. Reloading discards your unsaved edits to this content. Keeping your edits may overwrite those changes when they are saved.",
    ],
  ])("前の画面の保存が通ったことを示す (%s)", async (language, body) => {
    await i18n.changeLanguage(language);
    show(retired);
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(screen.queryByText(i18n.t("externalWrite.conflictBody"))).toBeNull();
  });

  it("後から来た外部の競合に同じ位置で差し替え、解消すると帯が消える", () => {
    show(retired);
    const other = {
      ...external,
      documentKey: { ...documentKey, id: "node-2" },
      sceneId: "node-2",
      entityId: "node-2",
    };
    act(() => {
      pushConflict(other);
      pushConflict(external);
    });
    expect(
      screen.getByText(i18n.t("externalWrite.conflictBody")),
    ).toBeInTheDocument();
    expect(useExternalWriteStore.getState().conflicts).toEqual([
      external,
      other,
    ]);
    act(() => shiftConflict(documentKey));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(useExternalWriteStore.getState().conflicts).toEqual([other]);
  });

  it("外部の競合の後に前の画面の保存が通っても従来の説明を保つ", () => {
    show(external);
    const body = i18n.t("externalWrite.conflictBody");
    expect(screen.getByText(body)).toBeInTheDocument();
    act(() => pushConflict(retired));
    expect(screen.getByText(body)).toBeInTheDocument();
    expect(useExternalWriteStore.getState().conflicts).toEqual([external]);
  });
});

function renderBanner(onKeepMine: () => Promise<void | false>) {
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

describe("ExternalEditConflictBanner の失敗 toast", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useExternalWriteStore.getState().clear();
  });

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

  it("保持が false を返すと帯を残し、ボタンをまた押せる", async () => {
    renderBanner(() => Promise.resolve(false));
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();
  });
});

describe("ExternalEditConflictBanner の保持の途中の知らせ", () => {
  const documentKey = { kind: "snippet", id: "snippet-1" } as const;
  const push = (opType = "snippet.update") =>
    useExternalWriteStore.getState().pushConflict({
      documentKey,
      sceneId: documentKey.id,
      domain: "snippet",
      opType,
      entityId: documentKey.id,
    });
  const body = () => i18n.t("externalWrite.conflictBody");
  const keep = async () => {
    const held = holdConflict(documentKey);
    await Promise.resolve();
    await held.confirmRead();
  };
  function show(opType?: string, keepMine: () => Promise<void> = keep) {
    act(() => push(opType));
    render(
      <ExternalEditConflictBanner
        nodeId={documentKey.id}
        documentKey={documentKey}
        onKeepMine={keepMine}
        onReload={keep}
      />,
    );
    return screen.getByRole("alert");
  }
  const press = (testId = "external-edit-keep") =>
    act(async () => {
      fireEvent.click(screen.getByTestId(testId));
    });

  beforeEach(() => {
    vi.clearAllMocks();
    useExternalWriteStore.getState().clear();
  });
  afterEach(() => setUnseenWriteDelivery(null));

  it("2 件目で取りやめたら帯と同じ文を 1 回だけ知らせ、帯は作り直さず、もう一度押せる", async () => {
    const alert = show();
    setUnseenWriteDelivery(() => async () => {
      push();
      push();
    });
    await press();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(body(), {
      id: "keep-interrupted:snippet:snippet-1",
    });
    expect(screen.getByRole("alert")).toBe(alert);
    expect(alert).toHaveTextContent(body());
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();

    setUnseenWriteDelivery(() => async () => {});
    await press();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("場面では、取りやめた時の知らせも場面の帯と同じ文にする", async () => {
    act(() => push());
    render(
      <ExternalEditConflictBanner
        nodeId={documentKey.id}
        documentKey={documentKey}
        isScene
        onKeepMine={keep}
      />,
    );
    setUnseenWriteDelivery(() => async () => push());
    await press();
    const text = i18n.t("externalWrite.sceneConflictBody");
    expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(toast.error).toHaveBeenCalledWith(text, {
      id: "keep-interrupted:snippet:snippet-1",
    });
  });

  it.each(["feed の停止", "作品の切替"])(
    "%sで取りやめた時は知らせず、帯を残す",
    async (cause) => {
      show();
      setUnseenWriteDelivery(() => async () => {
        throw new AlreadyNotifiedSaveError("The external write feed changed");
      });
      const pressed = press();
      if (cause === "feed の停止") setUnseenWriteDelivery(null);
      await pressed;
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toBeInTheDocument();
    },
  );

  it("2 件目で帯の文が替わる時は、帯だけで知らせる", async () => {
    const alert = show("scene.retired-save");
    expect(alert).not.toHaveTextContent(body());
    setUnseenWriteDelivery(() => async () => push());
    await press();
    expect(alert).toHaveTextContent(body());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("保持の後に 2 件目が届いて外せなければ、帯と同じ文を 1 回だけ知らせ、帯は残し、もう一度押せる", async () => {
    let later = true;
    const alert = show(undefined, async () => {
      const held = holdConflict(documentKey);
      await Promise.resolve();
      await held.confirmRead();
      if (later) push();
    });
    await press();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(body(), {
      id: "keep-interrupted:snippet:snippet-1",
    });
    expect(screen.getByRole("alert")).toBe(alert);
    expect(alert).toHaveTextContent(body());
    expect(screen.getByTestId("external-edit-keep")).toBeEnabled();

    later = false;
    await press();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("保持の後に届いた 2 件目で帯の文が替わる時は、帯だけで知らせる", async () => {
    const alert = show("scene.retired-save", async () => {
      await Promise.resolve();
      push();
    });
    expect(alert).not.toHaveTextContent(body());
    await press();
    expect(alert).toHaveTextContent(body());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("再読み込みの失敗では知らせない", async () => {
    show();
    setUnseenWriteDelivery(() => async () => push());
    await press("external-edit-reload");
    expect(toast.error).not.toHaveBeenCalled();
  });
});
