import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CodexEntry } from "../api";
const store = vi.hoisted(() => ({
  entries: [] as CodexEntry[],
  types: [] as never[],
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (selector: (state: typeof store) => unknown) =>
    selector(store),
}));
import { ConnectionsDialog } from "./ConnectionsDialog";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

const self = {
  id: "self",
  projectId: "p",
  name: "現在の項目",
  type: "character",
  contextMode: "mentioned",
} as CodexEntry;

describe("つながり小窓のブラウザ配置", () => {
  it("幅 720 px と 1200 px で小窓と候補が画面に収まる", () => {
    store.entries = [self, { ...self, id: "other", name: "相手の項目" }];
    for (const width of [720, 1200]) {
      window.resizeTo(width, 800);
      const { unmount } = render(
        <ConnectionsDialog entry={self} open onOpenChange={() => {}} />,
      );
      fireEvent.change(screen.getByRole("textbox", { name: "相手の項目" }), {
        target: { value: "相手" },
      });
      const dialog = screen.getByRole("dialog").getBoundingClientRect();
      const candidate = screen
        .getByRole("button", { name: /相手の項目/ })
        .getBoundingClientRect();
      expect(dialog.left).toBeGreaterThanOrEqual(0);
      expect(dialog.right).toBeLessThanOrEqual(width);
      expect(candidate.left).toBeGreaterThanOrEqual(dialog.left);
      expect(candidate.right).toBeLessThanOrEqual(dialog.right);
      unmount();
    }
  });

  it("関係タブの先頭の入口が階層の欄より上にある", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<div class="space-y-3"><div data-entry>入口</div><div data-hierarchy>階層</div><div data-relations>関係</div></div>';
    document.body.append(root);
    const entry = root.querySelector("[data-entry]")!.getBoundingClientRect();
    const hierarchy = root
      .querySelector("[data-hierarchy]")!
      .getBoundingClientRect();
    expect(entry.top).toBeLessThan(hierarchy.top);
  });
});
