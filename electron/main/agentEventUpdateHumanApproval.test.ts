import { describe, expect, it, vi } from "vitest";
import { buildAgentEventUpdateHumanApproval } from "./agentEventUpdateHumanApproval.js";

const eventId = "event";
const title = { eventId, path: "/title" };
const revealSceneId = { eventId, path: "/revealSceneId" };
const approvalFields = [title, revealSceneId];
const preview = {
  status: "preview",
  classification: "needs-approval",
  eventVersion: 7,
  eventFingerprint: "fingerprint",
  eventTitle: "Departure",
  approvalFields,
  touchedFields: [title, { eventId, path: "/note" }, revealSceneId],
  plannedState: {
    fields: [
      { path: "/title", before: "Departure", after: "Arrival", derived: false },
      { path: "/note", before: null, after: "A note", derived: false },
      { path: "/revealSceneId", before: null, after: "scene", derived: false },
    ],
  },
};
const facts = {
  projectId: "project",
  eventId,
  approvalId: "approval",
  toolCallId: "tool",
  approvedAt: 42,
  preview,
  shownFields: ["title", "note", "revealSceneId"],
};
const refused = { kind: "refused" };

describe("buildAgentEventUpdateHumanApproval", () => {
  it("binds main facts and preview tokens to every required path in order", () => {
    expect(buildAgentEventUpdateHumanApproval(facts)).toEqual({
      kind: "approval",
      approval: {
        approvalId: facts.approvalId,
        operation: "event.update",
        projectId: facts.projectId,
        eventId,
        approvedPaths: approvalFields,
        eventVersion: preview.eventVersion,
        eventFingerprint: preview.eventFingerprint,
        toolCallId: facts.toolCallId,
        approvedAt: facts.approvedAt,
      },
    });
  });

  it("issues no approval for an allow preview", () => {
    expect(
      buildAgentEventUpdateHumanApproval({
        ...facts,
        preview: { ...preview, classification: "allow", approvalFields: [] },
      }),
    ).toEqual({ kind: "not-required" });
  });

  it.each([
    ["non-preview", { status: "no-change" }],
    ["locked", { classification: "locked" }],
    ["unknown classification", { classification: "unexpected" }],
    ["missing version", { eventVersion: undefined }],
    ["invalid version", { eventVersion: "7" }],
    ["overflowing version", { eventVersion: Number.MAX_SAFE_INTEGER + 1 }],
    ["empty fingerprint", { eventFingerprint: "" }],
    ["invalid fingerprint", { eventFingerprint: {} }],
    ["missing requirements", { approvalFields: undefined }],
    ["empty requirements", { approvalFields: [] }],
    ["malformed requirements", { approvalFields: title }],
    ["missing event ID", { approvalFields: [{ path: "/title" }] }],
    [
      "wrong event ID",
      { approvalFields: [title, { ...revealSceneId, eventId: "other" }] },
    ],
    ["invalid path", { approvalFields: [{ ...title, path: null }] }],
    ["duplicate requirement", { approvalFields: [title, title] }],
    ["missing touched fields", { touchedFields: undefined }],
    [
      "duplicate touched field",
      { touchedFields: [title, title, revealSceneId] },
    ],
    ["untouched requirement", { touchedFields: [title] }],
  ])("refuses a preview with %s", (_name, overrides) => {
    expect(
      buildAgentEventUpdateHumanApproval({
        ...facts,
        preview: { ...preview, ...overrides },
      }),
    ).toEqual(refused);
  });

  it.each([-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "refuses approval time %s",
    (approvedAt) => {
      expect(
        buildAgentEventUpdateHumanApproval({ ...facts, approvedAt }),
      ).toEqual(refused);
    },
  );

  it.each([
    ["title", "note"],
    ["title", "title", "revealSceneId"],
    ["/title", "revealSceneId"],
  ])("refuses incomplete or malformed shown fields %j", (...shownFields) => {
    expect(
      buildAgentEventUpdateHumanApproval({ ...facts, shownFields }),
    ).toEqual(refused);
  });

  it("refuses inherited, accessor, and __proto__ properties without reading getters", () => {
    const get = vi.fn(() => {
      throw new Error("Unexpected getter");
    });
    for (const input of [
      Object.create(preview),
      Object.defineProperty({ ...preview }, "eventFingerprint", { get }),
      { ...preview, ["__proto__"]: {} },
      { ...preview, approvalFields: [Object.create(title)] },
      {
        ...preview,
        approvalFields: [Object.defineProperty({ ...title }, "path", { get })],
      },
      { ...preview, touchedFields: [{ ...title, ["__proto__"]: {} }] },
    ]) {
      expect(
        buildAgentEventUpdateHumanApproval({ ...facts, preview: input }),
      ).toEqual(refused);
    }
    expect(get).not.toHaveBeenCalled();
  });
});
