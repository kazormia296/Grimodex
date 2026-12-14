// Linux / Node 22、desktop と native のビルド後にリポジトリ直下から:
// TMPDIR="$PWD/.artifacts" node scripts/local-ci-xvfb.mjs node electron/scripts/h2-panel-window.mjs
// Xvfb は必ず外側。内側にはその表示の socket だけを渡し、外部への経路を作らない。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright";
import { rootDir } from "./build.mjs";
import { closeElectronAppWithDiagnostics } from "./close-electron-app.mjs";
import { invokeOk, waitUntil } from "./product-journey-harness.mjs";
import { configureWorkspace } from "./product-journeys.mjs";
import {
  createCodexEntryThroughUi,
  createFolderThroughUi,
  createSceneInFolderThroughUi,
  openPanel,
  rows,
} from "./codex-entity-relation-product-journey.mjs";

const model = "h2:latest";
const harness = { invokeOk, waitUntil };
const observationMs = 3000;
const proxy = "http://127.0.0.1:1";

async function isolatedRun(order) {
  const { DISPLAY, XAUTHORITY, GRIMODEX_NODE_PATH } = process.env;
  assert.equal(
    process.env.GRIMODEX_LOCAL_CI_XVFB,
    "1",
    "use local-ci-xvfb.mjs",
  );
  assert.match(DISPLAY, /^:\d+$/);
  const socket = `/tmp/.X11-unix/X${DISPLAY.slice(1)}`;
  const native = await realpath(
    GRIMODEX_NODE_PATH || "electron/native/grimodex-node/grimodex-node.node",
  );
  assert.ok(native.startsWith(`${rootDir}/`) && native.endsWith(".node"));
  const tmp = await mkdtemp(path.join(rootDir, ".h2-"));
  try {
    // Chromium の起動引数は製品の NC-1 が置き換える。proxy や DNS の設定だけに頼らない。
    execFileSync(
      "bwrap",
      [
        "--unshare-user",
        "--unshare-net",
        "--unshare-pid",
        "--unshare-ipc",
        "--die-with-parent",
        "--ro-bind",
        "/usr",
        "/usr",
        "--symlink",
        "usr/bin",
        "/bin",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib",
        "/lib64",
        "--ro-bind",
        "/etc",
        "/etc",
        "--ro-bind",
        "/sys",
        "/sys",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--ro-bind",
        socket,
        socket,
        "--ro-bind",
        XAUTHORITY,
        "/tmp/Xauthority",
        "--ro-bind",
        rootDir,
        rootDir,
        "--bind",
        tmp,
        tmp,
        "--chdir",
        rootDir,
        "--ro-bind",
        process.execPath,
        "/node",
        "/node",
        import.meta.filename,
        "--inside",
        order,
      ],
      {
        stdio: "inherit",
        env: {
          PATH: "/usr/bin",
          LANG: "ja_JP.UTF-8",
          HOME: tmp,
          TMPDIR: tmp,
          XDG_RUNTIME_DIR: tmp,
          DISPLAY,
          XAUTHORITY: "/tmp/Xauthority",
          ELECTRON_OZONE_PLATFORM_HINT: "x11",
          GRIMODEX_NODE_PATH: native,
          GRIMODEX_USER_DATA_DIR: path.join(tmp, "user"),
          HTTP_PROXY: proxy,
          HTTPS_PROXY: proxy,
          ALL_PROXY: proxy,
          NO_PROXY: "127.0.0.1",
          http_proxy: proxy,
          https_proxy: proxy,
          all_proxy: proxy,
          no_proxy: "127.0.0.1",
        },
      },
    );
  } finally {
    await rm(tmp, { recursive: true });
  }
}

