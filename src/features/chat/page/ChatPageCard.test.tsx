// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../chatTypes";
import { star } from "../figure/chatFigure.fixture";
import ChatPageCard from "./ChatPageCard";
import { pageMessageText } from "./pageMessageText";
import { preparePageRevision, usePageRevision } from "./pageRevision";

const m = vi.hoisted(() => ({
  pages: false,
  messages: [] as ChatMessage[],
  open: vi.fn(),
  copy: vi.fn(),
  scene: vi.fn(),
  node: vi.fn(),
  codex: vi.fn(),
  entry: vi.fn(),
}));
vi.mock("../agent/chatFigureTools", () => ({}));
vi.mock("@/features/project/contextAtoms", () => ({}));
vi.mock("../chatStore", () => ({
  useChatStore: (select: (state: { messages: ChatMessage[] }) => unknown) =>
    select({ messages: m.messages }),
}));
vi.mock("@/../electron/shared/chatPageAvailability", () => ({
  get CHAT_PAGES_OPEN() {
    return m.pages;
  },
}));
vi.mock("@/lib/safeUrl", () => ({ openExternalUrl: m.open }));
vi.mock("@/lib/clipboardAttribution", () => ({
  copyChatMessageWithAttribution: m.copy,
}));
vi.mock("@/features/tree/api", () => ({ getNode: m.node }));
vi.mock("@/features/codex/api", () => ({ getCodexEntry: m.entry }));
vi.mock("@/features/codex/multiwindow/codexSelectionRouting", () => ({
  requestOpenInCodex: m.codex,
}));
vi.mock("@/features/kouetsu/triage/issueActions", () => ({
  openSceneInEditor: m.scene,
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getLoadedProjectId: () => "p",
  getProjectRevision: () => 1,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const page = {
  version: 1,
  kind: "html",
  title: "航路",
  summary: "島への道",
  html: "<p>山&amp;海</p><script>no()</script><style>p{}</style><textarea>下書き</textarea><select><option>候補</option></select>",
  refs: [
    { kind: "scene", id: "s" },
    { kind: "codex", id: "c" },
  ],
};
const message = {
  id: "m",
  sessionId: "chat",
  model: "model",
  role: "assistant" as const,
  content: "文",
  createdAt: "",
  metadata: JSON.stringify({ tool_calls: [{ name: "show_page", page }] }),
};
function mount() {
  m.messages = [message];
  vi.stubGlobal("location", { protocol: "app:", host: "bundle" });
  const view = render(<ChatPageCard page={page} message={message} index={0} />);
  const frame = screen.getByTitle(page.title) as HTMLIFrameElement;
  Object.defineProperty(frame, "contentWindow", {
    value: { postMessage: vi.fn() },
  });
  const send = (data: unknown, source: Window | null = frame.contentWindow) =>
    fireEvent(
      window,
      new MessageEvent("message", { data, source, origin: "null" }),
    );
  return { frame, send, ...view };
}
afterEach(() => {
  m.pages = false;
  usePageRevision.setState(null, true);
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
it("起動に応じて代替文だけを表示し、会話の文字表示には題と説明だけを足す", () => {
  const view = render(<ChatPageCard page={page} message={message} index={0} />);
  expect(view.container.textContent).toBe("chatPage.unavailable");
  expect(pageMessageText(message)).toBe("文\n航路\n島への道");
  expect(pageMessageText({ ...message, role: "user" })).toBe("文");
  view.rerender(
    <ChatPageCard page={{ ...page, version: 2 }} message={message} index={0} />,
  );
  expect(view.container.textContent).toBe("");
});
it("自分の枠にだけ渡し、合図の参照を作品で引き直す", async () => {
  const { frame, send } = mount();
  expect(frame.getAttribute("src")).toBe("app://view/");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  fireEvent.load(frame);
  expect(post).toHaveBeenCalledWith({ type: "render", html: page.html }, "*");
  send({ type: "height", height: 600 });
  send({ type: "height", height: 3 }, window);
  send({ type: "height", height: 601 });
  expect(frame.style.height).toBe("600px");
  m.node.mockResolvedValueOnce(undefined).mockResolvedValue({
    projectId: "p",
    id: "s",
    nodeType: "scene",
    archivedAt: null,
    contextMode: null,
  });
  m.entry.mockResolvedValue({ id: "c", projectId: "p" });
  send({ type: "open-ref", ref: "scene:2" });
  send({ type: "open-ref", ref: "scene:1" });
  send({ type: "open-ref", ref: "scene:1" });
  send({ type: "open-ref", ref: "codex:2" });
  await waitFor(() => expect(m.scene).toHaveBeenCalledWith("s"));
  expect(m.scene).toHaveBeenCalledTimes(1);
  expect(m.codex).toHaveBeenCalledWith("c");
});
it("リンクの確認は一つずつ、連続して二度断ると止める", () => {
  vi.useFakeTimers();
  const { send } = mount();
  const link = (url: string) => send({ type: "open-link", url });
  const url = "https://example.org/a?x=1#last";
  link("mailto:user@example.org");
  expect(screen.queryByRole("dialog")).toBeNull();
  link(url);
  link("https://other.example.org/");
  expect(screen.getByText(url)).toBeTruthy();
  const open = screen.getByText("chatPage.open");
  act(() => vi.advanceTimersByTime(499));
  fireEvent.click(open);
  expect(m.open).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  fireEvent.click(open);
  expect(m.open).toHaveBeenCalledWith(url);
  for (let i = 0; i < 2; i++) {
    link(url);
    fireEvent.click(screen.getByText("chatPage.open"));
    expect(m.open).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("chatPage.cancel"));
  }
  link(url);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("chatPage.linksOff")).toBeTruthy();
});
it("旗が閉じている間も保存済みのページを読めるが、直す操作は出さない", () => {
  mount();
  expect(screen.getByText("chatPage.copy")).toBeTruthy();
  expect(screen.queryByText("chatPage.revise")).toBeNull();
});
it("入力欄と選択肢を除いた本文だけを写す", () => {
  mount();
  fireEvent.click(screen.getByText("chatPage.copy"));
  expect(m.copy).toHaveBeenCalledWith("山&海", "m", "model");
});
it.each([
  { name: "show_page", page },
  { name: "show_figure", figure: star(3) },
])("後に $name があれば古いページに直す操作を出さない", (call) => {
  m.pages = true;
  const { rerender } = mount();
  const latest = {
    ...message,
    id: "next",
    metadata: JSON.stringify({ tool_calls: [call] }),
  };
  const card = <ChatPageCard page={page} message={message} index={0} />;
  m.messages = [message, latest];
  rerender(card);
  expect(screen.queryByText("chatPage.revise")).toBeNull();
  expect(screen.getByText("chatPage.copy")).toBeTruthy();
  m.messages = [
    message,
    { ...latest, role: "user" },
    { ...latest, sessionId: "other" },
  ];
  rerender(<ChatPageCard page={page} message={message} index={0} />);
  expect(screen.getByText("chatPage.revise")).toBeTruthy();
});
it("同じ返答の中でも最後のページだけを直せる", () => {
  m.pages = true;
  vi.stubGlobal("location", { protocol: "app:", host: "bundle" });
  const call = { name: "show_page", page };
  const row = {
    ...message,
    metadata: JSON.stringify({ tool_calls: [call, call] }),
  };
  m.messages = [row];
  render(
    <>
      <ChatPageCard page={page} message={row} index={0} />
      <ChatPageCard page={page} message={row} index={1} />
    </>,
  );
  fireEvent.click(screen.getByText("chatPage.revise"));
  expect(preparePageRevision("chat")?.pageRevision(row)).toBe(1);
});
it("旗が開いていれば選んだ返答だけを一度直す", () => {
  m.pages = true;
  mount();
  fireEvent.click(screen.getByText("chatPage.revise"));
  const selected = preparePageRevision("chat");
  expect(selected?.pageRevision(message)).toBe(0);
  expect(
    selected?.pageRevision({ ...message, sessionId: "other" }),
  ).toBeUndefined();
  selected?.onAccepted();
  expect(preparePageRevision("chat")).toBeUndefined();
});
it("受付を待つ間に選び直したページは消さない", () => {
  m.pages = true;
  mount();
  const revise = screen.getByText("chatPage.revise");
  fireEvent.click(revise);
  const pending = preparePageRevision("chat");
  fireEvent.click(revise);
  pending?.onAccepted();
  expect(preparePageRevision("chat")?.pageRevision(message)).toBe(0);
});
