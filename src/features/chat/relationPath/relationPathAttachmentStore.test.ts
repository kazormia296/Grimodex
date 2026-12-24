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
  const token = state().begin(first.id)!;
  state().offer(second);
  expect(state().notices).toEqual([6]);
  state().begin(second.id);
  state().record(token, "included");
  state().reject(token, "missing");
  state().accept(token);
  state().finish(token);
  expect(state()).toMatchObject({
    attachment: second,
    preparingId: second.id,
    notices: [],
    outcome: null,
  });
});

it("再送で外した道は受付時にだけ知らせ、次の再試行に引き継がない", () => {
  const token = state().begin(first.id)!;
  state().accept(token);
  expect(state().attachment).toEqual(first);
  state().record(token, "included");
  state().accept(token);
  expect(state().attachment).toBeNull();
  state().finish(token);
  const retry = state().begin(first.id, true)!;
  state().record(token, "resendDropped");
  expect(state().notices).toEqual([]);
  state().record(retry, "resendDropped");
  expect(state().notices).toEqual([]);
  state().accept(retry);
  expect(state().notices).toEqual([14]);
  expect(state().begin(first.id, true)).toBeUndefined();
  state().offer(second);
  state().reject(retry, "unavailable", true);
  expect(state().notices).toEqual([]);
});

it("再確認中に外した道の確認不能・受付・終了は後の選択に触れない", () => {
  const token = state().begin(first.id)!;
  state().startRetryCheck(token);
  state().remove(first.id);
  expect(state()).toMatchObject({
    removedRetryToken: token,
    preparationToken: null,
    preparingId: null,
    attachment: null,
  });
  state().offer(second);
  state().remove(second.id);
  expect(state().removedRetryToken).toBe(token);
  state().reject(token, "unavailable", true);
  expect(state().notices).toEqual([]);
  state().offer(second);
  state().record(token, "resendDropped");
  state().accept(token);
  state().finish(token);
  expect(state()).toMatchObject({
    attachment: second,
    notices: [],
    removedRetryToken: null,
  });
});

it("道を入れ替えてから外しても再送 token に拒否を知らせる", () => {
  const token = state().begin(first.id)!;
  state().startRetryCheck(token);
  state().offer(second);
  expect(state().replacementRetryToken).toBe(token);
  state().remove(second.id);
  expect(state()).toMatchObject({
    attachment: null,
    replacementRetryToken: token,
  });
  expect(state().rejectPendingExclusion(token)).toBe(true);
  expect(state()).toMatchObject({
    notices: [10, 11],
    replacementRetryToken: null,
  });
  state().finish(token);
  expect(state()).toMatchObject({
    notices: [10, 11],
    replacementRetryToken: null,
  });
});

it.each([false, true])(
  "除外の知らせは次の道を残し、新しい準備には届かない（先に外す %s）",
  (remove) => {
    const token = state().begin(first.id)!;
    state().startRetryCheck(token);
    if (remove) state().remove(first.id);
    state().offer(second);
    expect(state().rejectPendingExclusion(token)).toBe(true);
    expect(state()).toMatchObject({
      attachment: second,
      notices: [10, 11],
      removedRetryToken: null,
      preparationToken: null,
    });
    state().begin(second.id);
    expect(state().rejectPendingExclusion(token)).toBe(false);
    expect(state().notices).toEqual([]);
  },
);

it("添えなかった記録は次の開始で空にし、受付では外さない", () => {
  const token = state().begin(first.id)!;
  state().record(token, "webSearch");
  state().accept(token);
  expect(state()).toMatchObject({
    attachment: first,
    outcome: "webSearch",
    notices: [12],
  });
  state().finish(token);
  state().begin(first.id);
  expect(state()).toMatchObject({ outcome: null, notices: [] });
});

it("同じ道の前の印では新しい準備の会話・受付・拒否・終了を変更できない", () => {
  const old = state().begin(first.id)!;
  const current = state().begin(first.id)!;
  expect(current).not.toBe(old);
  state().record(current, "included");
  const before = state();
  state().bindCreatedSession(old, "other", target);
  state().accept(old);
  state().reject(old, "hidden");
  state().finish(old);
  expect(state()).toBe(before);
});

it.each([
  { activeSceneId: "else" },
  { workspaceOpenRevision: 2 },
  { projectId: "other" },
  { sessionId: "existing" },
])("作成中に選んだ別の対象 %j の道には会話を割り当てない", (different) => {
  const token = state().begin(first.id)!;
  const next = { ...second, target: { ...target, ...different } };
  state().offer(next);
  state().bindCreatedSession(token, "created", target);
  expect(state().attachment).toBe(next);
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
  const token = state().begin(first.id)!;
  state().syncTarget({ ...target, activeSceneId: "else" });
  state().reject(token, "unavailable");
  expect(state().attachment).toEqual(first);
  state().finish(token);
  expect(state()).toMatchObject({
    attachment: null,
    target: null,
    notices: [],
  });
});

it("準備中に元の送信先へ戻ったら添付を保つ", () => {
  const token = state().begin(first.id)!;
  state().syncTarget({ ...target, activeSceneId: "else" });
  state().syncTarget(target);
  state().finish(token);
  expect(state().attachment).toEqual(first);
});

it("準備中に既存の会話へ移ると終了時に添付と知らせを外す", () => {
  const token = state().begin(first.id)!;
  state().syncTarget({ ...target, sessionId: "1" });
  state().reject(token, "unavailable");
  expect(state().attachment).toEqual(first);
  state().finish(token);
  expect(state()).toMatchObject({ attachment: null, notices: [] });
});

it("準備中に会話が決まり送信を見送った時は添付と知らせを保つ", () => {
  const token = state().begin(first.id)!;
  state().bindCreatedSession(token, "1", target);
  state().syncTarget({ ...target, sessionId: "1" });
  state().reject(token, "unavailable");
  state().finish(token);
  expect(state().attachment?.target.sessionId).toBe("1");
  expect(state().notices).toEqual([10, 11]);
  state().syncTarget({ ...target, activeSceneId: "else" });
  expect(state()).toMatchObject({ attachment: null, notices: [] });
});