// モデル一覧などの照会は生成に数えない。応答は Grid の観測が済むまで止める。
async function fakeOllama() {
  const requests = [];
  const server = createServer((req, res) => {
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      let body = "";
      req.setEncoding("utf8").on("data", (part) => {
        body += part;
      });
      req.on("end", () => {
        const input = JSON.parse(body);
        assert.equal(input.model, model);
        // 「続きを書く」は省略可の引数でなく場面の本文を送る。
        assert.ok(input.stream && body.includes("H2-SEED"));
        requests.push(res);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders();
      });
      return;
    }
    const reply = {
      "/api/tags": { models: [{ name: model, model }] },
      "/api/ps": { models: [] },
      "/api/show": {
        capabilities: ["completion"],
        model_info: { "llama.context_length": 32768 },
      },
    }[req.url];
    res.writeHead(reply ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply ?? {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  assert.notEqual(port, 11434);
  return {
    endpoint: `http://127.0.0.1:${port}`,
    requests,
    release() {
      for (const res of requests) {
        if (!res.writableEnded)
          res.end(
            'data: {"choices":[{"delta":{"content":"H2-RESULT"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          );
      }
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function close(app) {
  const child = app.process();
  await closeElectronAppWithDiagnostics(app, app.windows()[0], "H2");
  assert.deepEqual([child.exitCode, child.signalCode], [0, null]);
}

// 別窓からの保存と競合した場合も、記録後に一時作品だけを画面から破棄する。
async function discardOnCloseFailure(page) {
  const dialog = page.getByTestId("close-save-failure-dialog");
  try {
    await dialog.waitFor({ timeout: 20000 });
  } catch (error) {
    if (page.isClosed()) return;
    throw error;
  }
  console.log(JSON.stringify({ closeFailure: await dialog.innerText() }));
  await dialog.getByRole("button", { name: "破棄して終了" }).click();
}

async function launch() {
  const app = await _electron.launch({
    executablePath: path.join(rootDir, "node_modules/electron/dist/electron"),
    args: [
      "--ozone-platform=x11",
      "--password-store=basic",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      `--proxy-server=${proxy}`,
      path.join(rootDir, "dist-electron/main.cjs"),
    ],
    timeout: 30000,
  });
  try {
    const page = await app.firstWindow({ timeout: 30000 });
    assert.equal(
      await app.evaluate(({ app }) => app.getPath("userData")),
      process.env.GRIMODEX_USER_DATA_DIR,
    );
    await ready(page);
    return { app, page };
  } catch (error) {
    await close(app);
    throw error;
  }
}

async function ready(page) {
  page.setDefaultTimeout(10000);
  await page.waitForFunction(() => globalThis.grimodex?.shell === "electron");
  // Playwright 既定の全ページ常時フォーカスをやめ、実際の窓の移動を観測する。
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
}

async function focus(app, page) {
  const win = await app.browserWindow(page);
  await win.evaluate((window) => window.focus());
  await page.waitForFunction(() => globalThis.document.hasFocus());
  return win.evaluate((window) => window.webContents.id);
}

async function panel(app, main, id, separate) {
  const header = main.locator(`[data-slot-panel="${id}"] [data-panel-header]`);
  if (!(await header.isVisible())) {
    const toggle = main.getByTestId("panel-toggle-root").getByRole("button");
    await toggle.click();
    await main.getByTestId(`panel-toggle-item-${id}`).press("Space");
    await toggle.click();
  }
  await header.waitFor();
  if (!separate) return main;
  const parent = await focus(app, main);
  await header
    .getByText(id === "grid" ? "グリッド" : "マトリクス", { exact: true })
    .click({ button: "right" });
  const [page] = await Promise.all([
    app.waitForEvent("window", { timeout: 15000 }),
    main.getByTestId(`panel-ctx-open-window-${id}`).click(),
  ]);
  await ready(page);
  assert.notEqual(await focus(app, page), parent);
  assert.equal(
    await main.evaluate(() => globalThis.document.hasFocus()),
    false,
  );
  return page;
}

async function watch(page, selector) {
  return page.evaluateHandle((selector) => {
    const { document, MutationObserver, Element } = globalThis;
    const data = { added: 0, blur: 0, messages: [] };
    const blur = (event) => {
      if (event.target.matches?.(selector)) data.blur++;
    };
    document.addEventListener("blur", blur, true);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          data.added +=
            Number(node.matches(selector)) +
            node.querySelectorAll(selector).length;
        }
      }
      for (const node of document.querySelectorAll(
        "[data-sonner-toast], [role=alert]",
      )) {
        const text = node.innerText.trim();
        if (text && !data.messages.includes(text)) data.messages.push(text);
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      observer.disconnect();
      document.removeEventListener("blur", blur, true);
      return data;
    };
  }, selector);
}

async function matrix(app, main, separate, scene, snapshot) {
  const page = await panel(app, main, "matrix", separate);
  const row = (title) =>
    page.getByTestId("mx-body").getByText(title, { exact: true });
  const cell = row(scene.title)
    .locator("xpath=../..")
    .locator('[data-testid^="mx-cell-"]');
  await cell.waitFor();
  for (const [target, name, selector] of [
    [
      row(scene.title),
      "Add beat to this scene",
      'input[placeholder="Beat の内容…"]',
    ],
    [cell, "Add beat (with @H2)", 'input[placeholder="Beat の内容…"]'],
    [
      row("H2-Chapter"),
      "Add scene to H2-Chapter",
      'textarea[placeholder="あらすじを入力…"]',
    ],
  ]) {
    const field = page.locator(selector);
    assert.equal(await field.count(), 0);
    const observer = await watch(page, selector);
    await target.click({ button: "right" });
    const button = page.getByRole("button", { name, exact: true });
    await button.click();
    await button.waitFor({ state: "detached" });
    await delay(observationMs);
    const trace = await observer.evaluate((finish) => finish());
    const visible = await field.isVisible();
    const initial = visible ? await field.inputValue() : null;
    const focused =
      visible &&
      (await field.evaluate((el) => el === el.ownerDocument.activeElement));
    console.log(
      JSON.stringify({
        separate,
        name,
        ...trace,
        visible,
        initial,
        focused,
        db: await snapshot(),
      }),
    );
    if (name.startsWith("Add scene"))
      assert.ok(visible && focused && trace.added === 1);
    if (visible) {
      await page.keyboard.press("Escape");
      await field.waitFor({ state: "detached" });
    }
  }
}

async function grid(app, main, separate, scene, snapshot, ai, order) {
  const page = await panel(app, main, "grid", separate);
  const card = page.locator(`[data-grid-scene-id="${scene.id}"]`);
  const add = card.getByRole("button", { name: "＋ Beat を追加" });
  const selector = 'textarea[placeholder^="Beat を入力"]';
  const field = card.locator(selector);
  const toolbar = main.getByRole("status").filter({ hasText: "破棄" });
  const accept = toolbar.getByRole("button", { name: /反映/ });
  await card.waitFor();
  if (!(await add.isVisible()))
    await card.getByRole("tab", { name: /^Beat/ }).click();
  await add.waitFor();

  const before = ai.requests.length;
  const count = () => ai.requests.length - before;
  const trace = await watch(page, selector);
  const other = separate ? await watch(main, selector) : null;
  const result = { separate, order, before: await snapshot() };
  async function enterBeat() {
    await focus(app, page);
    await add.click();
    await delay(observationMs);
    result.open = await field.isVisible();
    if (result.open) {
      await field.fill(`${separate ? "panel" : "main"}-${order}`);
      result.input = await field.inputValue();
      result.draft = await snapshot();
    }
  }
  async function startAi() {
    await focus(app, main);
    // Grid 表示中、エディタ全体の中心には下部バーが重なることがある。
    await scene.editor.getByText("H2-SEED", { exact: true }).click();
    await main.keyboard.press("End");
    await main.keyboard.press("Control+Shift+Space");
    await main.getByRole("button", { name: "続きを書く", exact: true }).click();
    const prompt = main.getByPlaceholder("追加の指示（省略可）");
    result.openAtSubmit = await field.isVisible();
    result.atSubmit = await snapshot();
    await prompt.press("Enter");
    await delay(observationMs);
    result.openAfterSubmit = await field.isVisible();
    result.afterSubmit = await snapshot();
    result.generating = await toolbar.allInnerTexts();
  }
  if (order === "grid-first") {
    await enterBeat();
    assert.ok(result.open, "Grid control before AI");
    await startAi();
  } else {
    await startAi();
    assert.equal(count(), 1, "AI control before Grid");
    await enterBeat();
  }
  if (await field.isVisible()) {
    await focus(app, page);
    await field.press("Enter");
    await delay(observationMs);
  }
  result.requests = count();
  result.held = await snapshot();
  if (count()) {
    assert.ok(await accept.isDisabled());
    ai.release();
    await waitUntil(() => accept.isEnabled(), "fixed response", 10000, 100);
    await focus(app, main);
    result.preview = await toolbar.innerText();
    await toolbar.getByRole("button", { name: /破棄/ }).click();
    await toolbar.waitFor({ state: "detached" });
  }
  await delay(observationMs);
  assert.equal(count(), result.requests, "late request");
  result.after = await snapshot();
  result.grid = await trace.evaluate((finish) => finish());
  if (other) result.main = await other.evaluate((finish) => finish());
  console.log(JSON.stringify(result).replaceAll(scene.id, "<scene>"));
  if (await field.isVisible()) await field.press("Escape");
  if (order === "ai-first") {
    await focus(app, page);
    await add.click();
    await field.waitFor({ timeout: observationMs });
    await field.press("Escape");
    await field.waitFor({ state: "detached" });
  }
}

async function run(order) {
  assert.equal(process.execPath, "/node");
  const links = JSON.parse(execFileSync("ip", ["-j", "link", "show"]));
  assert.deepEqual(
    links.map((link) => link.ifname),
    ["lo"],
  );
  assert.ok(links[0].flags.includes("UP"));
  console.error(
    "H2",
    order,
    process.env.DISPLAY,
    links[0].ifname,
    links[0].flags,
  );
  const ai = await fakeOllama();
  try {
    await configureWorkspace(
      { launch, close, invokeOk },
      path.join(process.env.HOME, "work"),
    );
    const setup = await launch();
    try {
      await openPanel(setup.page, "codex", "codex-header-title");
      await createCodexEntryThroughUi(harness, setup.page, {
        name: "H2",
        summary: "H2-ITEM",
      });
      await invokeOk(setup.page, "save_ai_settings", {
        settings: {
          ...(await invokeOk(setup.page, "get_ai_settings")),
          provider: "ollama",
          model,
          ollamaEndpoint: ai.endpoint,
        },
      });
    } finally {
      await close(setup.app);
    }
    const { app, page } = await launch();
    try {
      const window = await app.browserWindow(page);
      await window.evaluate((win) => win.setSize(1600, 1000));
      await openPanel(page, "scenes", "scenes-panel");
      assert.equal(
        (await invokeOk(page, "get_ai_settings")).ollamaEndpoint,
        ai.endpoint,
      );
      const folder = await createFolderThroughUi(harness, page, "H2-Chapter");
      const scene = await createSceneInFolderThroughUi(harness, page, {
        folderId: folder.id,
        title: "H2-Scene",
      });
      const read = async () => {
        const [row] = await rows(
          harness,
          page,
          "SELECT title, content, unplaced_beats_doc AS beats, version FROM tree_nodes WHERE project_id = ? AND id = ? AND node_type = 'scene'",
          [scene.projectId, scene.id],
        );
        return row;
      };
      await scene.editor.click();
      await page.keyboard.type("H2-SEED");
      const seed = await waitUntil(async () => {
        const row = await read();
        return row.content?.includes("H2-SEED") && row;
      }, "seed autosave");
      scene.title = seed.title;
      const ids = new Map();
      async function snapshot() {
        const row = await read();
        const beats = JSON.parse(row.beats).map(({ id, ...beat }) => {
          if (!ids.has(id)) ids.set(id, ids.size + 1);
          return { id: ids.get(id), ...beat };
        });
        return {
          sameBody: row.content === seed.content,
          beats,
          version: row.version,
        };
      }
      for (const separate of [false, true]) {
        await focus(app, page);
        await grid(app, page, separate, scene, snapshot, ai, order);
        if (order === "grid-first") {
          await focus(app, page);
          await matrix(app, page, separate, scene, snapshot);
        }
      }
    } catch (error) {
      console.error(error);
      throw error;
    } finally {
      ai.release();
      await Promise.all([discardOnCloseFailure(page), close(app)]);
    }
  } finally {
    await ai.close();
  }
}

if (process.argv[2] === "--inside") await run(process.argv[3]);
else {
  // 別窓の自動保存競合を逆順の観測に持ち越さない。
  for (const order of ["grid-first", "ai-first"]) await isolatedRun(order);
}
