import { describe, expect, it } from "vitest";
import {
  aiCreateReplayVersions,
  aiUpdateReplayVersions,
  stopHistoryLinking,
} from "./historyVersionLink";

// AI の更新の段: 書く前の版 2、書いた版 3。
const step = { before: 2, after: 3 };

describe("aiUpdateReplayVersions", () => {
  it("starts an undo from the written version when no later write is linked", () => {
    const versions = aiUpdateReplayVersions("p1", "entry-start", step);
    expect(versions.before("undo")).toBe(3);
  });

  it("moves the link to the state the replay restored, keeping the version it wrote", () => {
    const versions = aiUpdateReplayVersions("p1", "entry-moves", step);
    versions.settle("undo", 4);

    // 取り消して 2 の状態になったので、やり直しは 2 の状態から、書いた版 4 を基準にする。
    expect(versions.before("redo")).toBe(4);
    // 3 の状態からの取り消しは、リンクが 2 の状態を指すので、段の版 3 をそのまま基点にする。
    expect(versions.before("undo")).toBe(3);
  });

  it("does not read or move the link once the entry has stopped linking", () => {
    const versions = aiUpdateReplayVersions("p1", "entry-stopped", step);
    stopHistoryLinking("p1", "entry-stopped");
    versions.settle("undo", 4);

    expect(versions.before("undo")).toBeUndefined();
    expect(versions.before("redo")).toBeUndefined();
  });
});

describe("aiCreateReplayVersions", () => {
  it("starts a redo from the created version when no later write is linked", () => {
    const versions = aiCreateReplayVersions("p1", "create-start", 1);
    expect(versions.before("redo")).toBe(1);
  });

  it("offers no version for an undo, because removing the created row writes none", () => {
    const versions = aiCreateReplayVersions("p1", "create-undo", 1);
    expect(versions.before("undo")).toBeUndefined();
  });

  it("uses the version a redo wrote as the base of the next redo", () => {
    const versions = aiCreateReplayVersions("p1", "create-next", 1);
    versions.settle("redo", 2);
    expect(versions.before("redo")).toBe(2);
  });

  it("does not read or move the link once the entry has stopped linking", () => {
    const versions = aiCreateReplayVersions("p1", "create-stopped", 1);
    stopHistoryLinking("p1", "create-stopped");
    versions.settle("redo", 2);

    expect(versions.before("redo")).toBeUndefined();
  });
});
