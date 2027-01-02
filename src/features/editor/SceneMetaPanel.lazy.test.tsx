// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import * as beats from "./BeatsHeader";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";

afterEach(() => {
  cleanup();
  useUnplacedBeatsStore.getState().resetForProject();
  vi.doUnmock("./BeatsHeader");
  vi.resetModules();
});

it("最初の操作で開き、読込中の本文入力と開き直した先の場面を保つ", async () => {
  const { SceneMetaPanel } = await import("./SceneMetaPanel");
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const load = vi.fn(async () => {
    await pending;
    return beats;
  });
  vi.doMock("./BeatsHeader", load);
  function Workspace({ sceneId }: { sceneId: string }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(!open)}>詳細</button>
        <textarea aria-label="本文" />
        {open && (
          <SceneMetaPanel
            sceneId={sceneId}
            editor={null}
            setMentionPopup={vi.fn()}
          />
        )}
      </>
    );
  }
  const { container, rerender } = render(<Workspace sceneId="s1" />);
  const toggle = screen.getByRole("button", { name: "詳細" });
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  expect(container.querySelector("[data-panel-loading-skeleton]")).toBeTruthy();
  fireEvent.click(toggle);
  rerender(<Workspace sceneId="s2" />);
  fireEvent.click(toggle);
  const body = screen.getByRole("textbox", { name: "本文" });
  body.focus();
  fireEvent.change(body, { target: { value: "あ" } });
  release();
  const add = await screen.findByTestId("beats-add-button");
  expect(load).toHaveBeenCalledTimes(1);
  expect(body).toHaveValue("あ");
  expect(body).toHaveFocus();
  fireEvent.click(add);
  expect(useUnplacedBeatsStore.getState().getBeats("s2")).toHaveLength(1);
  expect(useUnplacedBeatsStore.getState().getBeats("s1")).toHaveLength(0);
});

it.each(["再試行", "開き直し"])("ビート欄の読込失敗後の%s", async (action) => {
  const { SceneMetaPanel } = await import("./SceneMetaPanel");
  vi.doMock("./BeatsHeader", () => {
    throw new Error("load failed");
  });
  const panel = (
    <SceneMetaPanel sceneId="s1" editor={null} setMentionPopup={vi.fn()} />
  );
  const { rerender } = render(panel);
  const retry = await screen.findByRole("button", { name: "再試行" });
  expect(screen.getByTestId("scene-meta-panel-close")).toBeEnabled();
  vi.doMock("./BeatsHeader", () => beats);
  if (action === "再試行") {
    fireEvent.click(retry);
  } else {
    rerender(null);
    rerender(panel);
  }
  expect(await screen.findByTestId("beats-add-button")).toBeEnabled();
});
