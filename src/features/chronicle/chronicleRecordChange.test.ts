import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import {
  buildChangeRows,
  readChronicleEventRecordComparison,
  type ChronicleEventRecordComparison,
} from "./chronicleRecordChange";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

const LOOKUP = {
  lanes: new Map([
    ["c1", "レーン一郎"],
    ["c2", "レーン二郎"],
  ]),
  scenes: new Map([["s1", "第一場"]]),
};

function comparison(
  overrides: Partial<ChronicleEventRecordComparison> = {},
): ChronicleEventRecordComparison {
  return {
    title: { status: "same", value: "題" },
    date: { status: "same", value: null },
    participantIds: { status: "same", value: [] },
    sceneIds: { status: "same", value: [] },
    ...overrides,
  };
}

describe("取り込み記録の比較から違いの行を作る", () => {
  it("4 項目とも同じなら行を作らない", () => {
    expect(buildChangeRows(comparison(), LOOKUP)).toEqual([]);
  });

  it("題が変わったら、取り込んだ時と今の題を行にする", () => {
    const rows = buildChangeRows(
      comparison({ title: { status: "changed", then: "旧題", now: "新題" } }),
      LOOKUP,
    );
    expect(rows).toEqual([
      { field: "title", kind: "changed", then: "旧題", now: "新題" },
    ]);
  });

  it("記録に当時の名前が無い題は、比べずに「当時の名前が無い」の行にする", () => {
    const rows = buildChangeRows(
      comparison({
        title: { status: "notComparable", reason: "noTitleInRecord" },
      }),
      LOOKUP,
    );
    expect(rows).toEqual([{ field: "title", kind: "noName" }]);
  });

  it("ほかの理由で比べられない項目は、その項目だけ行にし、ほかの違いは表示する", () => {
    const rows = buildChangeRows(
      comparison({
        title: { status: "notComparable", reason: "missingField" },
        sceneIds: { status: "changed", then: ["s1"], now: [] },
      }),
      LOOKUP,
    );
    expect(rows).toEqual([
      { field: "title", kind: "notEnough" },
      {
        field: "scenes",
        kind: "changed",
        then: { names: ["第一場"], unknown: 0 },
        now: { names: [], unknown: 0 },
      },
    ]);
  });

  it("参加者は現在の名前にし、今の名前で引けない番号は件数だけ出す", () => {
    const rows = buildChangeRows(
      comparison({
        participantIds: {
          status: "changed",
          then: ["c1", "c9"],
          now: ["c2"],
        },
      }),
      LOOKUP,
    );
    expect(rows).toEqual([
      {
        field: "participants",
        kind: "changed",
        then: { names: ["レーン一郎"], unknown: 1 },
        now: { names: ["レーン二郎"], unknown: 0 },
      },
    ]);
  });

  it("日時は、この欄では行にしない", () => {
    const rows = buildChangeRows(
      comparison({ date: { status: "changed", then: {}, now: {} } }),
      LOOKUP,
    );
    expect(rows).toEqual([]);
  });
});

describe("取り込み記録の読み取り", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it("projectId と eventId を渡し、取り込み記録が無い時は null を返す", async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    await expect(
      readChronicleEventRecordComparison("p1", "e1"),
    ).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledWith("chronicle_event_record_comparison", {
      projectId: "p1",
      eventId: "e1",
    });
  });

  it("形が合わない戻り値は投げる（呼び手は読めなかった扱いにする）", async () => {
    vi.mocked(invoke).mockResolvedValue({ title: "題" });
    await expect(
      readChronicleEventRecordComparison("p1", "e1"),
    ).rejects.toThrow("unexpected shape");
  });
});
