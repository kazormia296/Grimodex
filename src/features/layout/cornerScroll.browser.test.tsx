/**
 * カード（.gx-panel）の角丸がスクロールバーの端を切らないことの検査。
 * happy-dom は ::-webkit-scrollbar も弧も扱わないため実 Chromium で見る。
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import "@/index.css";

const root = document.documentElement;

function renderCard() {
  const { getByTestId } = render(
    <div className="app-shell">
      <div
        data-testid="card"
        className="gx-panel overflow-hidden"
        style={{ width: 200, height: 200 }}
      >
        <div
          data-testid="scroller"
          className="gx-corner-scroll h-full overflow-y-auto"
        >
          <div style={{ height: 800 }} />
        </div>
      </div>
    </div>,
  );
  return { card: getByTestId("card"), scroller: getByTestId("scroller") };
}

afterEach(() => {
  cleanup();
  root.removeAttribute("data-classic-scrollbars");
});

describe("gx-corner-scroll", () => {
  it("幅を取るスクロールバーの環境でだけ 10px のバーに描き直す", () => {
    const { scroller } = renderCard();
    expect(getComputedStyle(scroller).scrollbarWidth).toBe("thin");
    root.setAttribute("data-classic-scrollbars", "");
    expect(getComputedStyle(scroller).scrollbarWidth).toBe("auto");
    expect(getComputedStyle(scroller, "::-webkit-scrollbar").width).toBe(
      "10px",
    );
  });

  it("端の矢印がカードの内側の弧に収まる", () => {
    root.setAttribute("data-classic-scrollbars", "");
    const { card, scroller } = renderCard();
    const cardStyle = getComputedStyle(card);
    const r =
      parseFloat(cardStyle.borderBottomRightRadius) -
      parseFloat(cardStyle.borderRightWidth);
    const inset = parseFloat(
      getComputedStyle(scroller).getPropertyValue("--gx-scroll-corner-inset"),
    );
    expect(r).toBeGreaterThan(0);
    // 右下の角からの距離: 矢印の先端は (5, 3)、根元の外側の端は (2, 7)。
    for (const [x, y] of [
      [5, 3 + inset],
      [2, 7 + inset],
    ]) {
      const dy = Math.max(0, r - y);
      expect(Math.hypot(r - x, dy)).toBeLessThan(r);
    }
  });
});
