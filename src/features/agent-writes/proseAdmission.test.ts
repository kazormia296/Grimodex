import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  _resetProseAdmissionForTests,
  createProseAdmission,
  getProseAdmission,
  PROSE_ADMISSION_ENABLED,
  type AutoFacts,
  type ProseOwner,
} from "./proseAdmission";
import { useProseStagingStore } from "./proseStagingStore";

const owner = {
  path: "/workspace",
  openRevision: 1,
  projectId: "A",
  publication: 1,
};
const everyone = () => true;
const projectRange = { kind: "project" } as const;
const sceneRange = (sceneId: string) => ({ kind: "scene", sceneId }) as const;
const rowRange = (sceneId: string, stagingId: string) =>
  ({ kind: "row", sceneId, stagingId }) as const;

describe("prose admission", () => {
  it("keeps distinct ids, scenes and Projects in arrival order and merges duplicates in place", () => {
    let current = owner;
    const queue = createProseAdmission(() => current);
    const x = queue.admit(owner, "s", "1")!;
    const second = queue.admit(owner, "s", "2")!;
    const y = queue.admit(owner, "other", "1")!;
    expect(queue.select(everyone)).toBe(x);
    expect(queue.select((row) => row !== x)).toBe(second);
    expect(queue.select((row) => row.sceneId !== "s")).toBe(y);
    expect(queue.select(() => false)).toBeUndefined();

    // 交替の掃除より先に次の作品の受付が入っても、前の行に合流しない。
    current = { ...owner, projectId: "B" };
    const b = queue.admit(current, "s", "1");
    expect(b?.owner).toEqual(current);
    expect(b).not.toBe(x);
    expect(queue.select(everyone)).toBe(b);
    current = owner;
    const checked = queue.update(x, "checked")!;
    expect(checked.checked).toBe(true);
    expect(queue.admit({ ...owner }, "s", "1")).toBe(checked);
    expect(queue.select(everyone)).toBe(checked);
    expect(queue.admit(owner, "other", "1")).toBe(y);
    expect(y.checked).toBe(false);
    expect(queue.release(checked)).toBe(true);
    expect(queue.select(everyone)).toBe(second);
    expect(queue.release(second)).toBe(true);
    expect(queue.select(everyone)).toBe(y);
  });

  it("does not share any rows with legacy enqueue, resurface or clear", () => {
    const queue = createProseAdmission(() => owner);
    const first = queue.admit(owner, "s", "1");
    const second = queue.admit(owner, "s", "2");
    const legacy = useProseStagingStore.getState();
    for (const stagingId of ["1", "2"]) {
      legacy.enqueue({ stagingId, sceneId: "s", text: "", mode: "append" });
      expect(useProseStagingStore.getState().pending?.stagingId).toBe(
        stagingId,
      );
    }
    legacy.requestResurface("s");
    legacy.clear();
    expect(useProseStagingStore.getState().pending).toBeNull();
    expect(queue.select(everyone)).toBe(first);
    expect(queue.select((row) => row !== first)).toBe(second);
  });

  it("rejects stale attempts, displays and finally after re-admission of the same key", () => {
    const queue = createProseAdmission(() => owner);
    const original = queue.admit(owner, "scene", "id")!;
    const retry = queue.update(original, "newAttempt")!;
    expect(retry.attempt).toBeGreaterThan(original.attempt);
    expect(queue.update(original, "checked")).toBeUndefined();
    expect(queue.release(original)).toBe(false);
    const display = queue.update(retry, "newDisplay")!;
    expect(display.display).toBeGreaterThan(retry.display);
    expect(queue.release({ ...display, display: retry.display })).toBe(false);
    expect(queue.update(retry, "checked")).toBeUndefined();
    expect(queue.release(display)).toBe(true);
    const later = queue.admit(owner, "scene", "id");
    expect(later).toBeDefined();
    expect(later!.attempt).toBeGreaterThan(display.attempt);
    expect(queue.release(original)).toBe(false);
    expect(queue.update(original, "checked")).toBeUndefined();
    expect(queue.release(display)).toBe(false);
    expect(queue.select(everyone)).toBe(later);
  });

  it("registers the range synchronously on the shared clock and removes only the actual read", () => {
    const queue = createProseAdmission(() => owner);
    const project = queue.beginRead(owner, { kind: "project" })!;
    const tick = queue.nextSequence(owner)!;
    const scene = queue.beginRead(owner, { kind: "scene", sceneId: "s" })!;
    const range = { kind: "row" as const, sceneId: "s", stagingId: "1" };
    const row = queue.beginRead(owner, range)!;
    expect(project.start).toBeLessThan(tick);
    expect(scene.start).toBeGreaterThan(tick);
    expect(row.start).toBeGreaterThan(scene.start);
    expect(row.readId).toBeGreaterThan(scene.readId);
    expect(row).toMatchObject({ owner, range });
    expect(queue.reads()).toEqual([project, scene, row]);
    expect(queue.endRead({ ...row })).toBe(false);
    expect(queue.endRead(row)).toBe(true);
    const later = queue.beginRead(owner, range);
    expect(queue.endRead(row)).toBe(false);
    expect(queue.reads()).toEqual([project, scene, later]);
  });

  it("registers before the first await and admits every row in batch order", async () => {
    const queue = createProseAdmission(() => owner);
    const a = rowRange("a", "1");
    const b = rowRange("b", "2");
    const c = rowRange("b", "3");
    let respond!: () => void;
    const response = new Promise<void>((resolve) => {
      respond = resolve;
    });
    const initial = queue.admit(owner, a.sceneId, a.stagingId);
    const run = (async () => {
      const read = queue.beginRead(owner, projectRange)!;
      await response;
      expect(queue.narrowRead(read, [sceneRange("a"), sceneRange("b")])).toBe(
        true,
      );
      expect(queue.narrowRead(read, [a, sceneRange("b")])).toBe(true);
      expect(queue.completeRead(read, a, [a])).toEqual([initial]);
      expect(queue.unresolvedReads()).toBe(1);
      expect(queue.completeRead(read, sceneRange("b"), [b, c])).toMatchObject(
        [b, c].map(({ sceneId, stagingId }) => ({ sceneId, stagingId })),
      );
    })();
    expect(queue.reads()).toHaveLength(1);
    queue.setSceneInputActive(owner, "b", true);
    queue.setSceneInputActive(owner, "b", false);
    respond();
    await run;
    expect(queue.readMarks(owner, "b", "2").inputOverlap).toBe(true);
    expect(queue.readMarks(owner, "b", "3").inputOverlap).toBe(true);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("settles only the confirmed range and keeps each scene's input interval", () => {
    const queue = createProseAdmission(() => owner);
    const a = rowRange("a", "1");
    const b = rowRange("b", "1");
    const read = queue.beginRead(owner, projectRange)!;
    queue.setSceneInputActive(owner, "a", true);
    queue.setSceneInputActive(owner, "b", true);
    queue.setSceneInputActive(owner, "a", false);
    expect(queue.completeRead(read, sceneRange("a"), [b])).toBeUndefined();
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.completeRead(read, sceneRange("a"), [a])).toHaveLength(1);
    expect(queue.readMarks(owner, "a", "1").inputOverlap).toBe(true);
    expect(queue.completeRead(read, a, [a])).toBeUndefined();
    expect(queue.unresolvedReads()).toBe(1);
    queue.setSceneInputActive(owner, "b", false);
    expect(queue.completeRead(read, projectRange, [b])).toHaveLength(1);
    expect(queue.readMarks(owner, "b", "1").inputOverlap).toBe(true);
    expect(queue.unresolvedReads()).toBe(0);
    const later = queue.beginRead(owner, b)!;
    const other = rowRange("b", "2");
    expect(queue.narrowRead(later, [other])).toBe(false);
    expect(queue.completeRead(later, b, [b])).toHaveLength(1);
    expect(queue.readMarks(owner, "b", "1").inputOverlap).toBe(true);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("admits the pending rows in a scene response with settled rows", () => {
    const queue = createProseAdmission(() => owner);
    const scene = sceneRange("s");
    const first = rowRange("s", "1");
    const second = rowRange("s", "2");
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.narrowRead(read, [scene, first])).toBe(true);
    expect(queue.completeRead(read, first, [first])).toHaveLength(1);
    expect(
      queue.completeRead(read, scene, [first, second, rowRange("other", "2")]),
    ).toBeUndefined();
    expect(queue.select((row) => row.stagingId === "2")).toBeUndefined();
    expect(queue.completeRead(read, scene, [first, second])).toMatchObject([
      { sceneId: "s", stagingId: "2" },
    ]);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("narrows a batch containing a settled scene to its pending scope", () => {
    const queue = createProseAdmission(() => owner);
    const scopes = [sceneRange("a"), sceneRange("b")];
    const a = rowRange("a", "1");
    const b = rowRange("b", "1");
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.narrowRead(read, scopes)).toBe(true);
    expect(queue.completeRead(read, scopes[0], [a])).toHaveLength(1);
    expect(queue.narrowRead(read, [...scopes, sceneRange("other")])).toBe(
      false,
    );
    expect(queue.narrowRead(read, scopes)).toBe(true);
    expect(queue.completeRead(read, scopes[0], [a])).toBeUndefined();
    expect(queue.completeRead(read, scopes[1], [b])).toHaveLength(1);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("settles a read narrowed to a confirmed scene", () => {
    const queue = createProseAdmission(() => owner);
    const scene = sceneRange("s");
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.completeRead(read, scene, [])).toEqual([]);
    expect(queue.narrowRead(read, [scene])).toBe(true);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("keeps independent rereads of the same scene", () => {
    const queue = createProseAdmission(() => owner);
    const range = sceneRange("s");
    queue.setSceneInputActive(owner, "s", true);
    const first = queue.beginRead(owner, range)!;
    queue.setSceneInputActive(owner, "s", false);
    const second = queue.beginRead(owner, range)!;
    const row = rowRange("s", "id");
    expect(queue.reads()).toEqual([first, second]);
    expect(first.readId).not.toBe(second.readId);
    expect(queue.completeRead(second, range, [row])).toHaveLength(1);
    expect(queue.readMarks(owner, "s", "id")).toMatchObject({
      inputOverlap: false,
      possibleReadOverlap: true,
    });
    expect(queue.reads()).toEqual([first]);
    expect(queue.completeRead(first, range, [])).toEqual([]);
    expect(queue.readMarks(owner, "s", "id").possibleReadOverlap).toBe(true);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("retains the input mark when a later delivery adds a possible overlap", () => {
    const queue = createProseAdmission(() => owner);
    const row = rowRange("s", "1");
    queue.setSceneInputActive(owner, "s", true);
    const first = queue.beginRead(owner, row)!;
    expect(queue.completeRead(first, row, [row])).toHaveLength(1);
    expect(queue.readMarks(owner, "s", "1")).toMatchObject({
      inputOverlap: true,
      possibleReadOverlap: false,
    });

    const overlapping = queue.beginRead(owner, row)!;
    queue.setSceneInputActive(owner, "s", false);
    const later = queue.beginRead(owner, row)!;
    expect(queue.completeRead(later, row, [row])).toHaveLength(1);
    expect(queue.readMarks(owner, "s", "1")).toMatchObject({
      inputOverlap: true,
      possibleReadOverlap: true,
    });
    expect(queue.endRead(overlapping)).toBe(true);
  });

  it("keeps the input end idempotent and possible overlap within scope", () => {
    const queue = createProseAdmission(() => owner);
    const row = rowRange("s", "1");
    queue.setSceneInputActive(owner, "s", true);
    const overlapping = queue.beginRead(owner, sceneRange("s"))!;
    expect(queue.narrowRead(overlapping, [rowRange("s", "2")])).toBe(true);
    queue.setSceneInputActive(owner, "s", false);
    const later = queue.beginRead(owner, row)!;
    queue.setSceneInputActive(owner, "s", false);
    expect(queue.completeRead(later, row, [row])).toHaveLength(1);
    expect(queue.readMarks(owner, "s", "1")).toMatchObject({
      inputOverlap: false,
      possibleReadOverlap: false,
    });
    expect(queue.endRead(overlapping)).toBe(true);
  });

  it("records read uncertainty for the unsettled rows when a batch fails", () => {
    const queue = createProseAdmission(() => owner);
    const range = sceneRange("s");
    const settled = rowRange("s", "settled");
    const affected = rowRange("s", "affected");
    const read = queue.beginRead(owner, projectRange)!;
    const waiting = queue.admit(owner, "s", "affected");
    queue.setSceneInputActive(owner, "s", true);
    queue.setSceneInputActive(owner, "s", false);
    const later = queue.beginRead(owner, range)!;
    expect(queue.narrowRead(read, [range, sceneRange("other")])).toBe(true);
    expect(queue.completeRead(read, settled, [settled])).toHaveLength(1);
    expect(queue.failRead(read)).toBe(true);
    expect(queue.readMarks(owner, "s", "settled").readUnknown).toBe(false);
    expect(queue.readMarks(owner, "other", "id").readUnknown).toBe(false);
    expect(queue.readMarks(owner, "s", "affected").readUnknown).toBe(true);
    expect(queue.readMarks(owner, "s", "future").readUnknown).toBe(true);
    expect(queue.select((row) => row === waiting)).toBe(waiting);
    expect(queue.reads()).toEqual([later]);
    expect(queue.completeRead(read, range, [affected])).toBeUndefined();
    expect(queue.failRead(read)).toBe(false);
    expect(queue.endRead(read)).toBe(false);
    expect(queue.completeRead(later, range, [affected])).toEqual([waiting]);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it.each([
    { reason: "deadline", range: rowRange("s", "1"), otherRow: false },
    { reason: "invalidation", range: sceneRange("s"), otherRow: true },
  ])("ends only the affected read on $reason", ({ range, otherRow }) => {
    const queue = createProseAdmission(() => owner);
    queue.setSceneInputActive(owner, "s", true);
    const read = queue.beginRead(owner, range)!;
    const pending = queue.beginRead(owner, sceneRange("other"))!;
    expect(queue.failRead(read)).toBe(true);
    expect(queue.readMarks(owner, "s", "1").readUnknown).toBe(true);
    expect(queue.readMarks(owner, "s", "2").readUnknown).toBe(otherRow);
    expect(queue.readMarks(owner, "other", "1").readUnknown).toBe(false);
    expect(queue.reads()).toEqual([pending]);
    expect(queue.completeRead(read, range, [])).toBeUndefined();
    expect(queue.endRead(pending)).toBe(true);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("keeps read uncertainty fixed when the original ranges change", () => {
    const queue = createProseAdmission(() => owner);
    const scene = { kind: "scene" as const, sceneId: "s" };
    const ranges = [scene];
    const settled = { kind: "row" as const, sceneId: "s", stagingId: "1" };
    queue.setSceneInputActive(owner, "s", true);
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.narrowRead(read, ranges)).toBe(true);
    expect(queue.completeRead(read, settled, [settled])).toHaveLength(1);
    expect(queue.failRead(read)).toBe(true);

    queue.setSceneInputActive(owner, "other", true);
    const single = queue.beginRead(owner, rowRange("other", "1"))!;
    expect(queue.failRead(single)).toBe(true);

    ranges.length = 0;
    scene.sceneId = "changed";
    settled.stagingId = "2";
    Object.assign(single.range, { stagingId: "2" });

    expect(queue.readMarks(owner, "s", "1").readUnknown).toBe(false);
    expect(queue.readMarks(owner, "s", "2").readUnknown).toBe(true);
    expect(queue.readMarks(owner, "changed", "2").readUnknown).toBe(false);
    expect(queue.readMarks(owner, "other", "1").readUnknown).toBe(true);
    expect(queue.readMarks(owner, "other", "2").readUnknown).toBe(false);
  });

  it("settles an empty or unissued read independently", () => {
    const queue = createProseAdmission(() => owner);
    const range = rowRange("s", "1");
    const empty = queue.beginRead(owner, range)!;
    const unissued = queue.beginRead(owner, projectRange)!;
    queue.setSceneInputActive(owner, "s", true);
    expect(queue.narrowRead(empty, [])).toBe(true);
    expect(queue.reads()).toEqual([unissued]);
    expect(queue.endRead(unissued)).toBe(true);
    expect(queue.readMarks(owner, "s", "1").readUnknown).toBe(false);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("accepts read endings during a temporary unbind of the same publication", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const row = queue.admit(owner, "scene", "id");
    const read = queue.beginRead(owner, projectRange)!;
    const empty = queue.beginRead(owner, projectRange)!;
    current = null;
    queue.discardStale();
    expect(queue.unresolvedReads()).toBe(2);
    expect(queue.endRead(read)).toBe(true);
    expect(queue.narrowRead(empty, [])).toBe(true);
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.reads()).toEqual([]);
    current = { ...owner };
    queue.discardStale();
    expect(queue.select(everyone)).toBe(row);
    expect(queue.unresolvedReads()).toBe(0);
    expect(queue.nextSequence(owner)).toBeGreaterThan(read.start);
  });

  it("settles a deadline and records input end during temporary unbind", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const row = rowRange("s", "1");
    queue.setSceneInputActive(owner, "s", true);
    const expired = queue.beginRead(owner, row)!;

    current = null;
    queue.setSceneInputActive(owner, "s", false);
    expect(queue.failRead(expired)).toBe(true);
    current = owner;
    expect(queue.unresolvedReads()).toBe(0);
    const later = queue.beginRead(owner, row)!;
    expect(queue.completeRead(later, row, [row])).toHaveLength(1);
    expect(queue.readMarks(owner, "s", "1")).toEqual({
      inputOverlap: false,
      possibleReadOverlap: false,
      readUnknown: true,
    });
  });

  it("settles a response during temporary unbind as an uncertain read", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const row = rowRange("s", "1");
    const read = queue.beginRead(owner, row)!;
    current = null;
    queue.setSceneInputActive(owner, "s", true);
    expect(queue.completeRead(read, row, [row])).toBeUndefined();
    current = owner;
    expect(queue.unresolvedReads()).toBe(0);
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.readMarks(owner, "s", "1").readUnknown).toBe(true);
  });

  it("marks read uncertainty only within the response range during temporary unbind", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const a = sceneRange("a");
    const b = sceneRange("b");
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.narrowRead(read, [a, b])).toBe(true);
    queue.setSceneInputActive(owner, "a", true);
    queue.setSceneInputActive(owner, "b", true);

    current = null;
    expect(queue.completeRead(read, a, [rowRange("a", "1")])).toBeUndefined();
    current = owner;
    expect(queue.readMarks(owner, "a", "1").readUnknown).toBe(true);
    expect(queue.readMarks(owner, "b", "1").readUnknown).toBe(false);
  });

  it("narrows to confirmed scenes during temporary unbind", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const read = queue.beginRead(owner, projectRange)!;
    const a = sceneRange("a");
    const b = sceneRange("b");

    current = null;
    expect(queue.narrowRead(read, [a, b])).toBe(true);
    current = owner;
    expect(queue.completeRead(read, a, [rowRange("a", "1")])).toHaveLength(1);
    expect(queue.completeRead(read, b, [rowRange("b", "1")])).toHaveLength(1);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("rejects out-of-scope rows during temporary unbind and keeps the read for a valid response after rebinding", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const scene = sceneRange("a");
    const row = rowRange("a", "1");
    const read = queue.beginRead(owner, scene)!;
    queue.setSceneInputActive(owner, "a", true);

    current = null;
    expect(
      queue.completeRead(read, scene, [row, rowRange("b", "1")]),
    ).toBeUndefined();
    expect(queue.unresolvedReads()).toBe(1);
    current = owner;
    expect(queue.readMarks(owner, "a", "1").readUnknown).toBe(false);
    expect(queue.completeRead(read, scene, [row])).toHaveLength(1);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("checks the response range independently of its rows during temporary unbind", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.narrowRead(read, [sceneRange("a"), sceneRange("b")])).toBe(
      true,
    );
    queue.setSceneInputActive(owner, "c", true);

    current = null;
    expect(
      queue.completeRead(read, sceneRange("c"), [rowRange("c", "1")]),
    ).toBeUndefined();
    current = owner;
    expect(queue.readMarks(owner, "c", "1").readUnknown).toBe(false);
  });

  it("keeps pending scenes when a settled scene responds during temporary unbind", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const a = sceneRange("a");
    const b = sceneRange("b");
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.narrowRead(read, [a, b])).toBe(true);
    const row = rowRange("a", "1");
    expect(queue.completeRead(read, a, [row])).toHaveLength(1);

    current = null;
    expect(queue.completeRead(read, a, [row])).toBeUndefined();
    expect(queue.unresolvedReads()).toBe(1);
    current = owner;
    expect(queue.completeRead(read, b, [rowRange("b", "1")])).toHaveLength(1);
    expect(queue.unresolvedReads()).toBe(0);
  });

  it("tracks input begun during temporary unbind after wait-only admission", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const row = rowRange("s", "1");
    const wait = queue.admit(owner, "s", "1");
    expect(queue.select(everyone)).toBe(wait);

    current = null;
    queue.setSceneInputActive(owner, "s", true);
    current = owner;
    const read = queue.beginRead(owner, row)!;
    queue.setSceneInputActive(owner, "s", false);
    expect(queue.completeRead(read, row, [row])).toEqual([wait]);
    expect(queue.readMarks(owner, "s", "1").inputOverlap).toBe(true);
  });

  it("keeps input active in each publication when an earlier input end arrives during unbind", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const next = { ...owner, publication: 2 };
    const row = rowRange("s", "1");
    queue.setSceneInputActive(owner, "s", true);
    current = next;
    expect(queue.nextSequence(next)).toBeDefined();
    queue.setSceneInputActive(next, "s", true);

    current = null;
    queue.setSceneInputActive(owner, "s", false);

    current = next;
    const nextRead = queue.beginRead(next, row)!;
    expect(queue.completeRead(nextRead, row, [row])).toHaveLength(1);
    expect(queue.readMarks(next, "s", "1").inputOverlap).toBe(true);
    current = owner;
    const earlierRead = queue.beginRead(owner, row)!;
    expect(queue.completeRead(earlierRead, row, [row])).toHaveLength(1);
    expect(queue.readMarks(owner, "s", "1").inputOverlap).toBe(true);
  });

  it("preserves an earlier read when its response arrives during unbind after a publication switch", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const next = { ...owner, publication: 2 };
    const row = rowRange("s", "1");
    const read = queue.beginRead(owner, row)!;
    queue.setSceneInputActive(owner, "s", true);
    current = next;
    expect(queue.reads()).toEqual([]);

    current = null;
    expect(queue.completeRead(read, row, [row])).toBeUndefined();

    current = owner;
    expect({
      readUnknown: queue.readMarks(owner, "s", "1").readUnknown,
      admitted: queue.completeRead(read, row, [row]),
    }).toMatchObject({
      readUnknown: false,
      admitted: [{ sceneId: "s", stagingId: "1" }],
    });
  });

  it.each([
    { publication: 2 },
    { projectId: "B" },
    { openRevision: 2 },
    { path: "/other" },
  ])("isolates late deliveries and cleanup across %o", (change) => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const old = queue.admit(owner, "scene", "id")!;
    const read = queue.beginRead(owner, { kind: "project" })!;
    const failed = queue.beginRead(owner, sceneRange("scene"))!;
    queue.setSceneInputActive(owner, "scene", true);
    queue.setSceneInputActive(owner, "scene", false);
    expect(queue.failRead(failed)).toBe(true);
    current = null;
    expect(queue.admit(owner, "scene", "late")).toBeUndefined();
    expect(queue.beginRead(owner, { kind: "project" })).toBeUndefined();
    current = { ...owner, ...change };
    expect(queue.nextSequence(owner)).toBeUndefined();
    expect(queue.admit(owner, "scene", "id")).toBeUndefined();
    expect(queue.beginRead(owner, { kind: "project" })).toBeUndefined();
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.reads()).toEqual([]);
    const fresh = queue.admit(current, "scene", "id")!;
    const latest = queue.beginRead(current, { kind: "project" })!;
    expect(queue.endRead(read)).toBe(false);
    expect(queue.failRead(read)).toBe(false);
    expect(queue.narrowRead(read, [])).toBe(false);
    const nextOwner = current;
    current = null;
    expect(queue.endRead(read)).toBe(false);
    expect(queue.failRead(read)).toBe(false);
    expect(queue.narrowRead(read, [])).toBe(false);
    expect(queue.narrowRead(read, [sceneRange("scene")])).toBe(false);
    expect(queue.completeRead(read, projectRange, [])).toBeUndefined();
    expect(queue.unresolvedReads(), "after the unbound response").toBe(2);
    current = nextOwner;
    queue.discardStale();
    expect(queue.unresolvedReads()).toBe(1);
    expect(queue.release(old)).toBe(false);
    expect(queue.update(old, "checked")).toBeUndefined();
    expect(queue.endRead(read)).toBe(false);
    expect(queue.select(everyone)).toBe(fresh);
    expect(queue.reads()).toEqual([latest]);
    expect(queue.completeRead(read, projectRange, [])).toBeUndefined();
    const range = rowRange("scene", "id");
    expect(queue.completeRead(latest, projectRange, [range])).toEqual([fresh]);
    expect(queue.readMarks(current, "scene", "id").readUnknown).toBe(false);
    expect(queue.unresolvedReads()).toBe(0);
    current = owner;
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.reads()).toEqual([]);
    expect(queue.readMarks(owner, "scene", "id").readUnknown).toBe(false);
  });
});

