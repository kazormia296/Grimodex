import { describe, expect, it } from "vitest";
import type { ChatFigure } from "@/../electron/shared/chatFigure";
import { matchRegisteredRelations } from "./matchRegisteredRelations";

const relation = {
  fromCodexId: "1",
  toCodexId: "2",
  directionality: "directed",
  relationType: "mentor",
  label: "師匠",
  inverseLabel: "弟子",
};
const edge = {
  from: "a",
  to: "b",
  label: "師匠",
  direction: "forward",
} as const;
const reverse = { ...edge, from: "b", to: "a" };
const figure: ChatFigure = {
  version: 1,
  kind: "relation",
  title: "関係",
  nodes: ["1", "2", "3", null].map((codexId, i) => ({
    key: "abcd"[i],
    name: "同名",
    codexId,
  })),
  edges: [edge],
  note: null,
};

describe("matchRegisteredRelations", () => {
  it("線の順に両端の番号とラベルを照合し、番号のない項目は一致させない", () => {
    const edges = [
      { ...edge, from: "c" },
      edge,
      { ...edge, to: "c" },
      { ...edge, from: "d" },
      { ...edge, to: "d" },
      { ...edge, label: "mentor" },
    ];
    expect(
      matchRegisteredRelations({ ...figure, edges }, [
        { ...relation, label: "別" },
        relation,
      ]),
    ).toEqual([false, true, false, false, false, false]);
    expect(matchRegisteredRelations(figure, [])).toEqual([false]);
  });

  it("有向なら順方向だけ表のラベル、逆方向だけ裏のラベルを使う", () => {
    const edges = [
      edge,
      reverse,
      { ...reverse, label: " 弟子 " },
      { ...edge, label: "弟子" },
      { ...edge, direction: "none" } as const,
    ];
    expect(matchRegisteredRelations({ ...figure, edges }, [relation])).toEqual([
      true,
      false,
      true,
      false,
      false,
    ]);
    expect(
      matchRegisteredRelations({ ...figure, edges }, [
        { ...relation, inverseLabel: null },
      ]),
    ).toEqual([true, false, false, false, false]);
  });

  it("対称なら順序や矢印によらず表と裏のどちらのラベルでも一致する", () => {
    const edges = [
      edge,
      reverse,
      { ...reverse, direction: "none" } as const,
      { ...reverse, label: " 弟子 " },
      { ...edge, label: "弟子", direction: "none" } as const,
      { ...edge, label: "別" },
    ];
    const symmetric = { ...relation, directionality: "symmetric" };
    expect(matchRegisteredRelations({ ...figure, edges }, [symmetric])).toEqual(
      [true, true, true, true, true, false],
    );
    expect(
      matchRegisteredRelations({ ...figure, edges }, [
        { ...symmetric, inverseLabel: null },
      ]),
    ).toEqual([true, true, true, false, false, false]);
  });

  it("両方の表記を NFC・空白で正規化する", () => {
    const edges = [
      { ...edge, label: " が  く" },
      { ...reverse, label: "は\u3099  く " },
    ];
    expect(
      matchRegisteredRelations({ ...figure, edges }, [
        { ...relation, label: "か\u3099　く  ", inverseLabel: " ば く" },
      ]),
    ).toEqual([true, true]);
  });

  it.each([null, "", "  "])(
    "表のラベル %j がなければ relationType を使う",
    (label) => {
      expect(
        matchRegisteredRelations(figure, [
          { ...relation, label, relationType: " 師匠 " },
        ]),
      ).toEqual([true]);
    },
  );
});
