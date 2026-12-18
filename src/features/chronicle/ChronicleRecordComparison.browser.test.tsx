/**
 * 取り込んだ時との違いの欄を、実 Chromium の狭い幅で確かめる。
 * 項目は上下に並び、枠を越えず、重ならないことを見る。幾何は「収まる・重ならない」の関係だけを assert し、px は固定しない。
 * 2 つ目の試験は、詳細欄の幅の下限（280px。左端グリップの clamp の下限）を、詳細欄の枠の構造（グリップ・境界線・内側の余白）と同じクラスで作る。詳細欄の本体は載せない。
 * 3 つ目の試験は、英語の文面（英語の表示）で、狭い幅に収まるかを見る。
 */
import { describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { page } from "vitest/browser";
import i18next from "@/lib/i18n";
import { ChangeSinceView } from "./ChronicleRecordComparison";
import type { ChangeRow } from "./chronicleRecordChange";

// 空白の無い長い英字の連続。折り返しの点が無いので、折り返しの指定が無いと枠を越える。
const LONG_TOKEN =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOP";

const ROWS: ChangeRow[] = [
  {
    field: "title",
    kind: "changed",
    then: `旧題はとても長い名前で、枠の幅に収まるかどうかを見る ${LONG_TOKEN}`,
    now: "新題",
  },
  { field: "date", kind: "notCompared" },
  {
    field: "participants",
    kind: "changed",
    then: { names: ["レーン一郎", "レーン二郎"], unknown: 1 },
    now: { names: ["レーン二郎"], unknown: 2 },
  },
  { field: "scenes", kind: "notEnough" },
];

// 英語の文面。空白で折り返せる語と、折り返せない長い英字の両方を含める。
const EN_ROWS: ChangeRow[] = [
  {
    field: "title",
    kind: "changed",
    then: `An older title with several ordinary words and ${LONG_TOKEN}`,
    now: "A newer title",
  },
  { field: "date", kind: "notCompared" },
  {
    field: "participants",
    kind: "changed",
    then: { names: ["Lane Ichiro", "Lane Jiro"], unknown: 1 },
    now: { names: ["Lane Jiro"], unknown: 2 },
  },
  { field: "scenes", kind: "notEnough" },
];

function assertStackedWithin(section: HTMLElement) {
  const sectionRect = section.getBoundingClientRect();
  const items = Array.from(section.querySelectorAll("li")).map((item) =>
    item.getBoundingClientRect(),
  );
  expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
  for (const rect of items) {
    expect(rect.right).toBeLessThanOrEqual(sectionRect.right + 1);
    expect(rect.left).toBeGreaterThanOrEqual(sectionRect.left - 1);
  }
  for (let i = 1; i < items.length; i += 1) {
    expect(items[i].top).toBeGreaterThanOrEqual(items[i - 1].bottom - 1);
  }
}

describe("取り込んだ時との違いの欄（狭い幅）", () => {
  it("枠を越えず、項目が上下に重ならずに並ぶ", async () => {
    await page.viewport(320, 800);
    const { container } = render(
      <div data-testid="host" style={{ width: 260 }}>
        <ChangeSinceView rows={ROWS} />
      </div>,
    );
    try {
      const section = container.querySelector<HTMLElement>(
        "[data-testid=chronicle-change-since]",
      );
      if (!section) throw new Error("layout fixture is missing");
      assertStackedWithin(section);
    } finally {
      cleanup();
    }
  });

  it("詳細欄の幅の下限（280px）で、グリップ・境界線・内側の余白を含めても枠を越えず重ならない", async () => {
    await page.viewport(320, 800);
    const { container } = render(
      <div
        data-testid="host"
        className="flex shrink-0 flex-row border-l border-border"
        style={{ width: 280 }}
      >
        <div className="w-2 shrink-0" />
        <div className="min-h-0 min-w-0 flex-1 overflow-auto">
          <div className="flex flex-col gap-3 p-3.5">
            <ChangeSinceView rows={ROWS} />
          </div>
        </div>
      </div>,
    );
    try {
      const host = container.querySelector<HTMLElement>("[data-testid=host]");
      const section = container.querySelector<HTMLElement>(
        "[data-testid=chronicle-change-since]",
      );
      if (!host || !section) throw new Error("layout fixture is missing");
      // 内側の余白とグリップの分だけ、欄は枠より狭いはず（構造が効いていることの確認）。
      expect(section.getBoundingClientRect().width).toBeLessThan(
        host.getBoundingClientRect().width,
      );
      assertStackedWithin(section);
    } finally {
      cleanup();
    }
  });

  it("英語の文面でも、枠を越えず項目が上下に重ならずに並ぶ", async () => {
    const previousLanguage = i18next.language;
    await i18next.changeLanguage("en");
    await page.viewport(320, 800);
    const { container } = render(
      <div data-testid="host" style={{ width: 260 }}>
        <ChangeSinceView rows={EN_ROWS} />
      </div>,
    );
    try {
      const section = container.querySelector<HTMLElement>(
        "[data-testid=chronicle-change-since]",
      );
      if (!section) throw new Error("layout fixture is missing");
      assertStackedWithin(section);
    } finally {
      cleanup();
      await i18next.changeLanguage(previousLanguage);
    }
  });
});