const auto: AutoFacts = {
  enabled: true,
  appliable: true,
  deferred: false,
  stale: false,
  sourceAllowsAuto: true,
};
const noDecisionMarks = { inputSinceAdmission: false, unapplied: false };
const noReadMarks = {
  inputOverlap: false,
  possibleReadOverlap: false,
  readUnknown: false,
};

describe("prose decisions", () => {
  it.each([
    "enabled",
    "appliable",
    "deferred",
    "stale",
    "sourceAllowsAuto",
  ] as const)(
    "uses every automatic condition before choosing manual review (%s)",
    (key) => {
      const queue = createProseAdmission(() => owner);
      const wait = queue.admit(owner, "s", "1")!;
      const facts = { ...auto, [key]: !auto[key] };
      expect(queue.decide(wait, auto)).toBe("auto");
      expect(queue.decide(wait, facts)).toBe("read");
      expect(queue.claimAuto(wait, facts)).toBeUndefined();
      const checked = queue.update(wait, "checked")!;
      expect(queue.decide(checked, facts)).toBe("manual");
      expect(queue.claimAuto(checked, facts)).toBeUndefined();
      const claim = queue.claimAuto(checked, auto)!;
      expect(claim).toBeDefined();
      expect(queue.recheckAuto(claim, facts)).toBe(false);
      expect(queue.recheckAuto(claim, auto)).toBe(true);
    },
  );

  it("keeps a waiting row manual after input in its scene", () => {
    const queue = createProseAdmission(() => owner);
    const row = rowRange("s", "1");
    const wait = queue.admit(owner, "s", "1")!;
    const other = queue.admit(owner, "other", "1")!;
    queue.setSceneInputActive(owner, "s", true);
    expect(queue.decide(wait, auto)).toBe("wait");
    expect(queue.decide(other, auto)).toBe("auto");
    queue.setSceneInputActive(owner, "s", false);
    expect(queue.decide(wait, auto)).toBe("read");
    const checked = queue.update(wait, "checked")!;
    expect(queue.decide(checked, auto)).toBe("manual");
    expect(queue.admit(owner, "s", "1")).toBe(checked);
    expect(queue.decide(checked, auto)).toBe("manual");
    const read = queue.beginRead(owner, row)!;
    expect(queue.completeRead(read, row, [row])).toEqual([checked]);
    expect(queue.decide(checked, auto)).toBe("manual");
    expect(queue.release(checked)).toBe(true);
    expect(queue.decide(queue.admit(owner, "s", "1")!, auto)).toBe("read");
    expect(queue.decide(other, auto)).toBe("auto");
  });

  it("requires another row check when input ends after the last one", () => {
    const queue = createProseAdmission(() => owner);
    const facts = { ...auto, deferred: true };
    let wait = queue.update(queue.admit(owner, "s", "1")!, "checked")!;
    expect(queue.decide(wait, facts)).toBe("manual");
    for (const during of [false, true]) {
      queue.setSceneInputActive(owner, "s", true);
      if (during) wait = queue.update(wait, "checked")!;
      expect(queue.decide(wait, facts)).toBe("wait");
      queue.setSceneInputActive(owner, "s", false);
      expect(queue.decide(wait, facts)).toBe("read");
      wait = queue.update(wait, "checked")!;
      expect(queue.decide(wait, facts)).toBe("manual");
    }
    for (const change of ["newAttempt", "newDisplay", "release"] as const) {
      const earlier = wait;
      if (change === "release") {
        expect(queue.release(wait)).toBe(true);
        wait = queue.admit(owner, "s", "1")!;
      } else {
        wait = queue.update(wait, change)!;
        expect(wait.checked).toBe(true);
      }
      expect(queue.decide(earlier, facts)).toBeUndefined();
      expect(queue.decide(wait, facts)).toBe("read");
      wait = queue.update(wait, "checked")!;
      const read = queue.beginRead(owner, projectRange)!;
      const [same] = queue.completeRead(read, projectRange, [
        rowRange("s", "1"),
      ])!;
      expect(same).toBe(wait);
      expect(queue.decide(same, facts)).toBe("manual");
    }
  });

  it.each(["empty", "another row", "endRead", "failRead"])(
    "keeps a possible read overlap after the pending read ends (%s)",
    (end) => {
      const queue = createProseAdmission(() => owner);
      const read = queue.beginRead(owner, projectRange)!;
      const early = queue.admit(owner, "s", "early")!;
      queue.setSceneInputActive(owner, "s", true);
      queue.setSceneInputActive(owner, "s", false);
      const wait = queue.admit(owner, "s", "1")!;
      const silent = queue.admit(owner, "s", "2")!;
      expect(queue.decide(wait, auto)).toBe("read");
      expect(queue.decide(early, auto)).toBe("read");
      if (end === "endRead" || end === "failRead") {
        expect(queue[end](read)).toBe(true);
      } else {
        const rows = end === "empty" ? [] : [rowRange("s", "3")];
        expect(queue.completeRead(read, projectRange, rows)).toHaveLength(
          rows.length,
        );
      }
      for (const row of [wait, silent, early]) {
        expect(
          queue.readMarks(owner, "s", row.stagingId).possibleReadOverlap,
        ).toBe(true);
        expect(queue.decide(row, auto)).toBe("read");
      }
      if (end === "failRead") {
        const later = queue.admit(owner, "s", "later")!;
        expect(queue.readMarks(owner, "s", "later")).toEqual({
          ...noReadMarks,
          readUnknown: true,
        });
        expect(queue.decide(later, auto)).toBe("read");
        expect(queue.finish(owner, "s", "later")).toBe(true);
        expect(queue.decide(queue.admit(owner, "s", "later")!, auto)).toBe(
          "read",
        );
      }
    },
  );

  it.each(["no input", "another scene", "another row", "after input"])(
    "leaves a row automatic when pending reads cannot overlap it (%s)",
    (scope) => {
      const queue = createProseAdmission(() => owner);
      const scene = scope === "another scene" ? "other" : "s";
      const input = () => {
        queue.setSceneInputActive(owner, scene, true);
        queue.setSceneInputActive(owner, scene, false);
      };
      if (scope === "after input") input();
      const read = queue.beginRead(owner, projectRange)!;
      if (scope === "another row")
        expect(queue.narrowRead(read, [rowRange("s", "2")])).toBe(true);
      if (scope === "another scene" || scope === "another row") input();
      const wait = queue.admit(owner, "s", "1")!;
      expect(queue.decide(wait, auto)).toBe("auto");
      expect(queue.readMarks(owner, "s", "1")).toEqual(noReadMarks);
    },
  );

  it("admits one automatic attempt for each row", () => {
    const queue = createProseAdmission(() => owner);
    for (const first of [0, 1]) {
      const id = String(first);
      const row = rowRange("s", id);
      const read = queue.beginRead(owner, row)!;
      const direct = queue.admit(owner, "s", id)!;
      const [delivered] = queue.completeRead(read, row, [row])!;
      const waits = [direct, delivered];
      const claim = queue.claimAuto(waits[first], auto)!;
      expect(claim).toBeDefined();
      expect(claim.wait.attempt).toBeGreaterThan(direct.attempt);
      expect(queue.claimAuto(waits[1 - first], auto)).toBeUndefined();
      const selected = queue.select((wait) => wait.stagingId === id)!;
      for (const current of [selected, queue.admit(owner, "s", id)!]) {
        expect(current).toBe(claim.wait);
        expect(queue.decide(current, auto)).toBe("running");
        expect(queue.claimAuto(current, auto)).toBeUndefined();
      }
      expect(queue.recheckAuto({ ...claim }, auto)).toBe(false);
      expect(queue.settleAuto({ ...claim }, "finished")).toBe(false);
      expect(queue.recheckAuto(claim, auto)).toBe(true);
    }
  });

  it("ignores the end of an earlier attempt", () => {
    const queue = createProseAdmission(() => owner);
    const wait = queue.admit(owner, "s", "1")!;
    const first = queue.claimAuto(wait, auto)!;
    expect(first).toBeDefined();
    expect(queue.settleAuto(first, "released")).toBe(true);
    const second = queue.claimAuto(first.wait, auto)!;
    expect(second).toBeDefined();
    for (const outcome of ["finished", "unapplied", "released"] as const) {
      expect(queue.settleAuto(first, outcome)).toBe(false);
      expect(queue.recheckAuto(second, auto)).toBe(true);
      expect(queue.decisionMarks(owner, "s", "1").unapplied).toBe(false);
    }
    expect(queue.decide(wait, auto)).toBeUndefined();
    expect(queue.decide(first.wait, auto)).toBeUndefined();
  });

  it.each([
    ["neither", false, false],
    ["input", true, false],
    ["unapplied", false, true],
    ["both", true, true],
  ] as const)(
    "keeps input and unapplied marks independent (%s)",
    (_, inputSinceAdmission, unapplied) => {
      const queue = createProseAdmission(() => owner);
      const claim = queue.claimAuto(queue.admit(owner, "s", "1")!, auto)!;
      expect(claim).toBeDefined();
      expect(
        queue.settleAuto(claim, unapplied ? "unapplied" : "released"),
      ).toBe(true);
      if (inputSinceAdmission) {
        queue.setSceneInputActive(owner, "s", true);
        queue.setSceneInputActive(owner, "s", false);
      }
      expect(queue.decisionMarks(owner, "s", "1")).toEqual({
        inputSinceAdmission,
        unapplied,
      });
      const manual = inputSinceAdmission || unapplied;
      expect(queue.decide(claim.wait, auto)).toBe(manual ? "read" : "auto");
      const checked = queue.update(claim.wait, "checked")!;
      expect(queue.decide(checked, auto)).toBe(manual ? "manual" : "auto");
    },
  );

  it.each(["active", "ended"])(
    "ends an overlapped attempt without an unapplied mark (%s)",
    (input) => {
      const queue = createProseAdmission(() => owner);
      const claim = queue.claimAuto(queue.admit(owner, "s", "1")!, auto)!;
      expect(claim).toBeDefined();
      const read = input === "active" && queue.beginRead(owner, projectRange)!;
      queue.setSceneInputActive(owner, "s", true);
      if (input === "ended") queue.setSceneInputActive(owner, "s", false);
      expect(queue.recheckAuto(claim, auto)).toBe(false);
      expect(queue.readMarks(owner, "s", "1").possibleReadOverlap).toBe(
        input === "active",
      );
      if (read) expect(queue.endRead(read)).toBe(true);
      expect(queue.decide(claim.wait, auto)).toBe("running");
      expect(queue.settleAuto(claim, "unapplied")).toBe(true);
      expect(queue.decisionMarks(owner, "s", "1")).toEqual({
        inputSinceAdmission: true,
        unapplied: false,
      });
      expect(queue.decide(claim.wait, auto)).toBe(
        input === "ended" ? "read" : "wait",
      );
    },
  );

  it("keeps an unapplied row manual throughout the publication", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const claim = queue.claimAuto(queue.admit(owner, "s", "1")!, auto)!;
    expect(claim).toBeDefined();
    expect(queue.settleAuto(claim, "unapplied")).toBe(true);
    const check = () => {
      const wait = queue.select(everyone)!;
      expect(queue.claimAuto(wait, auto)).toBeUndefined();
      expect(queue.decisionMarks(owner, "s", "1").unapplied).toBe(true);
      expect(queue.decide(wait, auto)).toBe(wait.checked ? "manual" : "read");
    };
    check();
    const checked = queue.update(claim.wait, "checked")!;
    expect(queue.admit(owner, "s", "1")).toBe(checked);
    check();
    const read = queue.beginRead(owner, projectRange)!;
    expect(
      queue.completeRead(read, projectRange, [rowRange("s", "1")]),
    ).toEqual([checked]);
    check();
    expect(queue.release(checked)).toBe(true);
    expect(queue.decisionMarks(owner, "s", "1").unapplied).toBe(true);
    queue.admit(owner, "s", "1");
    check();
    current = null;
    queue.discardStale();
    expect(queue.decisionMarks(owner, "s", "1")).toEqual(noDecisionMarks);
    current = { ...owner };
    check();
    queue.discardStale();
    check();
  });

  it("starts the next publication without earlier marks or attempts", () => {
    let current = owner;
    const queue = createProseAdmission(() => current);
    for (const next of [
      { ...owner, publication: 2 },
      { ...owner, projectId: "B", publication: 2 },
      { ...owner, publication: 3 },
      { ...owner, publication: 3, openRevision: 2 },
    ]) {
      const previous = current;
      const old = queue.claimAuto(queue.admit(previous, "s", "1")!, auto)!;
      expect(old).toBeDefined();
      const other = queue.claimAuto(queue.admit(previous, "s", "2")!, auto)!;
      expect(other).toBeDefined();
      expect(queue.settleAuto(other, "unapplied")).toBe(true);
      queue.setSceneInputActive(previous, "s", true);
      current = next;
      const fresh = queue.admit(current, "s", "1")!;
      expect(queue.decide(fresh, auto)).toBe("auto");
      expect(queue.decide(queue.admit(current, "s", "2")!, auto)).toBe("auto");
      const claim = queue.claimAuto(fresh, auto)!;
      expect(claim).toBeDefined();
      for (const discard of [false, true]) {
        if (discard) queue.discardStale();
        expect(queue.decide(old.wait, auto)).toBeUndefined();
        expect(queue.finish(previous, "s", "1")).toBe(false);
        expect(queue.settleAuto(old, "unapplied")).toBe(false);
        expect(queue.recheckAuto(claim, auto)).toBe(true);
        expect(queue.decisionMarks(current, "s", "1")).toEqual(noDecisionMarks);
      }
      expect(queue.settleAuto(claim, "released")).toBe(true);
    }
  });

  it("finishes a row for reads that started earlier", () => {
    const queue = createProseAdmission(() => owner);
    const row = rowRange("s", "1");
    const other = rowRange("s", "2");
    const before = queue.nextSequence(owner)!;
    const claim = queue.claimAuto(queue.admit(owner, "s", "1")!, auto)!;
    expect(claim).toBeDefined();
    expect(queue.settleAuto(claim, "unapplied")).toBe(true);
    const overlap = queue.beginRead(owner, row)!;
    expect(overlap.start).toBe(before + 1);
    const earlier = queue.beginRead(owner, projectRange)!;
    queue.setSceneInputActive(owner, "s", true);
    queue.setSceneInputActive(owner, "s", false);
    expect(queue.completeRead(overlap, row, [row])).toEqual([claim.wait]);
    expect(queue.readMarks(owner, "s", "1").inputOverlap).toBe(true);
    expect(queue.decisionMarks(owner, "s", "1").unapplied).toBe(true);
    expect(queue.finish(owner, "s", "1")).toBe(true);
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.readMarks(owner, "s", "1")).toEqual(noReadMarks);
    expect(queue.decisionMarks(owner, "s", "1")).toEqual(noDecisionMarks);
    expect(
      queue.completeRead(earlier, projectRange, [row, other]),
    ).toMatchObject([{ stagingId: "2" }]);
    expect(queue.select((wait) => wait.stagingId === "1")).toBeUndefined();
    expect(queue.readMarks(owner, "s", "1")).toEqual(noReadMarks);
    const later = queue.beginRead(owner, row)!;
    const [fresh] = queue.completeRead(later, row, [row])!;
    expect(queue.decide(fresh, auto)).toBe("auto");
    const boundary = queue.beginRead(owner, projectRange)!;
    expect(queue.finish(owner, "s", "1")).toBe(true);
    expect(queue.finish(owner, "s", "unseen")).toBe(true);
    const direct = queue.admit(owner, "s", "1")!;
    expect(queue.nextSequence(owner)).toBe(boundary.start + 1);
    expect(
      queue.completeRead(boundary, projectRange, [
        row,
        rowRange("s", "unseen"),
      ]),
    ).toEqual([]);
    expect(queue.select((wait) => wait.stagingId === "1")).toBe(direct);
    expect(queue.decisionMarks(owner, "s", "1")).toEqual(noDecisionMarks);
    expect(queue.readMarks(owner, "s", "1")).toEqual(noReadMarks);
    expect(queue.decide(direct, auto)).toBe("auto");
    expect(queue.unresolvedReads()).toBe(0);
  });

  it.each([
    { outcome: "finished", input: "none" },
    { outcome: "unapplied", input: "none" },
    { outcome: "released", input: "active" },
    { outcome: "released", input: "ended" },
    { outcome: "unapplied", input: "ended" },
  ] as const)(
    "accepts attempt endings during a temporary unbind (%s)",
    ({ outcome, input }) => {
      let current: ProseOwner | null = owner;
      const queue = createProseAdmission(() => current);
      const claim = queue.claimAuto(queue.admit(owner, "s", "1")!, auto)!;
      expect(claim).toBeDefined();
      const other = queue.admit(owner, "s", "2")!;
      const read = queue.beginRead(owner, projectRange)!;
      current = null;
      if (input !== "none") queue.setSceneInputActive(owner, "s", true);
      if (input === "ended") queue.setSceneInputActive(owner, "s", false);
      expect(queue.decide(claim.wait, auto)).toBeUndefined();
      expect(queue.claimAuto(other, auto)).toBeUndefined();
      expect(queue.recheckAuto(claim, auto)).toBe(false);
      expect(queue.readMarks(owner, "s", "1")).toEqual(noReadMarks);
      expect(queue.settleAuto(claim, outcome)).toBe(true);
      expect(queue.decisionMarks(owner, "s", "1")).toEqual(noDecisionMarks);
      expect(queue.endRead(read)).toBe(true);
      current = owner;
      if (outcome === "finished") {
        expect(queue.select(everyone)).toBe(other);
        expect(queue.decide(claim.wait, auto)).toBeUndefined();
        expect(queue.claimAuto(claim.wait, auto)).toBeUndefined();
        const fresh = queue.admit(owner, "s", "1")!;
        expect(fresh.attempt).toBeGreaterThan(claim.wait.attempt);
        expect(queue.decide(fresh, auto)).toBe("auto");
      } else {
        expect(queue.decisionMarks(owner, "s", "1")).toEqual({
          inputSinceAdmission: input !== "none",
          unapplied: outcome === "unapplied" && input === "none",
        });
        expect(queue.readMarks(owner, "s", "1").possibleReadOverlap).toBe(
          input !== "none",
        );
        expect(queue.decide(claim.wait, auto)).toBe(
          input === "active" ? "wait" : "read",
        );
      }
    },
  );

  it.each(["claimed", "unclaimed"] as const)(
    "does not return a row finished during unbind to the first direct admission (%s)",
    (kind) => {
      let current: ProseOwner | null = owner;
      const queue = createProseAdmission(() => current);
      const first = queue.admit(owner, "s", "1")!;
      const claim =
        kind === "claimed" ? queue.claimAuto(first, auto)! : undefined;
      const stale = claim?.wait ?? first;
      const other = queue.admit(owner, "s", "2")!;
      current = null;
      if (claim) expect(queue.settleAuto(claim, "finished")).toBe(true);
      else expect(queue.finish(owner, "s", "1")).toBe(true);
      current = owner;
      // 復帰後の最初の呼び出しは admit。終了した待ちは、占有の有無によらず返さない。
      const fresh = queue.admit(owner, "s", "1")!;
      expect({
        reused: fresh === stale,
        newer: fresh.attempt > stale.attempt,
      }).toEqual({ reused: false, newer: true });
      expect(queue.decide(stale, auto)).toBeUndefined();
      expect(queue.claimAuto(stale, auto)).toBeUndefined();
      if (claim) expect(queue.settleAuto(claim, "unapplied")).toBe(false);
      expect(queue.decisionMarks(owner, "s", "1")).toEqual(noDecisionMarks);
      expect(queue.select((wait) => wait.stagingId === "1")).toBe(fresh);
      expect(queue.decide(fresh, auto)).toBe("auto");
      expect(queue.select((wait) => wait === other)).toBe(other);
    },
  );

  it.each(["claimed", "unclaimed"] as const)(
    "does not admit a row finished during unbind to a read that began before it (%s)",
    (kind) => {
      let current: ProseOwner | null = owner;
      const queue = createProseAdmission(() => current);
      const first = queue.admit(owner, "s", "1")!;
      const claim =
        kind === "claimed" ? queue.claimAuto(first, auto)! : undefined;
      const stale = claim?.wait ?? first;
      const other = queue.admit(owner, "s", "2")!;
      const read = queue.beginRead(owner, projectRange)!;
      current = null;
      if (claim) expect(queue.settleAuto(claim, "finished")).toBe(true);
      else expect(queue.finish(owner, "s", "1")).toBe(true);
      current = owner;
      // 読取は終了より前に始まっている。復帰後の最初の呼び出しは completeRead。
      // 同じ配送のほかの行は、既存の待ちを返す。
      const admitted = queue.completeRead(read, projectRange, [
        rowRange("s", "1"),
        rowRange("s", "2"),
      ])!;
      expect(admitted).toHaveLength(1);
      expect(admitted[0]).toBe(other);
      expect(queue.select((wait) => wait.stagingId === "1")).toBeUndefined();
      expect(queue.decide(stale, auto)).toBeUndefined();
      expect(queue.claimAuto(stale, auto)).toBeUndefined();
      const direct = queue.admit(owner, "s", "1")!;
      expect({
        reused: direct === stale,
        newer: direct.attempt > stale.attempt,
      }).toEqual({ reused: false, newer: true });
      expect(queue.decide(direct, auto)).toBe("auto");
      expect(queue.unresolvedReads()).toBe(0);
    },
  );

  it("invalidates an open attempt when its row is finished elsewhere", () => {
    const queue = createProseAdmission(() => owner);
    const claim = queue.claimAuto(queue.admit(owner, "s", "1")!, auto)!;
    expect(claim).toBeDefined();
    expect(queue.recheckAuto(claim, auto)).toBe(true);
    expect(queue.finish(owner, "s", "1")).toBe(true);
    expect(queue.settleAuto(claim, "unapplied")).toBe(false);
    expect(queue.recheckAuto(claim, auto)).toBe(false);
    for (const change of ["release", "newAttempt", "newDisplay"] as const) {
      const other = queue.claimAuto(queue.admit(owner, "s", change)!, auto)!;
      expect(other).toBeDefined();
      if (change === "release") expect(queue.release(other.wait)).toBe(true);
      else expect(queue.update(other.wait, change)).toBeDefined();
      expect(queue.recheckAuto(other, auto)).toBe(false);
      if (change === "release") {
        expect(queue.settleAuto(other, "released")).toBe(true);
        expect(queue.select(everyone)).toBeUndefined();
        continue;
      }
      const current = queue.admit(owner, "s", change)!;
      expect(queue.decide(current, auto)).toBe("running");
      expect(queue.settleAuto(other, "released")).toBe(true);
      expect(queue.decide(current, auto)).toBe("auto");
    }
  });
});

