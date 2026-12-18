/**
 * 取り込んだ時との違いの欄を、実 Chromium の狭い幅で確かめる。
 * 項目は上下に並び、枠を越えず、重ならないことを見る。幾何は「収まる・重ならない」の関係だけを assert し、px は固定しない。
 * 2 つ目の試験は、詳細欄の幅の下限（280px。左端グリップの clamp の下限）を、詳細欄と同じ構造（グリップ・境界線・内側の余白）で作る。
 */
import { describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { page } from "vitest/browser";
import { ChangeSinceView } from "./ChronicleRecordComparison";
import type { ChangeRow } from "./chronicleRecordChange";

const ROWS: ChangeRow[] = [
  {
    field: "title",
    kind: "changed",
    then: "旧題はとても長い名前で、枠の幅に収まるかどうかを見るための文字列",
    now: "新題",
  },
  { field: "date", kind: "notCompared" },
  {
    field: "participants",
    kind: "changed",
    then: { names: ["レーン一郎", "レーン二郎"], unknown: 1 },
    now: { names: ["レーン二郎"], unknown: 0 },
  },
  { field: "scenes", kind: "notEnough" },
];

function assertStackedWithin(section: HTMLElement, host: HTMLElement) {
  const hostRect = host.getBoundingClientRect();
  const sectionRect = section.getBoundingClientRect();
  const rects = Array.from(section.querySelectorAll("li")).map((item) =>
    item.getBoundingClientRect(),
  );
  console.info(
    `CHANGE_SINCE host=${hostRect.width.toFixed(1)} section=${sectionRect.width.toFixed(1)} items=${rects.map((r) => r.height.toFixed(1)).join(",")}`,
  );
  expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
  for (const rect of rects) {
    expect(rect.right).toBeLessThanOrEqual(sectionRect.right + 1);
    expect(rect.left).toBeGreaterThanOrEqual(sectionRect.left - 1);
  }
  for (let i = 1; i < rects.length; i += 1) {
    expect(rects[i].top).toBeGreaterThanOrEqual(rects[i - 1].bottom - 1);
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
      const host = container.querySelector<HTMLElement>("[data-testid=host]");
      const section = container.querySelector<HTMLElement>(
        "[data-testid=chronicle-change-since]",
      );
      if (!host || !section) throw new Error("layout fixture is missing");
      assertStackedWithin(section, host);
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
      assertStackedWithin(section, host);
    } finally {
      cleanup();
    }
  });
});
