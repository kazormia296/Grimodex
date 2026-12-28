import assert from "node:assert/strict";
import dgram from "node:dgram";
import net from "node:net";
import test from "node:test";
import vm from "node:vm";

import fs from "node:fs";
import http2 from "node:http2";
import os from "node:os";
import path from "node:path";

import { settlesWithin } from "./process-tree.mjs";
import { mountView, withViewObserver } from "./view-probe.mjs";
import { startCanary, startCtlSocket, startDohCanary, startHttp } from "./observers.mjs";

const canBind = (port, kind) => new Promise((resolve) => {
  if (kind === "udp") {
    const socket = dgram.createSocket("udp4");
    socket.once("error", () => resolve(false));
    socket.bind(port, "127.0.0.1", () => socket.close(() => resolve(true)));
  } else {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  }
});

test("canary の close は TCP と UDP の socket を実際に閉じる（同じ port を再び bind できる）", async () => {
  const canary = await startCanary("p", "127.0.0.1");
  assert.equal(canary.bound, true);
  assert.equal(await canBind(canary.port, "tcp"), false);
  await canary.close();
  assert.equal(await canBind(canary.port, "tcp"), true);
  assert.equal(await canBind(canary.port, "udp"), true);
});

test("bind できない address の canary は bound=false で、run を止めない", async () => {
  const canary = await startCanary("x", "192.0.2.123", { attempts: 2 });
  assert.equal(canary.bound, false);
  assert.ok(canary.error);
  await canary.close();
});

test("http と ctl の受け口は listen の error を reject し、close で port を閉じる", async () => {
  const httpd = await startHttp();
  const ctl = await startCtlSocket();
  await Promise.all([httpd.close(), ctl.close()]);
  assert.equal(await canBind(httpd.port, "tcp"), true);
  assert.equal(await canBind(ctl.port, "tcp"), true);
});

test("静的ページの受け口は陽性対照とデータなしの接続を別に数え、例外でも閉じる", async () => {
  const result = await withViewObserver(async (port) => {
    await new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.end());
      socket.once("error", reject);
      socket.once("close", resolve);
    });
    return { port };
  });
  assert.deepEqual(result.viewNetwork, { control: 1, connections: 1 });
  assert.equal(await canBind(result.port, "tcp"), true);
  let failedPort;
  await assert.rejects(
    withViewObserver((port) => {
      failedPort = port;
      throw new Error("stop");
    }),
    /stop/,
  );
  assert.equal(await canBind(failedPort, "tcp"), true);
});

// CDP と同じく、親に渡す関数だけを別の環境で実行する。
function viewReceiver() {
  const source = { postMessage() {} };
  let receive, timeout, load;
  const frame = {
    contentWindow: source,
    style: {},
    addEventListener: (_, handler) => (load = handler),
    remove() {},
  };
  const window = {
    grimodex: {},
    addEventListener: (_, handler) => (receive = handler),
    removeEventListener() {},
  };
  const ready = vm.runInNewContext(`(${mountView})("http://127.0.0.1:1234")`, {
    window,
    document: { createElement: () => frame, body: { append: () => load() } },
    location: { host: "bundle" },
    setTimeout: (handler) => (timeout = handler),
    clearTimeout() {},
  });
  return {
    ready,
    timeout,
    send: (data, origin = "null") => receive({ source, origin, data }),
    finish: () => globalThis.structuredClone(window.finishViewProbe()),
  };
}

test("静的ページは初回の高さ 0 の後も正の高さを要求する", async () => {
  const probe = viewReceiver();
  probe.send({ type: "height", height: 0 });
  probe.send({ type: "height", height: 243 });
  await probe.ready;
  probe.send({ type: "open-link", url: "http://127.0.0.1:1234/link" });
  probe.send({ type: "open-ref", ref: "scene:1" });
  assert.deepEqual(probe.finish(), {
    signals: ["height", "open-link", "open-ref"],
    invalidSignals: 0,
  });

  const pending = viewReceiver();
  pending.send({ type: "height", height: 0 });
  pending.timeout();
  await assert.rejects(pending.ready, /render timeout/);
});

test("初回も枠の origin と合図の形を検査し、時間切れでも本文を残さない", async () => {
  for (const [data, origin] of [
    [{ type: "height", height: 0 }, "app://view"],
    [{ type: "height", height: 0, html: "private" }],
    [{ type: "height", height: "0" }],
    [{ type: "height", height: -1 }],
  ]) {
    const probe = viewReceiver();
    probe.send(data, origin);
    probe.timeout();
    await assert.rejects(probe.ready, (error) => {
      assert.match(error.message, /render timeout: .*"type":"height"/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(probe.finish().invalidSignals, 1);
  }
});

test("静的ページは契約外の合図を全て数え、種類と欄名だけを残す", async () => {
  const probe = viewReceiver();
  probe.send({ type: "height", height: 0 });
  probe.send({ type: "height", height: 0 });
  probe.send({ type: "height", height: 600 });
  await probe.ready;
  probe.send({ type: "height", height: 0 });
  probe.send({ type: "height", height: 601 });
  probe.send({ type: "open-ref", ref: "scene:1" }, "app://view");
  probe.send({ type: "open-link", url: "private", html: "body" });
  probe.send(null);
  probe.send("private");
  assert.deepEqual(probe.finish(), {
    signals: ["height"],
    invalidSignals: 7,
    invalidSignalShapes: [
      ...Array(3).fill({ type: "height", keys: ["type", "height"] }),
      { type: "open-ref", keys: ["type", "ref"] },
      { type: "open-link", keys: ["type", "url", "html"] },
      { type: "null", keys: [] },
      { type: "string", keys: [] },
    ],
  });
});

test("DoH の canary の close は開いたままの http2 の session があっても有限で終わる", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "gps-doh-"));
  let doh;
  try { doh = await startDohCanary(work); } catch { t.skip("openssl が無い"); return; }
  const client = http2.connect(`https://127.0.0.1:${doh.port}`, { rejectUnauthorized: false });
  client.on("error", () => {});
  await new Promise((resolve) => client.once("connect", resolve));
  // client の session を開いたまま server を閉じる（session を壊さなければ close は session の終わりまで待つ）
  assert.equal(await settlesWithin(doh.close(), 3000), true);
  client.destroy();
  fs.rmSync(work, { recursive: true, force: true });
});