it("provides one closed shared admission", () => {
  expect(PROSE_ADMISSION_ENABLED).toBe(false);
  const first = getProseAdmission();
  expect(getProseAdmission()).toBe(first);
  _resetProseAdmissionForTests();
  expect(getProseAdmission()).not.toBe(first);
  _resetProseAdmissionForTests();
});

it("keeps the admission to its listed production callers", () => {
  const files = execFileSync(
    "git",
    ["ls-files", "-z", "--", "src", "electron"],
    {
      encoding: "utf8",
      timeout: 10000,
    },
  )
    .split("\0")
    .filter((file) => /\.tsx?$/u.test(file));
  const production = files.filter(
    (file) =>
      file !== "src/features/agent-writes/proseAdmission.ts" &&
      !/\.(?:test\.tsx?|spec\.ts)$/u.test(file),
  );
  const importsAdmission = (file: string) =>
    /\b(?:from|import(?:\s*\()?|require\s*\()\s*["'`](?:@|\.\.?)\/(?:[^"'`\r\n]*\/)?proseAdmission(?:\.[jt]sx?)?["'`]/u.test(
      readFileSync(file, "utf8"),
    );
  const control = "src/features/agent-writes/proseStagingStore.test.ts";
  expect(production.length).toBeGreaterThan(0);
  expect(files).toContain(control);
  expect(importsAdmission(control)).toBe(true);
  expect(production.filter(importsAdmission)).toEqual([
    "src/features/agent-writes/autoAcceptFeed.ts",
    "src/features/agent-writes/prose.ts",
    "src/features/chat/agent/toolExecutors.ts",
    "src/features/concurrency/externalWriteFeed.ts",
  ]);
});

const external = (sourceSessionId = "session") => ({
  sourceSurface: "mcp",
  sourceSessionId,
});
const proposed = { sceneId: "s", stagingId: "id", status: "proposed" };

describe("prose creation", () => {
  it.each([
    ["null session", { sourceSurface: "mcp", sourceSessionId: null }],
    ["empty session", external("")],
    ["missing session", { sourceSurface: "mcp" }],
    ["app", { sourceSurface: "in-app-agent", sourceSessionId: "session" }],
    [
      "app without session",
      { sourceSurface: "in-app-agent", sourceSessionId: null },
    ],
    ["missing source", {}],
    ["other surface", { ...external(), sourceSurface: "other" }],
  ] as const)("checks the recorded source of a row (%s)", (_, source) => {
    const queue = createProseAdmission(() => owner);
    const wait = queue.admit(owner, "s", "id")!;
    const allowed = queue.sourceAllowsAuto(owner, "s", external());
    expect(allowed).toBe(true);
    expect(queue.decide(wait, { ...auto, sourceAllowsAuto: allowed })).toBe(
      "auto",
    );
    const facts = {
      ...auto,
      sourceAllowsAuto: queue.sourceAllowsAuto(owner, "s", source),
    };
    expect(facts.sourceAllowsAuto).toBe(false);
    expect(queue.decide(wait, facts)).toBe("read");
    const checked = queue.update(wait, "checked")!;
    expect(queue.decide(checked, facts)).toBe("manual");
    expect(queue.claimAuto(checked, facts)).toBeUndefined();
  });

  it("keeps a row manual for the rest of the publication", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    let wait = queue.admit(owner, "s", "id")!;
    const other = queue.admit(owner, "s", "other")!;
    const check = (decision: "read" | "manual") => {
      expect(queue.decide(wait, auto)).toBe(decision);
      expect(queue.claimAuto(wait, auto)).toBeUndefined();
      expect(queue.decide(other, auto)).toBe("auto");
    };
    expect(queue.decide(wait, auto)).toBe("auto");
    expect(queue.keepManual(owner, "s", "id")).toBe(true);
    expect(queue.keepManual(owner, "s", "id")).toBe(true);
    check("read");
    wait = queue.update(wait, "checked")!;
    check("manual");
    expect(queue.admit(owner, "s", "id")).toBe(wait);
    check("manual");
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.completeRead(read, projectRange, [proposed])).toEqual([wait]);
    check("manual");
    for (const change of ["newAttempt", "newDisplay", "release"] as const) {
      if (change === "release") {
        expect(queue.release(wait)).toBe(true);
        wait = queue.admit(owner, "s", "id")!;
      } else wait = queue.update(wait, change)!;
      check("read");
      wait = queue.update(wait, "checked")!;
      check("manual");
    }
    queue.discardStale();
    check("manual");
    current = null;
    queue.discardStale();
    current = { ...owner };
    check("manual");
  });

  it("keeps a claimed row manual after its attempt ends", () => {
    const queue = createProseAdmission(() => owner);
    const claim = queue.claimAuto(queue.admit(owner, "s", "id")!, auto)!;
    expect(queue.recheckAuto(claim, auto)).toBe(true);
    expect(queue.keepManual(owner, "s", "id")).toBe(true);
    expect(queue.decide(claim.wait, auto)).toBe("running");
    expect(queue.recheckAuto(claim, auto)).toBe(false);
    expect(queue.settleAuto(claim, "unapplied")).toBe(true);
    expect(queue.decisionMarks(owner, "s", "id").unapplied).toBe(false);
    expect(queue.decide(claim.wait, auto)).toBe("read");
    const wait = queue.admit(owner, "s", "other")!;
    const other = queue.claimAuto(wait, auto)!;
    expect(queue.settleAuto(other, "released")).toBe(true);
    expect(queue.keepManual(wait.owner, wait.sceneId, wait.stagingId)).toBe(
      true,
    );
    expect(queue.decide(other.wait, auto)).toBe("read");
  });

  it.each(["unseen", "finished", "other publication"])(
    "ignores a manual request for a row that is not waiting (%s)",
    (kind) => {
      let current: ProseOwner | null = owner;
      const queue = createProseAdmission(() => current);
      const control = queue.admit(owner, "s", "control")!;
      current = null;
      expect(queue.keepManual(owner, "s", "control")).toBe(true);
      current = owner;
      expect(queue.decide(control, auto)).toBe("read");
      if (kind !== "unseen") {
        const wait = queue.admit(owner, "s", "id")!;
        const claim = queue.claimAuto(wait, auto)!;
        expect(queue.keepManual(owner, "s", "id")).toBe(true);
        if (kind === "finished")
          expect(queue.settleAuto(claim, "finished")).toBe(true);
        else current = { ...owner, publication: 2 };
      }
      expect(queue.keepManual(owner, "s", "id")).toBe(false);
      const fresh = queue.admit(current, "s", "id")!;
      expect(queue.decide(fresh, auto)).toBe("auto");
      expect(queue.release(fresh)).toBe(true);
      expect(queue.keepManual(current, "s", "id")).toBe(true);
      expect(queue.decide(queue.admit(current, "s", "id")!, auto)).toBe("read");
      expect(queue.finish(current, "s", "id")).toBe(true);
      expect(queue.decide(queue.admit(current, "s", "id")!, auto)).toBe("auto");
    },
  );

  it("admits a created row once and keeps it manual", () => {
    for (const delivered of [false, true]) {
      const queue = createProseAdmission(() => owner);
      const original = { ...owner };
      const creation = queue.beginCreation(original, "s", "session")!;
      original.publication++;
      expect(queue.unresolvedCreations()).toBe(1);
      expect(creation.owner).toEqual(owner);
      let first;
      if (delivered) {
        const read = queue.beginRead(owner, projectRange)!;
        [first] = queue.completeRead(read, projectRange, [proposed])!;
        expect(queue.decide(first, auto)).toBe("auto");
      }
      const wait = queue.completeCreation(creation, proposed)!;
      expect(wait).toBeDefined();
      expect(queue.select(everyone)).toBe(wait);
      if (first) expect(wait).toBe(first);
      expect(queue.select((row) => row !== wait)).toBeUndefined();
      expect(queue.unresolvedCreations()).toBe(0);
      expect(queue.decide(wait, auto)).toBe("read");
      const other = queue.admit(owner, "other", "id")!;
      const sourceAllowsAuto = queue.sourceAllowsAuto(
        owner,
        "other",
        external(),
      );
      expect(queue.decide(other, { ...auto, sourceAllowsAuto })).toBe("auto");
    }
  });

  it.each([
    ["other scene", { ...proposed, sceneId: "other" }],
    ["empty id", { ...proposed, stagingId: "" }],
    ["non-string id", { ...proposed, stagingId: 1 }],
    ["other status", { ...proposed, status: "accepted" }],
    ["null", null],
    ["string", "proposed"],
  ] as const)(
    "records an unusable response as an unresolved result (%s)",
    (_, result) => {
      const queue = createProseAdmission(() => owner);
      const creation = queue.beginCreation(owner, "s", "session")!;
      expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(true);
      expect(queue.completeCreation(creation, result)).toBeUndefined();
      expect(queue.select(everyone)).toBeUndefined();
      expect(queue.unresolvedCreations()).toBe(0);
      expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(false);
      expect(queue.sourceAllowsAuto(owner, "s", external("other"))).toBe(true);
      expect(queue.sourceAllowsAuto(owner, "other", external())).toBe(true);
    },
  );

  it("keeps an unresolved result until the publication ends", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const begin = () => queue.beginCreation(owner, "s", "session")!;
    const check = () => {
      expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(false);
      expect(queue.sourceAllowsAuto(owner, "other", external())).toBe(true);
      expect(queue.sourceAllowsAuto(owner, "s", external("other"))).toBe(true);
    };
    expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(true);
    expect(queue.failCreation(begin())).toBe(true);
    check();
    const read = queue.beginRead(owner, projectRange)!;
    expect(queue.completeRead(read, projectRange, [])).toEqual([]);
    check();
    queue.admit(owner, "s", "other");
    expect(queue.finish(owner, "s", "other")).toBe(true);
    check();
    expect(queue.completeCreation(begin(), proposed)).toBeDefined();
    check();
    expect(queue.failCreation(begin())).toBe(true);
    current = null;
    queue.discardStale();
    current = owner;
    check();
    current = { ...owner, publication: 2 };
    expect(queue.sourceAllowsAuto(current, "s", external())).toBe(true);
    expect(queue.sourceAllowsAuto(owner, "other", external())).toBe(false);
  });

  it("settles concurrent creations independently", () => {
    const queue = createProseAdmission(() => owner);
    const first = queue.beginCreation(owner, "s", "session")!;
    const second = queue.beginCreation(owner, "s", "session")!;
    expect(queue.unresolvedCreations()).toBe(2);
    expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(true);
    expect(queue.completeCreation({ ...first }, proposed)).toBeUndefined();
    expect(queue.failCreation({ ...second })).toBe(false);
    expect(queue.unresolvedCreations()).toBe(2);
    expect(queue.select(everyone)).toBeUndefined();
    const wait = queue.completeCreation(first, proposed)!;
    expect(wait).toBeDefined();
    expect(queue.select(everyone)).toBe(wait);
    expect(queue.failCreation(first)).toBe(false);
    expect(queue.unresolvedCreations()).toBe(1);
    expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(true);
    expect(queue.failCreation(second)).toBe(true);
    expect(
      queue.completeCreation(second, { ...proposed, stagingId: "other" }),
    ).toBeUndefined();
    expect(queue.unresolvedCreations()).toBe(0);
    expect(queue.select(everyone)).toBe(wait);
    expect(queue.select((row) => row !== wait)).toBeUndefined();
    expect(queue.nextSequence(owner)).toBe(second.start + 1);
  });

  it.each(["success", "failure", "invalid", "pending"])(
    "keeps decisions for other rows independent of a creation (%s)",
    (outcome) => {
      let current: ProseOwner | null = owner;
      const queue = createProseAdmission(() => current);
      const admit = (id: string) => queue.admit(owner, "s", id)!;
      const facts = () => {
        const sourceAllowsAuto = queue.sourceAllowsAuto(
          owner,
          "s",
          external("other"),
        );
        expect(sourceAllowsAuto).toBe(true);
        return { ...auto, sourceAllowsAuto };
      };
      const rows = [admit("before")];
      const claim = queue.claimAuto(admit("running"), facts())!;
      const ending = queue.claimAuto(admit("ending"), facts())!;
      const check = () => {
        for (const row of rows) expect(queue.decide(row, facts())).toBe("auto");
        expect(queue.recheckAuto(claim, facts())).toBe(true);
      };
      check();
      const creation = queue.beginCreation(owner, "s", "session")!;
      rows.push(admit("during"));
      expect(queue.unresolvedCreations()).toBe(1);
      check();
      expect(queue.settleAuto(ending, "unapplied")).toBe(true);
      expect(queue.decisionMarks(owner, "s", "ending").unapplied).toBe(true);
      if (outcome === "success") {
        const created = queue.completeCreation(creation, proposed)!;
        expect(created).toBeDefined();
        expect(queue.decide(created, auto)).toBe("read");
      } else if (outcome !== "pending") {
        if (outcome === "failure")
          expect(queue.failCreation(creation)).toBe(true);
        else expect(queue.completeCreation(creation, null)).toBeUndefined();
        expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(false);
      }
      const remaining = outcome === "pending" ? 1 : 0;
      expect(queue.unresolvedCreations()).toBe(remaining);
      rows.push(admit("later"));
      check();
      current = null;
      queue.discardStale();
      current = owner;
      queue.discardStale();
      check();
      for (const row of rows)
        expect(queue.claimAuto(row, facts())).toBeDefined();
      expect(queue.unresolvedCreations()).toBe(remaining);
    },
  );

  it("does not readmit a row finished before the response", () => {
    for (const readmit of [false, true]) {
      const queue = createProseAdmission(() => owner);
      const creation = queue.beginCreation(owner, "s", "session")!;
      const read = queue.beginRead(owner, projectRange)!;
      const [row] = queue.completeRead(read, projectRange, [proposed])!;
      expect(queue.select(everyone)).toBe(row);
      expect(queue.decide(row, auto)).toBe("auto");
      if (readmit)
        expect(queue.settleAuto(queue.claimAuto(row, auto)!, "finished")).toBe(
          true,
        );
      else expect(queue.finish(owner, "s", "id")).toBe(true);
      const fresh = readmit ? queue.admit(owner, "s", "id") : undefined;
      expect(queue.completeCreation(creation, proposed)).toBeUndefined();
      expect(queue.select(everyone)).toBe(fresh);
      if (readmit) expect(queue.decide(fresh!, auto)).toBe("auto");
      expect(queue.unresolvedCreations()).toBe(0);
      expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(true);
      expect(queue.finish(owner, "s", "id")).toBe(true);
      const next = queue.beginCreation(owner, "s", "session")!;
      expect(queue.completeCreation(next, proposed)).toBeDefined();
    }
  });

  it.each(["response", "failure"])(
    "settles a creation during a temporary unbind (%s)",
    (outcome) => {
      let current: ProseOwner | null = owner;
      const queue = createProseAdmission(() => current);
      const creation = queue.beginCreation(owner, "s", "session")!;
      expect(queue.unresolvedCreations()).toBe(1);
      expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(true);
      current = null;
      queue.discardStale();
      expect(queue.beginCreation(owner, "s", "session")).toBeUndefined();
      expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(false);
      if (outcome === "response")
        expect(queue.completeCreation(creation, proposed)).toBeUndefined();
      else expect(queue.failCreation(creation)).toBe(true);
      expect(queue.unresolvedCreations()).toBe(0);
      current = owner;
      expect(queue.select(everyone)).toBeUndefined();
      expect(queue.sourceAllowsAuto(owner, "s", external())).toBe(false);
    },
  );

  it.each(["response", "failure"])(
    "does not carry a creation into the next publication (%s)",
    (outcome) => {
      for (const discard of [false, true]) {
        let current = owner;
        const queue = createProseAdmission(() => current);
        const creation = queue.beginCreation(owner, "s", "session")!;
        expect(queue.unresolvedCreations()).toBe(1);
        current = { ...owner, publication: 2 };
        const fresh = queue.admit(current, "s", "id")!;
        expect(queue.decide(fresh, auto)).toBe("auto");
        expect(queue.beginCreation(owner, "s", "session")).toBeUndefined();
        if (discard) queue.discardStale();
        expect(queue.unresolvedCreations()).toBe(discard ? 0 : 1);
        if (outcome === "response")
          expect(queue.completeCreation(creation, proposed)).toBeUndefined();
        else expect(queue.failCreation(creation)).toBe(false);
        expect(queue.unresolvedCreations()).toBe(0);
        expect(queue.select(everyone)).toBe(fresh);
        expect(queue.select((row) => row !== fresh)).toBeUndefined();
        const sourceAllowsAuto = queue.sourceAllowsAuto(
          current,
          "s",
          external(),
        );
        expect(sourceAllowsAuto).toBe(true);
        expect(queue.decide(fresh, { ...auto, sourceAllowsAuto })).toBe("auto");
      }
    },
  );

  it("keeps input made during a creation on the created row", () => {
    for (const timing of ["during", "active", "before"]) {
      const queue = createProseAdmission(() => owner);
      if (timing === "before") {
        queue.setSceneInputActive(owner, "s", true);
        queue.setSceneInputActive(owner, "s", false);
      }
      const creation = queue.beginCreation(owner, "s", "session")!;
      expect(queue.unresolvedCreations()).toBe(1);
      if (timing !== "before") queue.setSceneInputActive(owner, "s", true);
      if (timing === "during") queue.setSceneInputActive(owner, "s", false);
      const wait = queue.completeCreation(creation, proposed)!;
      expect(queue.readMarks(owner, "s", "id").inputOverlap).toBe(
        timing !== "before",
      );
      expect(queue.decide(wait, auto)).toBe(
        timing === "active" ? "wait" : "read",
      );
    }
  });
});
