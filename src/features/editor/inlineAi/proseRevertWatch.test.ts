import { afterEach, describe, expect, it } from "vitest";
import { proseRevertWatch } from "./proseRevertWatch";

const watch = {
  sceneId: "a",
  stagingId: "proposal",
  preContentJson: '{"type":"doc"}',
};
const consume = (sceneId = watch.sceneId, content = watch.preContentJson) =>
  proseRevertWatch.consume(sceneId, content);

afterEach(() => proseRevertWatch.clearAll());

describe("proseRevertWatch", () => {
  it("returns the staging id only once for the exact same JSON", () => {
    proseRevertWatch.arm(watch);
    expect(consume()).toBe(watch.stagingId);
    expect(consume()).toBeUndefined();
  });

  it("discards the watch at the first nonmatching save", () => {
    proseRevertWatch.arm(watch);
    expect(consume("a", '{ "type":"doc" }')).toBeUndefined();
    expect(consume()).toBeUndefined();
  });

  it("keeps distinct scenes separate and replaces an older application", () => {
    proseRevertWatch.arm(watch);
    expect(consume("b")).toBeUndefined();
    proseRevertWatch.arm({ ...watch, stagingId: "newer" });
    expect(consume()).toBe("newer");
  });

  it("clears the closed scene and clears all watches on project reset", () => {
    proseRevertWatch.arm(watch);
    proseRevertWatch.arm({ ...watch, sceneId: "b" });
    proseRevertWatch.clear("a");
    expect(consume()).toBeUndefined();
    expect(consume("b")).toBe(watch.stagingId);
    proseRevertWatch.arm(watch);
    proseRevertWatch.clearAll();
    expect(consume()).toBeUndefined();
  });
});
