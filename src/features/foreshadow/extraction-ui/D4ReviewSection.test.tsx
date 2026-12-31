// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { changeUiLanguage } from "@/lib/i18n";
import {
  buildDroppedItemRows,
  buildForeshadowDroppedItemRows,
} from "@/application/narrative-extraction/d4DroppedItemRows";
import { D4ReviewSection } from "./D4ReviewSection";

const empty = {
  runId: null,
  proposals: [],
  unreadable: [],
  dropped: [],
  sceneNames: new Map<string, string>(),
};
afterEach(async () => {
  vi.unstubAllGlobals();
  await changeUiLanguage("ja");
});

it("0 件なら欄も帯も出さない", () => {
  expect(
    render(<D4ReviewSection view={empty} onDiscard={vi.fn()} />).container,
  ).toBeEmptyDOMElement();
});

it.each([
  [
    "ja",
    "読めなかった提案 1 件",
    "取り込めなかった項目 3 件",
    "もう一度見直すと取り込める場合があります。",
    "引用が本文と一致しません",
    "根拠が複数の場面にまたがっています",
    "この提案を破棄",
  ],
  [
    "en",
    "Unreadable proposals: 1",
    "Items not imported: 3",
    "Running the review again may import them.",
    "The quote does not match the scene text",
    "The evidence spans more than one scene",
    "Discard this proposal",
  ],
])(
  "%s で二つの帯、伏線とプロットの理由、確認後だけ破棄",
  async (lng, unreadable, dropped, hint, quote, mixed, discard) => {
    await changeUiLanguage(lng);
    const onDiscard = vi.fn();
    const confirm = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    const view = {
      ...empty,
      runId: "d4",
      unreadable: [{ proposalId: "p", code: "NEX_D4_UNREADABLE_PAYLOAD" }],
      dropped: [
        ...buildForeshadowDroppedItemRows(
          [
            { index: 10, reason: "invalid-quote", sceneId: "rain" },
            { index: 0, reason: "mixed-scene" },
          ],
          (id) => (id === "rain" ? "駅" : null),
        ),
        ...buildDroppedItemRows(
          [
            {
              documentRef: "D1",
              index: 0,
              reason: "empty-refs",
              ref: "x",
              phaseType: "turn",
            },
          ],
          () => "港",
        ),
      ],
    };
    render(<D4ReviewSection view={view} onDiscard={onDiscard} />);
    for (const text of [unreadable, dropped, hint, mixed])
      expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByText(`駅 ${quote}`)).toBeVisible();
    expect(screen.getByText(mixed).closest("li")?.textContent).toBe(mixed);
    expect(screen.getByText(/港/u)).toBeVisible();
    const button = screen.getByRole("button", { name: discard });
    fireEvent.click(button);
    expect(onDiscard).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(onDiscard).toHaveBeenCalledWith("p");
  },
);

it.each([
  [
    "invalid-candidate",
    "AI の返事の形が読めませんでした",
    "The AI's reply could not be read",
  ],
  [
    "unknown-existing-foreshadow",
    "結び付け先の伏線が見つかりません",
    "The foreshadow it refers to was not found",
  ],
  [
    "candidate-without-setup-or-payoff",
    "仕込みの場面も回収の場面もありません",
    "It has neither a setup nor a payoff scene",
  ],
  [
    "placeholder-evidence",
    "根拠が本文の文ではなく、仮の言葉になっています",
    "The evidence is a placeholder, not text from the scene",
  ],
  [
    "unknown-source",
    "どの場面のことか分かりません",
    "The scene it refers to could not be identified",
  ],
  [
    "no-evidence",
    "根拠になる文がありません",
    "There is no supporting sentence",
  ],
  [
    "invalid-link",
    "既存の伏線への結び付け方が正しくありません",
    "The link to the existing foreshadow is not valid",
  ],
] as const)(
  "取り込めなかった伏線の理由 %s を日英で表示する",
  async (reason, ja, en) => {
    const dropped = buildForeshadowDroppedItemRows(
      [{ index: 0, reason }],
      () => null,
    );
    for (const [lng, text] of [
      ["ja", ja],
      ["en", en],
    ]) {
      await changeUiLanguage(lng);
      const { unmount } = render(
        <D4ReviewSection view={{ ...empty, dropped }} onDiscard={vi.fn()} />,
      );
      expect(screen.getByRole("listitem").textContent).toBe(text);
      unmount();
    }
  },
);
