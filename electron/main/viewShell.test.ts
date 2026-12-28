// @vitest-environment jsdom
import type { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CHAT_PAGE_MAX_HEIGHT,
  CHAT_PAGE_MAX_HTML,
  CHAT_PAGE_MAX_URL,
  readChatPageSignal,
  type ChatPageRender,
} from "../shared/chatPageBridge.js";
import { VIEW_BRIDGE_JS, VIEW_SHELL_HTML } from "./viewShell.js";

// Electron 全体に lib.dom を足さず、この試験で使う DOM にだけ型を付ける。
declare const document: Window["document"];

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function loadShell() {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const child = frame.contentWindow;
  if (!child || !("document" in child)) throw new Error("iframe 未初期化");
  const doc = child.document;
  doc.write(VIEW_SHELL_HTML);
  doc.close();
  const post = vi
    .spyOn(child.parent, "postMessage")
    .mockImplementation(() => {});
  Object.defineProperty(child, "ResizeObserver", {
    value: class {
      observe() {}
    },
  });
  child.eval(VIEW_BRIDGE_JS);
  const receive = (
    data: unknown,
    source = child.parent,
    origin = "app://bundle",
  ) => {
    child.dispatchEvent(
      new child.MessageEvent("message", { data, source, origin }),
    );
  };
  function render(html: string) {
    receive({ type: "render", html } satisfies ChatPageRender);
  }
  return { child, doc, post, receive, render };
}

describe("固定の殻", () => {
  it("親からの render だけを受け、次のページで置き換える", () => {
    const { doc, child, post, receive, render } = loadShell();
    receive({ type: "render", html: "other" }, child);
    receive({ type: "render", html: "other" }, child.parent, "null");
    receive({ type: "other", html: "other" });
    receive({ type: "render", html: 1 });
    receive(null);
    render("x".repeat(CHAT_PAGE_MAX_HTML + 1));
    expect(post).not.toHaveBeenCalled();
    render("<p>first</p>");
    expect(doc.body.textContent).toBe("first");
    render("<p>second</p>");
    expect(doc.body.textContent).toBe("second");
    expect(post).toHaveBeenCalledWith(
      { type: "height", height: expect.any(Number) },
      "app://bundle",
    );
  });

  it("HTML・SVG を再パースせず、スタイルと静的な内容だけを移す", () => {
    const { doc, render } = loadShell();
    render(`<head><meta http-equiv="refresh" content="0;url=https://outside.invalid/">
      <base href="https://outside.invalid/"><link rel="stylesheet" href="a.css">
      <style>p { color: red }</style><script>throw 1</script></head><body>
      <p onclick="bad()">ok</p><img src="https://outside.invalid/i" onerror="bad()">
      <img id="inline" src="data:image/png;base64,AA=="><iframe srcdoc="bad"></iframe>
      <object data="bad"></object><embed src="bad"><a href="JaVa&#10;Script:bad()">bad</a>
      <map><area href="data:text/html,bad"></map><form><input autofocus></form>
      <svg onload="bad()"><script>bad()</script><a xlink:href="javascript:bad()">
      <circle onmouseover="bad()"/><set attributeName="href" to="javascript:bad()"/></a>
      <image href="https://outside.invalid/i"/></svg></body>`);
    expect(doc.querySelector("p")?.textContent).toBe("ok");
    expect(doc.body.querySelector("style")?.textContent).toContain(
      "color: red",
    );
    expect(doc.querySelector("svg circle")).not.toBeNull();
    expect(doc.querySelector("#inline")?.getAttribute("src")).toMatch(/^data:/);
    expect(
      doc.querySelector(
        "meta,base,link,iframe,object,embed,frame,frameset,set",
      ),
    ).toBeNull();
    expect(doc.querySelector("script,area[href],input,form")).toBeNull();
    expect(doc.body.innerHTML).not.toMatch(
      /outside\.invalid|javascript:|\son\w+=/i,
    );
  });

  it("frameset や同名の要素で本文の置換を妨げない", () => {
    const { doc, render } = loadShell();
    render("<p>before</p>");
    render('<frameset><frame src="https://outside.invalid/"></frameset>');
    expect(doc.body.textContent).toBe("");
    render('<img name="body"><img name="head"><p>after</p>');
    expect(doc.querySelector("p")?.textContent).toBe("after");
  });

  it("押した参照と http(s) だけを親へ送り、枠では移動しない", () => {
    const { doc, child, post, render } = loadShell();
    render(`<div data-gdx-ref="codex:42"><span>item</span></div>
      <svg><g data-gdx-ref="scene:9"><text>scene</text></g>
      <a xlink:href="http://example.invalid/"><circle/></a></svg>
      <a href="https://example.invalid/path"><b>link</b></a>
      <a id="bad" href="file:///no">bad</a><p data-gdx-ref="scene:-1">bad</p>`);
    post.mockClear();
    for (const selector of ["span", "text", "circle", "b", "#bad", "p"]) {
      const click = new child.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      });
      doc.querySelector(selector)!.dispatchEvent(click);
      if (selector === "b" || selector === "circle")
        expect(click.defaultPrevented).toBe(true);
    }
    expect(post.mock.calls).toEqual([
      [{ type: "open-ref", ref: "codex:42" }, "app://bundle"],
      [{ type: "open-ref", ref: "scene:9" }, "app://bundle"],
      [{ type: "open-link", url: "http://example.invalid/" }, "app://bundle"],
      [
        { type: "open-link", url: "https://example.invalid/path" },
        "app://bundle",
      ],
    ]);
    for (const [data] of post.mock.calls) {
      expect(
        readChatPageSignal({ data, source: child, origin: "null" }, child),
      ).toEqual(data);
    }
  });
});

describe("親の受信検査", () => {
  const source = {};
  const event = {
    source,
    origin: "null",
    data: { type: "height", height: 100 },
  };
  it("opaque origin だけでなく表示先の枠も照合する", () => {
    expect(readChatPageSignal(event, source)).toEqual(event.data);
    expect(readChatPageSignal(event, {})).toBeNull();
    expect(readChatPageSignal({ ...event, source: null }, null)).toBeNull();
    expect(
      readChatPageSignal({ ...event, origin: "app://view" }, source),
    ).toBeNull();
  });

  it.each([
    null,
    [],
    { type: "render", html: "" },
    { type: "other" },
    { type: "height", height: -1 },
    { type: "height", height: "1" },
    { type: "height", height: Infinity },
    { type: "height", height: CHAT_PAGE_MAX_HEIGHT + 1 },
    { type: "open-ref", ref: 12 },
    { type: "open-ref", ref: "scene:1x" },
    { type: "open-ref", ref: "codex:9007199254740992" },
    { type: "open-ref", ref: "scene:" + "1".repeat(1000) },
    { type: "open-link", url: "javascript:alert(1)" },
    { type: "open-link", url: 42 },
    { type: "open-link", url: "https://" },
    {
      type: "open-link",
      url: "https://example.invalid/" + "x".repeat(CHAT_PAGE_MAX_URL),
    },
    { type: "open-link", url: "https://example.invalid/", extra: "no" },
  ])("契約外の合図を拒む (#%#)", (data) => {
    expect(readChatPageSignal({ ...event, data }, source)).toBeNull();
  });
});
