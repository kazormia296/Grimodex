import { describe, expect, it } from "vitest";
import { computeProjectLoaded } from "./projectLoadedMarker";

describe("computeProjectLoaded", () => {
  const current = {
    turnWorkspaceIdentity: { path: "workspace", openRevision: 1 },
    isWorkspaceCurrent: () => true,
    publishedProjectId: "A",
    turnProjectId: "A",
  };

  it("作業場の identity が null なら false", () => {
    expect(
      computeProjectLoaded({ ...current, turnWorkspaceIdentity: null }),
    ).toBe(false);
  });

  it("作業場の切替後は作品 ID が一致しても false", () => {
    expect(
      computeProjectLoaded({ ...current, isWorkspaceCurrent: () => false }),
    ).toBe(false);
  });

  it("作品が未確定なら false", () => {
    expect(computeProjectLoaded({ ...current, publishedProjectId: null })).toBe(
      false,
    );
  });

  it("確定した作品とターンの作品が違えば false", () => {
    expect(computeProjectLoaded({ ...current, publishedProjectId: "B" })).toBe(
      false,
    );
  });

  it("作業場が現在のもので確定した作品と一致すれば true", () => {
    expect(computeProjectLoaded(current)).toBe(true);
  });

  it("仮の default-project を取得した後に作品 B が確定したら false", () => {
    expect(
      computeProjectLoaded({
        ...current,
        turnProjectId: "default-project",
        publishedProjectId: "B",
      }),
    ).toBe(false);
  });
});
