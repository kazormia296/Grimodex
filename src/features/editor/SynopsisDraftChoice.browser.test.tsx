/**
 * 保存できていないあらすじを選ぶ画面を、実 Chromium で確かめる。
 *
 * グリッドの欄は閉じている時の行数を 2 行に限る。開いている時は、選ぶ画面と打つ欄が
 * その上限で切れないこと、続けて押したボタンが次の文まで選ばないことを測る。
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { useTreeStore } from "@/features/tree/treeStore";
import i18next from "@/lib/i18n";
import { collectQuiescenceProviderRecovery } from "@/lib/quiescenceProviders";
import { InlineSynopsisEditor } from "./InlineSynopsisEditor";
import {
  _resetPendingSynopsisSavesForTests,
  flushPendingSynopsisSaves,
  schedulePendingSynopsisSave,
  settleAndHoldClosedSynopses,
  synopsisSaveKey,
} from "./pendingSynopsisSaves";

const LONG = "船に乗って、霧の中を島まで渡る。".repeat(4);
const names = {
  ja: {
    use: "保存できていないあらすじを使う",
    keepSaved: "保存済みのあらすじのままにする",
  },
  en: { use: "Use unsaved synopsis", keepSaved: "Keep saved synopsis" },
} as const;
const updateSynopsis = useTreeStore.getState().updateSynopsis;
const writes: string[] = [];

/** 閉じた欄で打った文が、保存できないまま残る。 */
async function leaveUnsaved(value: string) {
  schedulePendingSynopsisSave({
    key: synopsisSaveKey("f1"),
    owner: Symbol("閉じた欄"),
    value,
    persist: async () => {
      throw new Error("disk");
    },
    isOpen: () => false,
    base: "打つ前",
  });
  await flushPendingSynopsisSaves().catch(() => {});
  await settleAndHoldClosedSynopses("f1");
}

async function openField(width: number, language: keyof typeof names) {
  await i18next.changeLanguage(language);
  render(
    <div style={{ width }}>
      <InlineSynopsisEditor
        nodeId="f1"
        synopsis="今の値"
        className="line-clamp-2 cursor-text rounded text-[11px] leading-snug"
        rows={3}
        triggerOn="doubleClick"
      />
    </div>,
  );
  await userEvent.dblClick(screen.getByText("今の値"));
  return {
    use: await screen.findByRole("button", { name: names[language].use }),
    keepSaved: await screen.findByRole("button", {
      name: names[language].keepSaved,
    }),
    field: screen.getByRole("textbox"),
  };
}
const kept = () =>
  collectQuiescenceProviderRecovery().map(
    (item) => (item as { value?: string }).value,
  );

beforeEach(() => {
  _resetPendingSynopsisSavesForTests();
  writes.length = 0;
  useTreeStore.setState({
    updateSynopsis: async (_id, text) => {
      writes.push(text);
    },
  });
});
afterEach(async () => {
  cleanup();
  _resetPendingSynopsisSavesForTests();
  useTreeStore.setState({ updateSynopsis });
  await i18next.changeLanguage("ja");
});

describe("保存できていないあらすじを選ぶ画面", () => {
  it.each([
    [320, "ja"],
    [224, "ja"],
    [320, "en"],
    [224, "en"],
  ] as const)(
    "幅 %i・%s で、ボタンと打つ欄が切れない",
    async (width, language) => {
      await leaveUnsaved(LONG);
      const { use, keepSaved, field } = await openField(width, language);
      const outer = field.parentElement!.getBoundingClientRect();
      for (const element of [use, keepSaved, field]) {
        const box = element.getBoundingClientRect();
        expect(box.height).toBeGreaterThan(10);
        expect(box.left).toBeGreaterThanOrEqual(outer.left);
        expect(box.right).toBeLessThanOrEqual(outer.right + 0.5);
        expect(box.bottom).toBeLessThanOrEqual(outer.bottom + 0.5);
        expect(element.scrollWidth).toBeLessThanOrEqual(
          element.clientWidth + 1,
        );
        expect(
          document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          ),
        ).toBe(element);
      }
    },
  );

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ] as const)(
    "親がキーを止めている表示の中でも、%s で保存できていない文を選べる",
    async (_name, key) => {
      await leaveUnsaved("一つ目");
      await i18next.changeLanguage("ja");
      render(
        <div
          onKeyDown={(event) => {
            event.preventDefault();
          }}
        >
          <InlineSynopsisEditor
            nodeId="f1"
            synopsis="今の値"
            className="line-clamp-2 cursor-text rounded text-[11px] leading-snug"
            rows={3}
            triggerOn="doubleClick"
          />
        </div>,
      );
      await userEvent.dblClick(screen.getByText("今の値"));
      const use = await screen.findByRole("button", { name: names.ja.use });
      use.focus();
      await userEvent.keyboard(key);
      await expect.poll(() => writes).toEqual(["一つ目"]);
    },
  );

  it("続けて 2 回押しても、次の文は選ばない", async () => {
    await leaveUnsaved("一つ目");
    await leaveUnsaved("二つ目");
    const { keepSaved } = await openField(320, "ja");
    await userEvent.dblClick(keepSaved);
    await expect.element(screen.getByText("「一つ目」")).toBeVisible();
    expect(kept()).toEqual(["一つ目"]);
  });

  it("選ぶ画面の Escape を、親の画面の操作へ届けない", async () => {
    await leaveUnsaved("一つ目");
    await i18next.changeLanguage("ja");
    const parentKeys = vi.fn();
    render(
      <div onKeyDown={(event) => parentKeys(event.key)}>
        <InlineSynopsisEditor
          nodeId="f1"
          synopsis="今の値"
          className="line-clamp-2 cursor-text rounded text-[11px] leading-snug"
          rows={3}
          triggerOn="doubleClick"
        />
      </div>,
    );
    await userEvent.dblClick(screen.getByText("今の値"));
    const use = await screen.findByRole("button", { name: names.ja.use });
    use.focus();
    await userEvent.keyboard("{Escape}");
    expect(parentKeys).not.toHaveBeenCalledWith("Escape");
    expect(writes).toEqual([]);
  });

  it("Enter を押し続けても、次の文を選ばず、欄を閉じない", async () => {
    await leaveUnsaved("一つ目");
    await leaveUnsaved("二つ目");
    const { use } = await openField(320, "ja");
    use.focus();
    await userEvent.keyboard("{Enter>4/}");
    await expect.element(screen.getByText("「一つ目」")).toBeVisible();
    const field = screen.getByRole("textbox");
    expect(document.activeElement).toBe(field);
    expect(field).toHaveValue("二つ目");
    expect(writes).toEqual(["二つ目"]);
    expect(kept()).toEqual(["一つ目"]);
  });
});
