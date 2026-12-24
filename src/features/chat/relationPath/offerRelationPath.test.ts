import { afterEach, expect, it } from "vitest";
import { offerRelationPath } from "./offerRelationPath";
import { useRelationPathAttachmentStore as store } from "./relationPathAttachmentStore";

const target = {
  workspacePath: "/ws",
  workspaceOpenRevision: 2,
  projectId: "p",
  chatScope: "codex",
  activeSceneId: "scene",
  scopeAnchorId: "a",
  sessionId: "session",
} as const;
const entryIds = ["a", "b"];
const shown = {
  shownText: "甲と乙は友人。",
  shownDecisions: entryIds.map((entryId) => ({
    entryId,
    decision: "suppress" as const,
  })),
};
const ok = { kind: "ok", lang: "ja", ...shown } as const;

afterEach(() => store.setState(store.getInitialState(), true));

it("確認した文・判定と送信先を新しい ID で一度に一本だけ選ぶ", () => {
  expect(offerRelationPath(entryIds, ok, target)).toBe("ok");
  const first = store.getState().attachment;
  expect(first).toEqual({ id: expect.any(String), entryIds, ...shown, target });
  offerRelationPath(entryIds, ok, target);
  expect(store.getState().attachment?.id).not.toBe(first?.id);
  expect(store.getState().notices).toEqual([6]);
});

it.each(["changed", "missing", "hidden", "unavailable"] as const)(
  "%s なら理由を返して選択を変えない",
  (kind) => {
    offerRelationPath(entryIds, ok, target);
    const before = store.getState();
    expect(offerRelationPath(entryIds, { ...ok, kind }, target)).toBe(kind);
    expect(store.getState()).toBe(before);
  },
);
