import { describe, expect, it } from "vitest";
import { createProseAdmission, type ProseOwner } from "./proseAdmission";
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
