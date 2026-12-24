// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { changeUiLanguage } from "@/lib/i18n";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import { RelationPathAttachmentBlock } from "./RelationPathAttachmentBlock";
import { useRelationPathAttachmentStore as store } from "./relationPathAttachmentStore";

const attachment = {
  id: "one",
  entryIds: ["a", "b"],
  shownText: "<b>甲</b>\n乙",
  shownDecisions: [],
  target: {
    workspacePath: "/ws",
    workspaceOpenRevision: 1,
    projectId: "p",
    chatScope: "project" as const,
    activeSceneId: null,
    scopeAnchorId: null,
    sessionId: null,
  },
};

afterEach(async () => {
  cleanup();
  store.setState(store.getInitialState(), true);
  await changeUiLanguage("ja");
});

it("日英に同じ14件の鍵がある", () => {
  const keys = Object.keys(ja.chat.relationPath).sort();
  expect(keys).toHaveLength(14);
  expect(Object.keys(en.chat.relationPath).sort()).toEqual(keys);
});

it.each(["ja", "en"] as const)(
  "%s で全文を文字として示し、選択した道だけを外す",
  async (lang) => {
    await changeUiLanguage(lang);
    const text = (lang === "ja" ? ja : en).chat.relationPath;
    const state = store.getState();
    state.offer(attachment);
    const { container, rerender } = render(
      <RelationPathAttachmentBlock
        attachment={attachment}
        notices={[6]}
        remove={state.remove}
      />,
    );
    expect(container.textContent).toContain(attachment.shownText);
    expect(container.querySelector("b")).toBeNull();
    screen.getByRole("heading", { name: text.heading });
    screen.getByText(text.timing);
    screen.getByText(text.reply);
    screen.getByText(text.notice6);
    screen.getByRole("button", { name: text.remove });
    let token!: number;
    act(() => {
      token = state.begin(attachment.id)!;
    });
    expect(container.textContent).not.toContain(attachment.shownText);
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    screen.getByText(text.notice6);
    state.remove(attachment.id);
    expect(store.getState().attachment).toBe(attachment);
    act(() => state.finish(token));
    fireEvent.click(screen.getByRole("button", { name: text.remove }));
    expect(store.getState().attachment).toBeNull();
    act(() => {
      state.offer(attachment);
      state.begin(attachment.id);
    });
    const next = { ...attachment, id: "next", shownText: "丙と丁" };
    act(() => state.offer(next));
    rerender(
      <RelationPathAttachmentBlock
        attachment={next}
        notices={store.getState().notices}
        remove={state.remove}
      />,
    );
    screen.getByText(next.shownText);
    fireEvent.click(screen.getByRole("button", { name: text.remove }));
    expect(store.getState().attachment).toBeNull();
  },
);

it("受付前の再確認中はボタンで道を外せる", () => {
  const state = store.getState();
  state.offer(attachment);
  const token = state.begin(attachment.id)!;
  state.startRetryCheck(token);
  render(
    <RelationPathAttachmentBlock
      attachment={attachment}
      notices={[]}
      remove={state.remove}
    />,
  );
  fireEvent.click(screen.getByRole("button"));
  expect(store.getState().attachment).toBeNull();
  expect(store.getState().preparationToken).toBeNull();
});

it("添付が無い時も知らせを指定順に一行ずつ示す", () => {
  const notices = [9, 11, 8, 10, 7, 12, 13, 14, 6] as const;
  const { container } = render(
    <RelationPathAttachmentBlock
      attachment={null}
      notices={notices}
      remove={vi.fn()}
    />,
  );
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("heading")).toBeNull();
  expect(
    Array.from(container.querySelectorAll("p"), (p) => p.textContent),
  ).toEqual(notices.map((n) => ja.chat.relationPath[`notice${n}`]));
});
