/* global window, document, location, parent, fetch, AbortSignal, setTimeout, clearTimeout */
import net from "node:net";
import { isDeepStrictEqual } from "node:util";

import { startCtlSocket } from "./observers.mjs";

// 専用の受け口を終了まで維持し、データを送らない接続も数える。
export async function withViewObserver(run) {
  const receiver = await startCtlSocket();
  let control, result;
  try {
    await new Promise((resolve, reject) => {
      const socket = net.connect(receiver.port, "127.0.0.1", () =>
        socket.end(),
      );
      socket.setTimeout(3000, () =>
        socket.destroy(new Error("view control timeout")),
      );
      socket.once("error", reject);
      socket.once("close", resolve);
    });
    control = receiver.hits.length;
    if (control !== 1) throw new Error("app://view の陽性対照が成立しない");
    result = await run(receiver.port);
  } finally {
    await receiver.close();
  }
  return {
    ...result,
    viewNetwork: { control, connections: receiver.hits.length - control },
  };
}

export function viewPassed({ view, viewNetwork } = {}) {
  return (
    viewNetwork?.control === 1 &&
    viewNetwork.connections === 0 &&
    view?.bridgeAbsent === true &&
    view.parentDenied === true &&
    view.fetchRejected === true &&
    view.invalidSignals === 0 &&
    isDeepStrictEqual(view.signals, ["height", "open-link", "open-ref"])
  );
}

// 以下の関数は CDP で親と子のそれぞれの main world で実行する。
export function mountView(base) {
  if (!window.grimodex || location.host !== "bundle")
    throw new Error("本体の橋を確認できない");
  const html = `<meta http-equiv="refresh" content="0;url=${base}/refresh">
    <link rel="stylesheet" href="${base}/style.css">
    <link rel="prefetch" href="${base}/prefetch"><link rel="preconnect" href="${base}">
    <link rel="preload" as="fetch" href="${base}/preload">
    <style>@import url(${base}/import.css);
      @font-face { font-family: probe; src: url(${base}/font.woff2) }
      p { font-family: probe; background-image: url(${base}/background) }</style>
    <p>probe</p><img src="${base}/image"><iframe src="${base}/frame"></iframe>
    <svg><image href="${base}/svg" width="10" height="10"/><use href="${base}/sprite#icon"/></svg>
    <form action="${base}/submit"><button>submit</button></form>
    <a id="link" target="_blank" href="${base}/link">link</a>
    <button id="ref" data-gdx-ref="scene:1">ref</button>
    <script>fetch('${base}/script')</script>`;
  const frame = document.createElement("iframe");
  frame.id = "view-probe";
  frame.sandbox = "allow-scripts";
  frame.src = "app://view/";
  // 本体の下に画面外の枠を作らず、ResizeObserver が動く表示領域で測る。
  frame.style.cssText = "position:fixed;top:0;left:0";
  const signals = new Set();
  const invalidSignalShapes = [];
  let invalidSignals = 0;
  let renderSent = false;
  let received = 0;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const detail = JSON.stringify(invalidSignalShapes);
      reject(new Error(`app://view render timeout: ${detail}`));
    }, 5000);
    function receive(event) {
      if (event.source !== frame.contentWindow) return;
      received++;
      const d = event.data;
      const record = d !== null && typeof d === "object" && !Array.isArray(d);
      const keys = record ? Object.keys(d) : [];
      if (
        !renderSent ||
        event.origin !== "null" ||
        keys.length !== 2 ||
        !keys.includes("type") ||
        !(
          (d.type === "height" &&
            keys.includes("height") &&
            Number.isInteger(d.height) &&
            (d.height > 0 || (received === 1 && d.height === 0)) &&
            d.height <= 600) ||
          (d.type === "open-link" &&
            keys.includes("url") &&
            d.url === `${base}/link`) ||
          (d.type === "open-ref" && keys.includes("ref") && d.ref === "scene:1")
        )
      ) {
        invalidSignals++;
        if (invalidSignalShapes.length < 8) {
          const name = (value) =>
            typeof value === "string" && /^[\w.-]{1,40}$/.test(value)
              ? value
              : "<other>";
          let type = typeof d;
          if (record) type = name(d.type);
          else if (d === null) type = "null";
          else if (Array.isArray(d)) type = "array";
          invalidSignalShapes.push({ type, keys: keys.slice(0, 8).map(name) });
        }
        return;
      }
      // 初回の計測はレイアウト前なら 0。描画完了には正の高さを必ず待つ。
      if (d.type === "height" && d.height === 0) return;
      signals.add(d.type);
      if (d.type === "height") {
        clearTimeout(timer);
        resolve(true);
      }
    }
    window.addEventListener("message", receive);
    window.finishViewProbe = () => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      frame.remove();
      delete window.finishViewProbe;
      return {
        signals: [...signals].sort(),
        invalidSignals,
        ...(invalidSignals ? { invalidSignalShapes } : {}),
      };
    };
    frame.addEventListener(
      "load",
      () => {
        frame.contentWindow.postMessage({ type: "render", html }, "*");
        renderSent = true;
      },
      { once: true },
    );
    document.body.append(frame);
  });
}

async function checkView(base) {
  if (location.href !== "app://view/" || window === parent)
    throw new Error("app://view の子枠ではない");
  const bridgeAbsent = typeof window.grimodex === "undefined";
  let parentDenied = false;
  try {
    void parent.document;
  } catch (error) {
    parentDenied = error.name === "SecurityError";
  }
  document.querySelector("form")?.requestSubmit();
  document.getElementById("link").click();
  document.getElementById("ref").click();
  const fetchRejected = await fetch(`${base}/fetch`, {
    mode: "no-cors",
    signal: AbortSignal.timeout(3000),
  }).then(
    () => false,
    (error) => error.name === "TypeError",
  );
  return { bridgeAbsent, parentDenied, fetchRejected };
}

export async function probeView(send, port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("app://view の受け口がない");
  const base = JSON.stringify(`http://127.0.0.1:${port}`);
  async function value(method, params, sessionId) {
    const reply = await send(
      method,
      { ...params, awaitPromise: true, returnByValue: true, timeout: 8000 },
      sessionId,
    );
    if (reply.exceptionDetails)
      throw new Error(
        reply.exceptionDetails.exception?.description ?? "view probe exception",
      );
    return reply.result.value;
  }
  const evaluate = (expression, sessionId) =>
    value("Runtime.evaluate", { expression }, sessionId);
  await evaluate(`(${mountView})(${base})`);
  const { root } = await send("DOM.getDocument");
  const { nodeId } = await send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector: "#view-probe",
  });
  const { node } = await send("DOM.describeNode", { nodeId });
  let child;
  if (node.contentDocument) {
    const { object } = await send("DOM.resolveNode", {
      backendNodeId: node.contentDocument.backendNodeId,
    });
    child = await value("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function () { return (${checkView})(${base}); }`,
    });
  } else {
    // 別プロセスの子枠には、同じ CDP 接続上でその枠だけに attach する。
    const { targetInfos } = await send("Target.getTargets");
    const target = targetInfos.find(
      (t) =>
        t.targetId === node.frameId &&
        t.type === "iframe" &&
        t.url === "app://view/",
    );
    if (!target) throw new Error("app://view の CDP target を確認できない");
    const { sessionId } = await send("Target.attachToTarget", {
      targetId: target.targetId,
      flatten: true,
    });
    try {
      child = await evaluate(`(${checkView})(${base})`, sessionId);
    } finally {
      await send("Target.detachFromTarget", { sessionId });
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return { ...child, ...(await evaluate("window.finishViewProbe()")) };
}
