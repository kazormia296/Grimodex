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

  it("retains the original scope when a temporary unbind ends in a refused switch", () => {
    let current: ProseOwner | null = owner;
    const queue = createProseAdmission(() => current);
    const row = queue.admit(owner, "scene", "id");
    const read = queue.beginRead(owner, { kind: "project" })!;
    current = null;
    queue.discardStale();
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.reads()).toEqual([]);
    current = { ...owner };
    queue.discardStale();
    expect(queue.select(everyone)).toBe(row);
    expect(queue.reads()).toEqual([read]);
    expect(queue.nextSequence(owner)).toBeGreaterThan(read.start);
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
    const latest = queue.beginRead(current, { kind: "project" });
    queue.discardStale();
    expect(queue.release(old)).toBe(false);
    expect(queue.update(old, "checked")).toBeUndefined();
    expect(queue.endRead(read)).toBe(false);
    expect(queue.select(everyone)).toBe(fresh);
    expect(queue.reads()).toEqual([latest]);
    current = owner;
    expect(queue.select(everyone)).toBeUndefined();
    expect(queue.reads()).toEqual([]);
  });
});
