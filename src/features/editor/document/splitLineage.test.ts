import { describe, expect, it } from "vitest";
import {
  createSplitLineage,
  isLineageWithin,
  isOlderMirror,
  mayUnsavedApplyMirror,
  peerSaveStep,
} from "./splitLineage";

describe("isLineageWithin", () => {
  it("全 actor で回数が相手以下なら含まれる。空の表はどれにも含まれる", () => {
    expect(isLineageWithin({}, {})).toBe(true);
    expect(isLineageWithin({}, { a: 1 })).toBe(true);
    expect(isLineageWithin({ a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(isLineageWithin({ a: 2 }, { a: 1 })).toBe(false);
    expect(isLineageWithin({ b: 1 }, { a: 1 })).toBe(false);
  });
});

describe("peerSaveStep", () => {
  const base = { baseVersion: 3, ownVersion: 3 };

  it("保存した本文が自分に含まれれば、本文に触れず版を進める", () => {
    for (const unsaved of [true, false]) {
      expect(
        peerSaveStep({ ...base, mine: { a: 2 }, saved: { a: 1 }, unsaved }),
      ).toBe("advance");
    }
  });

  it("自分の本文が保存した本文に含まれれば、保存済みでも保存した本文を当てる", () => {
    const input = { ...base, mine: { a: 1 }, saved: { a: 1, b: 1 } };
    expect(peerSaveStep({ ...input, unsaved: true })).toBe("adopt");
    expect(peerSaveStep({ ...input, unsaved: false })).toBe("adopt");
  });

  it("どちらも含まなければ、未保存の自分は無視する", () => {
    expect(
      peerSaveStep({
        ...base,
        mine: { a: 1 },
        saved: { b: 1 },
        unsaved: true,
      }),
    ).toBe("ignore");
  });

  it("保存の前の版が自分の版でなければ、回数表を使わない", () => {
    const input = { mine: { a: 1 }, saved: { a: 1 }, ownVersion: 3 };
    expect(peerSaveStep({ ...input, baseVersion: 2, unsaved: true })).toBe(
      "ignore",
    );
    expect(peerSaveStep({ ...input, baseVersion: 2, unsaved: false })).toBe(
      "clean",
    );
  });

  it("回数表の無い通知や tree でない受け手は、今までの経路", () => {
    const rest = { ...base, unsaved: true };
    expect(peerSaveStep({ ...rest, mine: {}, saved: undefined })).toBe(
      "ignore",
    );
    expect(peerSaveStep({ ...rest, mine: undefined, saved: {} })).toBe(
      "ignore",
    );
  });
});

describe("mayUnsavedApplyMirror", () => {
  const ok = {
    mine: { a: 1 },
    sent: { a: 1, b: 1 },
    senderVersion: 2,
    ownVersion: 2,
  };

  it("同じ版で自分を含む写しだけ当てる", () => {
    expect(mayUnsavedApplyMirror(ok)).toBe(true);
    expect(mayUnsavedApplyMirror({ ...ok, sent: { b: 1 } })).toBe(false);
    expect(mayUnsavedApplyMirror({ ...ok, sent: undefined })).toBe(false);
    expect(mayUnsavedApplyMirror({ ...ok, mine: undefined })).toBe(false);
    expect(mayUnsavedApplyMirror({ ...ok, senderVersion: 3 })).toBe(false);
    expect(mayUnsavedApplyMirror({ ...ok, senderVersion: 1 })).toBe(false);
    expect(
      mayUnsavedApplyMirror({
        ...ok,
        senderVersion: undefined,
        ownVersion: undefined,
      }),
    ).toBe(false);
  });
});

describe("isOlderMirror", () => {
  const older = {
    mine: { a: 2, b: 1 },
    sent: { a: 1 },
    senderVersion: 2,
    ownVersion: 2,
  };

  it("同じ版で自分の本文の一部しか持たない写しだけを古いとする", () => {
    expect(isOlderMirror(older)).toBe(true);
    expect(isOlderMirror({ ...older, sent: older.mine })).toBe(false);
    expect(isOlderMirror({ ...older, sent: { a: 3 } })).toBe(false);
    expect(isOlderMirror({ ...older, senderVersion: 3 })).toBe(false);
    expect(isOlderMirror({ ...older, sent: undefined })).toBe(false);
    expect(isOlderMirror({ ...older, mine: undefined })).toBe(false);
  });
});

describe("createSplitLineage", () => {
  it("読込み直後は空で、変更を数え、読み直すたびに新しい actor を使う", () => {
    const lineage = createSplitLineage("pane:1");
    expect(lineage.current()).toBeUndefined();
    lineage.load("tree");
    expect(lineage.current()).toEqual({});
    lineage.edited();
    lineage.edited();
    const first = lineage.current()!;
    expect(Object.values(first)).toEqual([2]);

    lineage.reset();
    expect(lineage.current()).toBeUndefined();
    lineage.load("tree");
    lineage.edited();
    expect(Object.keys(lineage.current()!)).not.toEqual(Object.keys(first));
  });

  it("本文を自分で変えた印は、保存済みになるか読み直すと戻る。当てた本文では立たない", () => {
    const lineage = createSplitLineage("pane:1");
    lineage.load("tree");
    lineage.adopt({ other: 1 });
    expect(lineage.bodyEdited()).toBe(false);
    lineage.edited();
    expect(lineage.bodyEdited()).toBe(true);
    lineage.adopt({ other: 2 });
    expect(lineage.bodyEdited()).toBe(true);
    lineage.markSaved();
    expect(lineage.bodyEdited()).toBe(false);
    lineage.edited();
    lineage.load("tree");
    expect(lineage.bodyEdited()).toBe(false);
    lineage.edited();
    lineage.reset();
    expect(lineage.bodyEdited()).toBe(false);
  });

  it("回数表の無い本文を当てると、他と共有しない新しい印になる", () => {
    const a = createSplitLineage("a");
    const b = createSplitLineage("b");
    a.load("tree");
    b.load("tree");
    a.adopt(undefined);
    b.adopt(undefined);
    expect(isLineageWithin(a.current()!, b.current()!)).toBe(false);
    expect(isLineageWithin(b.current()!, a.current()!)).toBe(false);
  });

  it("相手の回数表を引き継いだ時だけ、相手の変更があったと答える", () => {
    const lineage = createSplitLineage("pane:1");
    lineage.load("tree");
    lineage.edited();
    const mine = lineage.current()!;
    expect(lineage.adopt(mine)).toBe(false);
    expect(lineage.adopt({ ...mine, peer: 1 })).toBe(true);
    expect(lineage.adopt(mine)).toBe(false);
    expect(lineage.adopt(undefined)).toBe(false);
  });

  it("tree でない文書では回数表を持たない", () => {
    const lineage = createSplitLineage("pane:1");
    for (const kind of ["codex", "snippet", "chronicle-event"] as const) {
      lineage.load(kind);
      lineage.edited();
      expect(lineage.adopt({ a: 1 })).toBe(false);
      expect(lineage.current()).toBeUndefined();
    }
  });

  it("失敗した保存は 1 回だけ取り出し、成功で消える", () => {
    const lineage = createSplitLineage("pane:1");
    lineage.noteSaveResult(false);
    expect(lineage.takeSaveFailed()).toBe(true);
    expect(lineage.takeSaveFailed()).toBe(false);
    lineage.noteSaveResult(false);
    lineage.noteSaveResult(true);
    expect(lineage.takeSaveFailed()).toBe(false);
  });
});
