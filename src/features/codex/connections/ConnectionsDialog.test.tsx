// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { CodexEntry } from "../api";

const holder = vi.hoisted(() => ({
  entries: [] as CodexEntry[],
  types: [] as { slug: string; label: string }[],
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (selector: (s: typeof holder) => unknown) => selector(holder),
}));
import { ConnectionsDialog } from "./ConnectionsDialog";

function entry(
  id: string,
  name: string,
  projectId = "p",
  contextMode = "mentioned",
  type = "character",
) {
  return { id, name, projectId, contextMode, type } as CodexEntry;
}
const self = entry("self", "主人公");
const open = (onOpenChange = vi.fn()) =>
  render(<ConnectionsDialog entry={self} open onOpenChange={onOpenChange} />);

beforeEach(() => {
  holder.entries = [self];
  holder.types = [];
});

describe("相手の項目を選ぶ小窓", () => {
  it("部分一致した同じ作品の項目を 8 件まで出し、この項目と別の作品の項目は出さない", async () => {
    holder.entries = [
      self,
      ...Array.from({ length: 10 }, (_, i) =>
        entry(`e${i}`, `候補${String(i).padStart(2, "0")}`),
      ),
      entry("else", "候補別作品", "q"),
    ];
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "候補",
    );
    expect(
      screen
        .getAllByRole("button")
        .filter((button) => button.textContent?.includes("候補")),
    ).toHaveLength(8);
    expect(screen.queryByText("主人公")).toBeNull();
    expect(screen.queryByText("候補別作品")).toBeNull();
  });
  it("AI から除外の項目にも札を付けて選べる", async () => {
    const hidden = entry("hidden", "秘密", "p", "hidden");
    holder.entries = [self, hidden];
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "秘密",
    );
    const candidate = screen.getByRole("button", { name: /秘密/ });
    expect(within(candidate).getByText("（AI から除外）")).toBeTruthy();
    await user.click(candidate);
    expect(screen.getByText("相手の項目：秘密")).toBeTruthy();
  });
  it("一致なしと同じ項目の入力を言い分ける", async () => {
    const user = userEvent.setup();
    open();
    const input = screen.getByRole("textbox", { name: "相手の項目" });
    await user.type(input, "なし");
    expect(screen.getByRole("status").textContent).toBe(
      "一致する項目はありません。",
    );
    await user.clear(input);
    await user.type(input, "主人公");
    expect(screen.getByRole("status").textContent).toBe(
      "同じ項目は選べません。別の項目を選んでください。",
    );
  });
  it("選ぶと相手の項目を出し、選び直すで入力欄に戻る", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    const user = userEvent.setup();
    open();
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    expect(screen.getByText("相手の項目：ミナ")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "選び直す" }));
    expect(screen.getByRole("textbox", { name: "相手の項目" })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("textbox", { name: "相手の項目" }),
      ),
    );
  });
  it("閉じて開き直すと相手は未定に戻る", async () => {
    holder.entries = [self, entry("other", "ミナ")];
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const view = open(onOpenChange);
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    view.rerender(
      <ConnectionsDialog
        entry={self}
        open={false}
        onOpenChange={onOpenChange}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("相手の項目：ミナ")).toBeNull(),
    );
    view.rerender(
      <ConnectionsDialog entry={self} open onOpenChange={onOpenChange} />,
    );
    expect(screen.getByRole("textbox", { name: "相手の項目" })).toBeTruthy();
  });
});
