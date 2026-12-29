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
  let resize: (() => void) | undefined;
  const disconnect = vi.fn(() => {
    resize = undefined;
  });
  Object.defineProperty(child, "ResizeObserver", {
    value: class {
      constructor(private callback: () => void) {}
      observe() {
        resize = this.callback;
      }
      disconnect = disconnect;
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
  return {
    child,
    doc,
    post,
    receive,
    render,
    resize: () => resize?.(),
    disconnect,
  };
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

  it.each([
    ["<style>body{min-height:100vh;padding:20px}</style><p>a</p>", 1, 40],
    ['<div style="height:120vh"></div>', 1.2, 0],
  ] as const)(
    "親が高さを反映すると 600px で止まり、上限を再送しない: %s",
    (html, ratio, padding) => {
      const { doc, post, render, resize } = loadShell();
      // jsdom はレイアウトしないため、枠の高さから vh と上下の padding を計算する。
      let viewport = 150;
      Object.defineProperty(doc.body, "scrollHeight", {
        get: () => Math.ceil(viewport * ratio) + padding,
      });
      render(html);
      expect(post.mock.calls[0][0]).toEqual({
        type: "height",
        height: viewport * ratio + padding,
      });
      for (let i = 0; i < 20; i++) {
        const signal = post.mock.calls[i]?.[0] as
          | { height: number }
          | undefined;
        if (!signal) break;
        expect(signal.height).toBeGreaterThan(viewport);
        viewport = signal.height;
        resize();
      }
      expect(viewport).toBe(600);
      post.mockClear();
      viewport += 50;
      resize();
      expect(post).not.toHaveBeenCalled();
      render(html);
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it("details を繰り返し開閉しても閉じた高さに戻る", () => {
    const { doc, post, render, resize } = loadShell();
    Object.defineProperty(doc.body, "scrollHeight", {
      get: () => (doc.querySelector("details[open]") ? 120 : 20),
    });
    render("<details><summary>見出し</summary>本文</details>");
    for (let i = 0; i < 6; i++) {
      doc.querySelector("summary")!.click();
      resize();
    }
    expect(post.mock.calls.map(([data]) => data)).toEqual(
      [20, 120, 20, 120, 20, 120, 20].map((height) => ({
        type: "height",
        height,
      })),
    );
  });

  it("幅が狭くなって折り返しが増えても高さを追従させる", () => {
    const { doc, post, render, resize } = loadShell();
    // jsdom では本文の行数を幅から模擬する。
    let width = 300;
    Object.defineProperty(doc.body, "scrollHeight", {
      get: () => Math.ceil(300 / width) * 20,
    });
    render("<div>本文</div>");
    for (width of [150, 100, 75, 60, 50]) resize();
    expect(post).toHaveBeenLastCalledWith(
      { type: "height", height: 120 },
      "app://bundle",
    );
  });

  it("高さが振動しても初回を含む 200 通知で止め、次の render で再開する", () => {
    const { doc, post, render, resize, disconnect } = loadShell();
    let height = 100;
    Object.defineProperty(doc.body, "scrollHeight", { get: () => height });
    render("<p>a</p>");
    for (let i = 0; i < 210; i++) {
      height = height === 100 ? 200 : 100;
      resize();
      resize();
    }
    expect(post).toHaveBeenCalledTimes(200);
    expect(disconnect).not.toHaveBeenCalled();
    post.mockClear();
    render("<p>b</p>");
    height = 250;
    resize();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("body の上下 margin を高さに加え、同じ高さを再送しない", () => {
    const { doc, post, render, resize } = loadShell();
    Object.defineProperty(doc.body, "scrollHeight", { value: 50 });
    render("<style>body { margin: 10px 3px 15px }</style><p>a</p>");
    resize();
    expect(post.mock.calls).toEqual([
      [{ type: "height", height: 75 }, "app://bundle"],
    ]);
  });

  it("template と srcset・ping 属性を除く", () => {
    const { doc, render } = loadShell();
    render(`<img srcset="a 1x, b 2x"><template><p>hidden</p></template>
      <a href="https://example.invalid/" ping="https://example.invalid/log">link</a>`);
    expect(doc.querySelector("template,[srcset],[ping]")).toBeNull();
    expect(doc.querySelector("img")).not.toBeNull();
    expect(doc.querySelector("a")).not.toBeNull();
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

  it("無効な参照は親リンクを妨げず、有効な参照は Tab と Enter で開ける", () => {
    const { child, doc, post, render } = loadShell();
    render(`<a href="https://example.invalid/"><span data-gdx-ref="x">link</span></a>
      <div data-gdx-ref="scene:7" tabindex="-1">scene</div>`);
    post.mockClear();
    doc.querySelector("span")!.click();
    const ref = doc.querySelector("div")!;
    expect(ref.tabIndex).toBe(0);
    ref.dispatchEvent(
      new child.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(post.mock.calls).toEqual([
      [{ type: "open-link", url: "https://example.invalid/" }, "app://bundle"],
      [{ type: "open-ref", ref: "scene:7" }, "app://bundle"],
    ]);
  });

  it("ユーザー情報を含むリンクを親に送らない", () => {
    const { doc, post, render } = loadShell();
    render(`<a href="https://user@example.invalid/">user</a>
      <a href="http://:pass@example.invalid/">pass</a>`);
    post.mockClear();
    for (const link of doc.querySelectorAll("a")) link.click();
    expect(post).not.toHaveBeenCalled();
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
  it("高さは 600px まで受け取り、超えた値は拒む", () => {
    const data = { type: "height", height: 600 };
    expect(readChatPageSignal({ ...event, data }, source)).toEqual(data);
    expect(
      readChatPageSignal({ ...event, data: { ...data, height: 601 } }, source),
    ).toBeNull();
  });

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
    { type: "open-link", url: "https://user@example.invalid/" },
    { type: "open-link", url: "http://:pass@example.invalid/" },
    {
      type: "open-link",
      url: "https://example.invalid/" + "x".repeat(CHAT_PAGE_MAX_URL),
    },
    { type: "open-link", url: "https://example.invalid/", extra: "no" },
  ])("契約外の合図を拒む (#%#)", (data) => {
    expect(readChatPageSignal({ ...event, data }, source)).toBeNull();
  });
});
