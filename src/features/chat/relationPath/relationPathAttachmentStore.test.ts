import { beforeEach, expect, it } from "vitest";
import { useRelationPathAttachmentStore as store } from "./relationPathAttachmentStore";

const target = {
  workspacePath: "/ws",
  workspaceOpenRevision: 1,
  projectId: "p",
  chatScope: "scene" as const,
  activeSceneId: "s",
  scopeAnchorId: null,
  sessionId: null,
};
const first = {
  id: "first",
  entryIds: ["a", "b"],
  shownText: "甲と乙は友人。",
  shownDecisions: [],
  target,
};
const second = { ...first, id: "second", shownText: "乙は甲の妹。" };
const state = store.getState;
beforeEach(() => {
  store.setState(store.getInitialState(), true);
  state().offer(first);
});

it("後に選んだ一本だけを保持し、前の準備の終了・拒否・受付は反映しない", () => {
  state().begin(first.id);
  state().offer(second);
  expect(state().notices).toEqual([6]);
  state().begin(second.id);
  state().record(first.id, "included");
  state().reject(first.id, "missing");
  state().accept(first.id);
  state().finish(first.id);
  expect(state()).toMatchObject({
    attachment: second,
    preparingId: second.id,
    notices: [],
    outcome: null,
  });
});

it("文に入れた回の受付でだけ空にし、再送の知らせは受付済みの道だけに出す", () => {
  state().begin(first.id);
  state().accept(first.id);
  expect(state().attachment).toEqual(first);
  state().record(first.id, "included");
  state().accept(first.id);
  expect(state().attachment).toBeNull();
  state().record("other", "resendDropped");
  expect(state().notices).toEqual([]);
  state().record(first.id, "resendDropped");
  expect(state().notices).toEqual([]);
  state().accept(first.id);
  expect(state().notices).toEqual([14]);
  state().offer(second);
  state().reject(first.id, "unavailable", true);
  expect(state().notices).toEqual([]);
});

it("添えなかった記録は次の開始で空にし、受付では外さない", () => {
  state().begin(first.id);
  state().record(first.id, "webSearch");
  state().accept(first.id);
  expect(state()).toMatchObject({
    attachment: first,
    outcome: "webSearch",
    notices: [12],
  });
  state().finish(first.id);
  state().begin(first.id);
  expect(state()).toMatchObject({ outcome: null, notices: [] });
});

it("場面以外では場面を照合せず、起点が変われば外す", () => {
  const codex = {
    ...target,
    chatScope: "codex" as const,
    scopeAnchorId: "a",
    sessionId: "session",
  };
  state().offer({ ...first, target: codex });
  state().syncTarget({ ...codex, activeSceneId: "another" });
  expect(state().attachment?.id).toBe(first.id);
  state().syncTarget({ ...codex, scopeAnchorId: "b" });
  expect(state().attachment).toBeNull();
});

it("未定の場面は確定し、既存の会話へ移ると外す", () => {
  state().offer({ ...first, target: { ...target, activeSceneId: null } });
  state().syncTarget(target);
  expect(state().attachment?.target).toEqual(target);
  state().syncTarget({ ...target, sessionId: "1" });
  expect(state().attachment).toBeNull();
});

it("準備中に移った送信先は終了時に照合し、元の会話の添付と知らせを外す", () => {
  state().begin(first.id);
  state().syncTarget({ ...target, activeSceneId: "else" });
  state().reject(first.id, "unavailable");
  expect(state().attachment).toEqual(first);
  state().finish(first.id);
  expect(state()).toMatchObject({
    attachment: null,
    target: null,
    notices: [],
  });
});

it("準備中に元の送信先へ戻ったら添付を保つ", () => {
  state().begin(first.id);
  state().syncTarget({ ...target, activeSceneId: "else" });
  state().syncTarget(target);
  state().finish(first.id);
  expect(state().attachment).toEqual(first);
});

it("準備中に既存の会話へ移ると終了時に添付と知らせを外す", () => {
  state().begin(first.id);
  state().syncTarget({ ...target, sessionId: "1" });
  state().reject(first.id, "unavailable");
  expect(state().attachment).toEqual(first);
  state().finish(first.id);
  expect(state()).toMatchObject({ attachment: null, notices: [] });
});

it("準備中に会話が決まり送信を見送った時は添付と知らせを保つ", () => {
  state().begin(first.id);
  state().bindCreatedSession(first.id, "1");
  state().syncTarget({ ...target, sessionId: "1" });
  state().reject(first.id, "unavailable");
  state().finish(first.id);
  expect(state().attachment?.target.sessionId).toBe("1");
  expect(state().notices).toEqual([10, 11]);
  state().syncTarget({ ...target, activeSceneId: "else" });
  expect(state()).toMatchObject({ attachment: null, notices: [] });
});
