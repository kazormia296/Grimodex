import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import yaml from "js-yaml";

import { stripScopeGate, unwrapIf } from "./ci-change-scope.test-support.mjs";
import { closeElectronAppWithDiagnostics } from "../electron/scripts/close-electron-app.mjs";
import { FIXED_PRODUCT_JOURNEY_SHARDS } from "../electron/scripts/product-journey-shards.mjs";
import {
  digestProductJourneyCatalog,
  PRODUCT_JOURNEY_CATALOG,
} from "../electron/scripts/product-journey-catalog.mjs";
import {
  createProductJourneyJournal,
  createProductJourneyHarness,
  classifyDbusAddress,
  inspectProductJourneyDbusEnvironment,
  invokeOk,
  isMainProcessErrorMessage,
  killProcessTree,
  NARRATIVE_MAINTENANCE_NONCE_ENV,
  NARRATIVE_MAINTENANCE_OWNER_TOKEN,
  NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV,
  NARRATIVE_MAINTENANCE_FRESHNESS_HOLD_PROJECT_ENV,
  NARRATIVE_MAINTENANCE_RECEIPT_EVENT,
  NARRATIVE_MAINTENANCE_RECEIPT_MAX_BYTES,
  NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
  NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
  NARRATIVE_MAINTENANCE_HELD_FRESHNESS_MAX_BYTES,
  NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
  NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_TYPE,
  NARRATIVE_MAINTENANCE_HELD_FRESHNESS_TYPE,
  PRODUCT_JOURNEY_PROCESS_EXIT_EVIDENCE,
  assertNarrativeMaintenanceCiReceipt,
  assertNarrativeMaintenanceCiHeldFreshnessReceipt,
  expectedNarrativeMaintenanceCiReceipt,
  readNarrativeMaintenanceCiHeldFreshness,
  narrativeMaintenanceReceiptRoot,
  MAIN_PROCESS_NOISE_ALLOWLIST,
  ProductJourneyOperationTimeoutError,
  runWithLaneWatchdog,
  timeoutAbortReason,
  waitUntil,
  withOperationTimeout,
} from "../electron/scripts/product-journey-harness.mjs";
import {
  assertSingleCreatedNode,
  awaitCreatedNodes,
  clickCreateMenuItem,
  configureWorkspace,
  createFolderScopeAnchor,
  createFolderThroughUi,
  createSceneThroughUi,
  PRODUCT_JOURNEYS,
  runProductJourneys,
  selectCreatedNodes,
  selectPersistedFolderScopeAnchor,
  writeNoteAndAssertAutosave,
} from "../electron/scripts/product-journeys.mjs";
import {
  NARRATIVE_MAINTENANCE_FAULT_ENV,
  waitForProcessExit,
} from "../electron/scripts/narrative-maintenance-product-journeys.mjs";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const execFile = promisify(execFileCallback);

test("folder scope anchor waits for the new folder's persisted rename", () => {
  const existing = new Set(["older-folder"]);
  const title = "Product Journey Folder";
  const rows = [
    { id: "older-folder", title },
    { id: "new-folder", title: "Part.1" },
  ];
  assert.equal(selectPersistedFolderScopeAnchor(rows, existing, title), null);
  rows[1].title = title;
  assert.deepEqual(selectPersistedFolderScopeAnchor(rows, existing, title), {
    id: "new-folder",
    title,
  });
});

// A click that Playwright reports as failed can still have been handled by the
// app, which then has created the node. Repeating the click creates a second
// node whose create entry stays in the undo history. These tests drive the real
// helpers with fake Playwright and harness objects; no Electron is started.

function clickTimeout() {
  return new Error(
    "locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for getByRole('menuitem')",
  );
}

/** A clock whose sleeps advance time by exactly the requested amount. */
function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  };
}

const OPEN_CREATE_MENU = 'open button[title="新規作成"]';

function createMenuFakes(clickResults) {
  const results = [...clickResults];
  const calls = [];
  return {
    calls,
    header: {
      locator: (selector) => ({
        click: async () => {
          calls.push(`open ${selector}`);
        },
      }),
    },
    page: {
      getByRole: (role, { name }) => ({
        click: async ({ timeout }) => {
          calls.push(`click ${role} ${name} ${timeout}`);
          const result = results.shift();
          if (result instanceof Error) throw result;
        },
      }),
      keyboard: {
        press: async (key) => {
          calls.push(`press ${key}`);
        },
      },
    },
  };
}

/**
 * Just enough of the scenes panel and of the db_execute bridge for the create
 * helpers. Every menu item click creates a node, like the real app;
 * `afterMenuItemClick` can then make that click fail or create more nodes.
 */
function createFakeTreeUi({
  existing = [],
  afterMenuItemClick = () => undefined,
  onEditorLoaded = () => undefined,
  renameInputVisible = false,
  noteSavedStatus = true,
  persistNoteBody = true,
} = {}) {
  const nodes = existing.map((node) => ({
    projectId: "project-1",
    title: "",
    content: "",
    ...node,
  }));
  const calls = [];
  let created = 0;
  const addNode = (nodeType) => {
    created += 1;
    const node = {
      id: `${nodeType}-created-${created}`,
      nodeType,
      projectId: "project-1",
      title: nodeType === "scene" ? "シーン 2" : "Part.1",
      content: "",
    };
    nodes.push(node);
    return node;
  };
  let typedTitle = null;
  const renameInput = {
    waitFor: async () => {
      if (!renameInputVisible) throw new Error("rename input is not visible");
    },
    fill: async (value) => {
      typedTitle = value;
    },
    press: async () => {
      if (typedTitle !== null) nodes.at(-1).title = typedTitle;
    },
  };
  let typedBody = "";
  const editor = {
    waitFor: async () => undefined,
    click: async () => undefined,
    filter: ({ hasText }) => ({
      waitFor: async () => assert.equal(typedBody, hasText),
    }),
  };
  const editorSurface = {
    waitFor: async () => {
      await onEditorLoaded({ addNode });
    },
    locator: () => ({ first: () => editor }),
    getByText(text, options) {
      assert.equal(text, "保存済み");
      assert.deepEqual(options, { exact: true });
      return { isVisible: async () => noteSavedStatus };
    },
  };
  const header = {
    waitFor: async () => undefined,
    locator: () => ({
      click: async () => {
        calls.push("open-menu");
      },
    }),
  };
  let clicks = 0;
  const page = {
    locator(selector) {
      if (selector.startsWith("[data-panel-header]")) return header;
      if (selector.includes('data-droptarget-id="scenes-panel"')) {
        return renameInput;
      }
      if (selector.includes("data-editor-loaded-document-id")) {
        return { last: () => editorSurface };
      }
      throw new Error(`unexpected selector ${selector}`);
    },
    getByRole: (_role, { name }) => ({
      click: async () => {
        clicks += 1;
        calls.push(`click ${name}`);
        const node = addNode(
          {
            "新しいシーン": "scene",
            "新しいノート": "note",
            "新しいフォルダー": "folder",
          }[name],
        );
        await afterMenuItemClick({ clickIndex: clicks, node, addNode });
      },
    }),
    keyboard: {
      press: async (key) => {
        calls.push(`press ${key}`);
      },
      insertText: async (value) => {
        typedBody = value;
        assert.equal(nodes.at(-1).nodeType, "note");
        if (persistNoteBody) {
          nodes.at(-1).content = JSON.stringify({ text: value });
        }
      },
    },
  };
  const harness = {
    invokeOk: async (_page, command, { sql, params }) => {
      assert.equal(command, "db_execute");
      const nodeType = /node_type = '(\w+)'/u.exec(sql)?.[1] ?? params[0];
      return {
        rows: nodes
          .filter((node) => node.nodeType === nodeType)
          .filter((node) => !sql.includes("AND id = ?") || node.id === params[0])
          .reverse()
          .map(({ id, projectId, title, content }) => ({
            id,
            projectId,
            title,
            content,
          })),
      };
    },
    waitUntil: async (predicate, label) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const value = await predicate();
        if (value) return value;
      }
      throw new Error(`timeout waiting for ${label}`);
    },
  };
  return {
    harness,
    page,
    calls,
    nodeIds: (nodeType) =>
      nodes.filter((node) => node.nodeType === nodeType).map((node) => node.id),
    clickCalls: () => calls.filter((call) => call.startsWith("click ")),
  };
}

test("note autosave requires saved status and the new note's SQLite body", async () => {
  const saved = createFakeTreeUi({
    existing: [{ id: "old-note", nodeType: "note" }],
  });
  assert.equal(
    await writeNoteAndAssertAutosave(saved.harness, saved.page),
    "note-created-1",
  );

  for (const options of [{ noteSavedStatus: false }, { persistNoteBody: false }]) {
    const incomplete = createFakeTreeUi(options);
    await assert.rejects(
      writeNoteAndAssertAutosave(incomplete.harness, incomplete.page),
      /timeout waiting for note autosave in SQLite and editor/,
    );
  }
});

test("created node selection compares ids as strings in the given order", () => {
  const existing = new Set(["1", "scene-old"]);
  const rows = [{ id: 3 }, { id: "scene-old" }, { id: 1 }, { id: "scene-new" }];
  assert.deepEqual(selectCreatedNodes(rows, existing), [
    { id: 3 },
    { id: "scene-new" },
  ]);
  assert.deepEqual(selectCreatedNodes(undefined, existing), []);
});

test("one UI create action must add exactly one node and names the ids otherwise", () => {
  const only = { id: "scene-a" };
  assert.equal(assertSingleCreatedNode([only], "scene"), only);
  assert.throws(
    () => assertSingleCreatedNode([], "folder"),
    /exactly one folder node, but none exists/,
  );
  assert.throws(
    () =>
      assertSingleCreatedNode([{ id: "scene-b" }, { id: "scene-a" }], "scene"),
    /exactly one scene node, but 2 new ones exist: scene-b, scene-a/,
  );
});

test("awaitCreatedNodes polls within its bound and stops at the first node", async () => {
  const clock = fakeClock();
  const sleeps = [];
  const recordedClock = {
    now: clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      await clock.sleep(ms);
    },
  };
  let asked = 0;
  const appearsOnThirdAsk = async () => (++asked >= 3 ? [{ id: "late" }] : []);
  assert.deepEqual(
    await awaitCreatedNodes(appearsOnThirdAsk, {
      settleMs: 1_000,
      pollMs: 250,
      ...recordedClock,
    }),
    [{ id: "late" }],
  );
  assert.equal(asked, 3);
  assert.deepEqual(sleeps, [250, 250]);

  // Never appearing: ask until the deadline, clamping the last sleep to it.
  const never = async () => {
    asked += 1;
    return [];
  };
  asked = 0;
  sleeps.length = 0;
  const startedAt = clock.now();
  assert.equal(
    await awaitCreatedNodes(never, {
      settleMs: 1_000,
      pollMs: 300,
      ...recordedClock,
    }),
    null,
  );
  assert.deepEqual(sleeps, [300, 300, 300, 100]);
  assert.equal(asked, 5);
  assert.equal(clock.now() - startedAt, 1_000);

  // It always asks once, even when there is no time to settle.
  asked = 0;
  assert.equal(
    await awaitCreatedNodes(never, { settleMs: 0, ...recordedClock }),
    null,
  );
  assert.equal(asked, 1);

  // Not knowing whether the node exists must not look like "not created".
  const readError = new Error("db_execute rejected: database is locked");
  await assert.rejects(
    awaitCreatedNodes(async () => {
      throw readError;
    }, recordedClock),
    (error) => error === readError,
  );
});

test("a click reported as failed is not repeated once its node exists", async (t) => {
  const log = t.mock.method(console, "log", () => undefined);
  const fakes = createMenuFakes([clickTimeout()]);
  let asked = 0;
  // The node is persisted a moment after Playwright gave up on the click.
  const findCreatedNodes = async () =>
    ++asked < 2 ? [] : [{ id: "scene-new" }];

  const created = await clickCreateMenuItem(
    fakes.header,
    fakes.page,
    "新しいシーン",
    { findCreatedNodes, settle: fakeClock() },
  );

  assert.deepEqual(created, [{ id: "scene-new" }]);
  assert.deepEqual(fakes.calls, [
    OPEN_CREATE_MENU,
    "click menuitem 新しいシーン 5000",
  ]);
  assert.match(
    log.mock.calls[0].arguments[0],
    /"新しいシーン": click reported as failed on attempt 1 \(locator\.click: Timeout 5000ms exceeded\.\) but the node exists \(scene-new\); not retrying$/u,
  );
});

test("a failed click is retried after Escape when no node appears within the bound", async () => {
  const fakes = createMenuFakes([clickTimeout(), undefined]);
  let asked = 0;
  const findCreatedNodes = async () => {
    asked += 1;
    return [];
  };

  assert.equal(
    await clickCreateMenuItem(fakes.header, fakes.page, "新しいフォルダー", {
      findCreatedNodes,
      settle: fakeClock(),
    }),
    null,
  );

  assert.deepEqual(fakes.calls, [
    OPEN_CREATE_MENU,
    "click menuitem 新しいフォルダー 5000",
    "press Escape",
    OPEN_CREATE_MENU,
    "click menuitem 新しいフォルダー 5000",
  ]);
  // The default 1.5 s window is polled every 250 ms, both ends included.
  assert.equal(asked, 7);
});

test("the last click error is rethrown only after every attempt found no node", async () => {
  const errors = [1, 2, 3, 4].map((n) => new Error(`click ${n} failed`));
  const fakes = createMenuFakes(errors);

  await assert.rejects(
    clickCreateMenuItem(fakes.header, fakes.page, "新しいシーン", {
      findCreatedNodes: async () => [],
      settle: fakeClock(),
    }),
    (error) => error === errors[3],
  );

  assert.equal(
    fakes.calls.filter((call) => call === OPEN_CREATE_MENU).length,
    4,
  );
  assert.equal(fakes.calls.filter((call) => call === "press Escape").length, 3);
});

test("the last attempt also accepts the node of the click it reported as failed", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const errors = [1, 2, 3, 4].map((n) => new Error(`click ${n} failed`));
  const fakes = createMenuFakes(errors);
  // Only the fourth click's node ever shows up.
  const findCreatedNodes = async () =>
    fakes.calls.filter((call) => call.startsWith("click ")).length >= 4
      ? [{ id: "scene-late" }]
      : [];

  assert.deepEqual(
    await clickCreateMenuItem(fakes.header, fakes.page, "新しいシーン", {
      findCreatedNodes,
      settle: fakeClock(),
    }),
    [{ id: "scene-late" }],
  );
  assert.equal(fakes.calls.filter((call) => call === "press Escape").length, 3);
});

test("without a node finder a failed click is retried exactly as before", async () => {
  const recovered = createMenuFakes([clickTimeout(), undefined]);
  assert.equal(
    await clickCreateMenuItem(recovered.header, recovered.page, "新しいシーン"),
    null,
  );
  assert.deepEqual(recovered.calls, [
    OPEN_CREATE_MENU,
    "click menuitem 新しいシーン 5000",
    "press Escape",
    OPEN_CREATE_MENU,
    "click menuitem 新しいシーン 5000",
  ]);

  const errors = [1, 2, 3, 4].map((n) => new Error(`click ${n} failed`));
  const exhausted = createMenuFakes(errors);
  await assert.rejects(
    clickCreateMenuItem(exhausted.header, exhausted.page, "新しいシーン"),
    (error) => error === errors[3],
  );
  assert.equal(
    exhausted.calls.filter((call) => call === "press Escape").length,
    3,
  );
});

test("failing to open the menu or to read the nodes is not retried", async () => {
  const openError = new Error("menu button detached");
  await assert.rejects(
    clickCreateMenuItem(
      {
        locator: () => ({
          click: async () => {
            throw openError;
          },
        }),
      },
      createMenuFakes([]).page,
      "新しいシーン",
    ),
    (error) => error === openError,
  );

  const fakes = createMenuFakes([clickTimeout(), undefined]);
  const readError = new Error("db_execute rejected: database is locked");
  await assert.rejects(
    clickCreateMenuItem(fakes.header, fakes.page, "新しいシーン", {
      findCreatedNodes: async () => {
        throw readError;
      },
      settle: fakeClock(),
    }),
    (error) => error === readError,
  );
  assert.equal(fakes.calls.includes("press Escape"), false);
});

test("scene creation does not repeat a click that the app already handled", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const ui = createFakeTreeUi({
    existing: [{ id: "scene-old", nodeType: "scene" }],
    afterMenuItemClick: ({ clickIndex }) => {
      // Playwright gives up on the first click although the scene was created.
      if (clickIndex === 1) throw clickTimeout();
    },
  });

  const scene = await createSceneThroughUi(ui.harness, ui.page);

  assert.equal(scene.sceneId, "scene-created-1");
  assert.deepEqual(ui.clickCalls(), ["click 新しいシーン"]);
  assert.equal(ui.calls.includes("press Escape"), false);
  assert.deepEqual(ui.nodeIds("scene"), ["scene-old", "scene-created-1"]);
});

test("scene creation fails with the count and ids when one action adds two scenes", async () => {
  const ui = createFakeTreeUi({
    afterMenuItemClick: ({ addNode }) => {
      addNode("scene");
    },
  });

  await assert.rejects(
    createSceneThroughUi(ui.harness, ui.page),
    /exactly one scene node, but 2 new ones exist: scene-created-2, scene-created-1/,
  );
});

test("scene creation also catches a duplicate that lands while the editor loads", async () => {
  const ui = createFakeTreeUi({
    onEditorLoaded: ({ addNode }) => {
      addNode("scene");
    },
  });

  await assert.rejects(
    createSceneThroughUi(ui.harness, ui.page),
    /exactly one scene node, but 2 new ones exist/,
  );
});

test("folder creation does not repeat a click that the app already handled", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const ui = createFakeTreeUi({
    afterMenuItemClick: ({ clickIndex }) => {
      if (clickIndex === 1) throw clickTimeout();
    },
  });

  assert.deepEqual(await createFolderThroughUi(ui.harness, ui.page), {
    folderId: "folder-created-1",
    projectId: "project-1",
    title: "Part.1",
  });
  assert.deepEqual(ui.clickCalls(), ["click 新しいフォルダー"]);
  assert.deepEqual(ui.nodeIds("folder"), ["folder-created-1"]);
});

test("folder creation fails with the count and ids when one action adds two folders", async () => {
  const ui = createFakeTreeUi({
    afterMenuItemClick: ({ addNode }) => {
      addNode("folder");
    },
  });

  await assert.rejects(
    createFolderThroughUi(ui.harness, ui.page),
    /exactly one folder node, but 2 new ones exist: folder-created-2, folder-created-1/,
  );
});

test("folder scope anchor creation neither repeats a handled click nor accepts a duplicate", async (t) => {
  t.mock.method(console, "log", () => undefined);
  const handled = createFakeTreeUi({
    renameInputVisible: true,
    afterMenuItemClick: ({ clickIndex }) => {
      if (clickIndex === 1) throw clickTimeout();
    },
  });
  const anchor = await createFolderScopeAnchor(handled.harness, handled.page);
  assert.equal(anchor.id, "folder-created-1");
  assert.equal(anchor.title, "Product Journey Folder");
  assert.deepEqual(handled.clickCalls(), ["click 新しいフォルダー"]);
  assert.deepEqual(handled.nodeIds("folder"), ["folder-created-1"]);

  const doubled = createFakeTreeUi({
    renameInputVisible: true,
    afterMenuItemClick: ({ addNode }) => {
      addNode("folder");
    },
  });
  await assert.rejects(
    createFolderScopeAnchor(doubled.harness, doubled.page),
    /exactly one folder node, but 2 new ones exist/,
  );
});

async function read(relativePath) {
  return readFile(path.join(repoRoot, relativePath), "utf8");
}

function runCommands(job) {
  return job.steps
    .filter((step) => typeof step.run === "string")
    .map((step) => step.run)
    .join("\n");
}

test("Native lifecycle evidence preserves existing stderr classifications", () => {
  // Native records use E/P/J for returned-error/panic/non-panic JoinError.
  // Metadata cannot turn an already allowed retry into an extra CI failure.
  for (const cause of ["E", "P", "J"]) {
    const record = `[workspace-lifecycle-diag] ${JSON.stringify({
      version: 1,
      pid: 1,
      timestampMs: 1,
      producer: "freshness",
      cause,
      boundary: "handoff",
      site: null,
      revision: 3,
      state: "recovery-required",
      shutdownRequested: false,
      descriptorId: 1,
      owner: "Maintenance",
      rootOperationId: 1,
    })}`;
    assert.equal(isMainProcessErrorMessage(record), false);
    assert.equal(
      isMainProcessErrorMessage(`${record}\nactual worker failed`),
      true,
    );
  }
});

test("Native lifecycle evidence with a fixed code or a pump exit is not a stderr error", () => {
  // DR-MPS-12/13: a fixed NEX_ code on a handoff and the recovery-pump exits
  // are values-only metadata. Their words must not trip the stderr verdict.
  const base = {
    version: 1,
    pid: 1,
    timestampMs: 1,
    site: null,
    revision: 3,
    shutdownRequested: false,
    descriptorId: 1,
    owner: "Maintenance",
    rootOperationId: 1,
  };
  const line = (record) =>
    `[workspace-lifecycle-diag] ${JSON.stringify({ ...base, ...record })}`;
  const code = "NEX_C2ZC_SCHEDULER_LIVENESS_CYCLE_STALE";
  const records = [
    line({
      producer: "freshness",
      cause: "E",
      boundary: "handoff",
      state: "recovery-required",
      code,
    }),
  ];
  for (const exit of [
    "transition-pending",
    "binding-unproven",
    "authority-unopened",
    "admission-pending",
    "no-actionable-descriptor",
  ]) {
    for (const withCode of [false, true]) {
      records.push(
        line({
          producer: "recovery-pump",
          cause: "D",
          boundary: "recovery-pump",
          state: "ready",
          exit,
          ...(withCode ? { code } : {}),
        }),
      );
    }
  }
  for (const record of records) {
    assert.equal(isMainProcessErrorMessage(record), false, record);
    assert.equal(
      isMainProcessErrorMessage(`${record}\nactual worker failed`),
      true,
    );
  }
});

test("package.json exposes the runner and canonical product journey contracts", async () => {
  const packageJson = JSON.parse(await read("package.json"));
  assert.equal(
    packageJson.scripts["electron:product-journeys"],
    "node electron/scripts/product-journeys.mjs",
  );
  assert.ok(
    packageJson.scripts["test:product-journey-contracts"]
      .split(/\s+/)
      .includes("scripts/product-journey-mcp-client.test.mjs"),
    "canonical product journey contracts must include the MCP client tests",
  );
  assert.ok(
    packageJson.scripts["test:product-journey-contracts"]
      .split(/\s+/)
      .includes("scripts/codex-entity-relation-product-journey.test.mjs"),
    "canonical product journey contracts must include the NIR-1 Entity/Relation journey",
  );
  for (const file of [
    "scripts/chronicle-extraction-product-journey.test.mjs",
    "scripts/chronicle-edited-apply-product-journey.test.mjs",
    "scripts/chronicle-current-scene-product-journey.test.mjs",
    "scripts/mastra-agent-turn-product-journey.test.mjs",
  ]) {
    assert.ok(
      packageJson.scripts["test:product-journey-contracts"]
        .split(/\s+/)
        .includes(file),
      `canonical product journey contracts must include ${file}`,
    );
  }
});

test("D-Bus address classification never exposes or contacts unsupported addresses", async () => {
  const sessionAddress =
    "tcp:host=198.51.100.17,port=4312,noncefile=never-log-this";
  const systemAddress = "autolaunch:guid=never-log-this";
  assert.deepEqual(classifyDbusAddress(undefined), {
    presence: "absent",
    transport: "other",
    syntax: "unsupported/unknown",
  });
  assert.deepEqual(classifyDbusAddress(""), {
    presence: "empty",
    transport: "other",
    syntax: "unsupported/unknown",
  });
  assert.deepEqual(
    classifyDbusAddress(
      "unix:path=%2Frun%2Fuser%2F1000%2Fbus,guid=0123456789abcdef0123456789abcdef",
    ),
    {
      presence: "present",
      transport: "local-unix",
      syntax: "valid-supported-subset",
    },
  );
  assert.deepEqual(classifyDbusAddress("unix:path=relative"), {
    presence: "present",
    transport: "local-unix",
    syntax: "invalid",
  });
  assert.deepEqual(
    classifyDbusAddress("unix:path=/run/user/1000/bus;tcp:host=remote"),
    {
      presence: "present",
      transport: "local-unix",
      syntax: "unsupported/unknown",
    },
  );

  let invoked = false;
  const state = await inspectProductJourneyDbusEnvironment(
    {
      DBUS_SESSION_BUS_ADDRESS: sessionAddress,
      DBUS_SYSTEM_BUS_ADDRESS: systemAddress,
    },
    {
      execFile: () => {
        invoked = true;
        throw new Error("unsupported address must not be contacted");
      },
    },
  );
  assert.equal(invoked, false);
  assert.deepEqual(state.sessionBus, {
    presence: "present",
    transport: "network",
    syntax: "unsupported/unknown",
    availability: "unprobed/unknown",
    retirement: "not-started",
  });
  assert.deepEqual(state.systemBus, {
    presence: "present",
    transport: "autolaunch",
    syntax: "unsupported/unknown",
    availability: "unprobed/unknown",
  });
  assert.equal(JSON.stringify(state).includes("never-log-this"), false);
  assert.equal(JSON.stringify(state).includes("198.51.100.17"), false);
});

test("D-Bus query uses a private local address and waits for the owned child close", async () => {
  const address =
    "unix:path=%2Frun%2Fuser%2F1000%2Fprivate-probe.sock,guid=0123456789abcdef0123456789abcdef";
  let command;
  let trackedChild;
  const state = await inspectProductJourneyDbusEnvironment(
    {
      DBUS_SESSION_BUS_ADDRESS: address,
      DBUS_SYSTEM_BUS_ADDRESS: "unix:path=/run/dbus/system_bus_socket",
    },
    {
      execFile(executable, args, options, callback) {
        command = { executable, args, options };
        const child = new EventEmitter();
        child.kill = () => true;
        process.nextTick(() => {
          callback(
            null,
            "method return time=1 sender=org.freedesktop.DBus -> :1.1 serial=2 reply_serial=1\n   boolean true\n",
            "",
          );
          child.emit("close", 0, null);
        });
        return child;
      },
      trackChild: (child) => {
        trackedChild = child;
      },
    },
  );

  assert.equal(command.executable, "dbus-send");
  assert.deepEqual(command.args, [
    "--session",
    "--dest=org.freedesktop.DBus",
    "--print-reply",
    "--reply-timeout=1000",
    "/org/freedesktop/DBus",
    "org.freedesktop.DBus.NameHasOwner",
    "string:org.freedesktop.DBus",
  ]);
  assert.equal(JSON.stringify(command.args).includes(address), false);
  assert.deepEqual(Object.keys(command.options.env).sort(), [
    "DBUS_SESSION_BUS_ADDRESS",
    "LANG",
    "PATH",
  ]);
  assert.equal(command.options.env.DBUS_SESSION_BUS_ADDRESS, address);
  assert.equal(command.options.maxBuffer, 1_024);
  assert.ok(trackedChild);
  assert.equal(state.sessionBus.availability, "available");
  assert.equal(state.sessionBus.retirement, "closed");
  assert.equal(state.systemBus.availability, "unprobed/unknown");
  assert.equal(JSON.stringify(state).includes(address), false);
  assert.equal(JSON.stringify(state).includes("boolean true"), false);

  const rejected = await inspectProductJourneyDbusEnvironment(
    { DBUS_SESSION_BUS_ADDRESS: address },
    {
      execFile(_executable, _args, _options, callback) {
        const child = new EventEmitter();
        process.nextTick(() => {
          callback(
            new Error("private child failure"),
            "",
            `Connection refused: ${address}`,
          );
          child.emit("close", 1, null);
        });
        return child;
      },
    },
  );
  assert.equal(rejected.sessionBus.availability, "connection rejected");
  assert.equal(JSON.stringify(rejected).includes(address), false);
});

test("D-Bus probe requires both callback and close in either event order", async () => {
  const reply =
    "method return time=1 sender=org.freedesktop.DBus -> :1.1 serial=2 reply_serial=1\n   boolean true\n";
  for (const order of ["close-first", "callback-first"]) {
    const child = new EventEmitter();
    child.kill = () => true;
    let callback;
    let retirement;
    let ownerRetained = true;
    let settled = false;
    const statePromise = inspectProductJourneyDbusEnvironment(
      { DBUS_SESSION_BUS_ADDRESS: "unix:abstract=grimodex-order-test" },
      {
        execFile(_executable, _args, _options, childCallback) {
          callback = childCallback;
          return child;
        },
        trackChild(_child, childRetirement) {
          retirement = childRetirement;
          childRetirement.then(() => {
            ownerRetained = false;
          });
        },
      },
    );
    statePromise.then(() => {
      settled = true;
    });

    if (order === "close-first") {
      child.emit("close", 0, null);
      await new Promise(setImmediate);
      assert.equal(settled, false);
      assert.equal(ownerRetained, true);
      callback(null, reply, "");
    } else {
      callback(null, reply, "");
      await new Promise(setImmediate);
      assert.equal(settled, false);
      assert.equal(ownerRetained, true);
      child.emit("close", 0, null);
    }

    const state = await statePromise;
    await retirement;
    assert.equal(state.sessionBus.availability, "available");
    assert.equal(state.sessionBus.retirement, "closed");
    assert.equal(ownerRetained, false);
  }
});

test("D-Bus NameHasOwner false reply is unavailable", async () => {
  const state = await inspectProductJourneyDbusEnvironment(
    { DBUS_SESSION_BUS_ADDRESS: "unix:abstract=grimodex-no-owner-test" },
    {
      execFile(_executable, _args, _options, callback) {
        const child = new EventEmitter();
        process.nextTick(() => {
          child.emit("close", 0, null);
          callback(
            null,
            "method return time=1 sender=org.freedesktop.DBus -> :1.1 serial=2 reply_serial=1\n   boolean false\n",
            "",
          );
        });
        return child;
      },
    },
  );
  assert.equal(state.sessionBus.availability, "unavailable endpoint");
  assert.equal(state.sessionBus.retirement, "closed");
});

test("only the first Linux Actions journey opts into the configure D-Bus probe", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "journey-dbus-runner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalog = [{ id: "first-case" }, { id: "second-case" }];
  const journeys = catalog.map((entry) => ({
    ...entry,
    run: async () => undefined,
  }));
  const harnessOptions = [];

  await runProductJourneys({
    createHarness: (options) => {
      harnessOptions.push(options);
      return {
        finalizeDiagnostics: async () => undefined,
        dispose: async () => undefined,
      };
    },
    journeys,
    catalog,
    artifactJourneys: [],
    assertArtifacts: async () => [],
    expectedCatalogDigest: digestProductJourneyCatalog(catalog),
    environment: { GITHUB_ACTIONS: "true" },
    root,
    resultsPath: "results.json",
  });

  assert.deepEqual(
    harnessOptions.map(({ probeDbusAtFirstConfigure, journeyId }) => ({
      probeDbusAtFirstConfigure,
      journeyId,
    })),
    [
      {
        probeDbusAtFirstConfigure: process.platform === "linux",
        journeyId: "first-case",
      },
      { probeDbusAtFirstConfigure: false, journeyId: "second-case" },
    ],
  );
});

test("first configure launch records redacted D-Bus state before Electron launch", async (t) => {
  const rawAddress = "tcp:host=198.51.100.23,port=4312,secret=never-log-this";
  const priorAddress = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS = rawAddress;
  const events = [];
  const originalInfo = console.info;
  console.info = (...args) => events.push(args.join(" "));
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    probeDbusAtFirstConfigure: true,
    journeyId: "editor-persistence",
    electronLauncher: {
      launch: async () => {
        events.push("electron-launch");
        return app;
      },
    },
    closeApp: async () => mainStderr.emit("end"),
  });
  t.after(async () => {
    console.info = originalInfo;
    if (priorAddress === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS;
    else process.env.DBUS_SESSION_BUS_ADDRESS = priorAddress;
    await rm(harness.tmpRoot, { recursive: true, force: true });
  });

  const launched = await harness.launch("configure");
  await harness.close(launched.app, launched.page, "configure");
  await harness.finalizeDiagnostics();

  assert.equal(events[1], "electron-launch");
  assert.match(events[0], /"phase":"configure"/u);
  assert.match(events[0], /"journeyId":"editor-persistence"/u);
  assert.match(events[0], /"transport":"network"/u);
  assert.equal(events.join(" ").includes(rawAddress), false);
  assert.equal(events.join(" ").includes("never-log-this"), false);
});

test("D-Bus harness retains an exit-first child until close is verified", async (t) => {
  const previousAddress = process.env.DBUS_SESSION_BUS_ADDRESS;
  process.env.DBUS_SESSION_BUS_ADDRESS =
    "unix:abstract=grimodex-exit-close-stalled-test";
  const signals = [];
  let child;
  let disposed = false;
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    probeDbusAtFirstConfigure: true,
    dbusExecFile(_executable, _args, _options) {
      child = new EventEmitter();
      child.kill = (signal) => {
        signals.push(signal);
        return true;
      };
      process.nextTick(() => child.emit("exit", 0, null));
      return child;
    },
    electronLauncher: {
      launch: async () => {
        throw new Error("Electron must not launch before probe retirement");
      },
    },
  });
  t.after(async () => {
    if (!disposed) {
      await harness.dispose({
        success: false,
        name: "dbus-exit-close-stalled",
      });
    }
    if (previousAddress === undefined) {
      delete process.env.DBUS_SESSION_BUS_ADDRESS;
    } else {
      process.env.DBUS_SESSION_BUS_ADDRESS = previousAddress;
    }
    await rm(harness.tmpRoot, { recursive: true, force: true });
  });

  await assert.rejects(
    harness.launch("configure"),
    /D-Bus probe client retirement was not verified/u,
  );
  assert.ok(child);
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  await harness.dispose({
    success: false,
    name: "dbus-exit-close-stalled",
  });
  disposed = true;
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL", "SIGTERM", "SIGKILL"]);
});

test("D-Bus probe refuses to claim retirement when the child never closes", async () => {
  const signals = [];
  let trackedChild;
  const state = await inspectProductJourneyDbusEnvironment(
    { DBUS_SESSION_BUS_ADDRESS: "unix:abstract=grimodex-unclosed-test" },
    {
      execFile() {
        const child = new EventEmitter();
        child.kill = (signal) => {
          signals.push(signal);
          return true;
        };
        return child;
      },
      trackChild: (child) => {
        trackedChild = child;
      },
    },
  );

  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.ok(trackedChild);
  assert.equal(state.sessionBus.availability, "unprobed/unknown");
  assert.equal(state.sessionBus.retirement, "unverified");
});

test("D-Bus cancellation terminates only the probe child and remains unknown", async () => {
  const controller = new AbortController();
  const signals = [];
  const address = "unix:abstract=grimodex-test-bus";
  const statePromise = inspectProductJourneyDbusEnvironment(
    { DBUS_SESSION_BUS_ADDRESS: address },
    {
      signal: controller.signal,
      execFile(_executable, _args, _options, callback) {
        const child = new EventEmitter();
        child.kill = (signal) => {
          signals.push(signal);
          process.nextTick(() => {
            callback(
              Object.assign(new Error("private failure"), {
                code: "ABORT_ERR",
              }),
              "",
              "",
            );
            child.emit("close", null, signal);
          });
          return true;
        };
        process.nextTick(() => controller.abort("test-cancel"));
        return child;
      },
    },
  );
  const state = await statePromise;
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(state.sessionBus.availability, "unprobed/unknown");
  assert.equal(state.sessionBus.retirement, "closed");
  assert.equal(JSON.stringify(state).includes(address), false);
});

const RECEIPT_NONCE = "00000000-0000-4000-8000-000000000001";
const RECEIPT_STALE_NONCE = "00000000-0000-4000-8000-000000000002";
const HELD_FRESHNESS_REQUEST_NONCE = "00000000-0000-4000-8000-000000000003";
const HELD_FRESHNESS_INITIAL_REQUEST_NONCE =
  "00000000-0000-4000-8000-000000000006";
const INTERRUPTED_RECEIPT_NONCE = "00000000-0000-4000-8000-000000000011";

function canonicalReceiptText(value) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(value).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ),
  );
}

function boundProcessExitEvidence(child, exitCode, signalCode) {
  const evidence = { exitCode, signalCode };
  Object.defineProperty(evidence, PRODUCT_JOURNEY_PROCESS_EXIT_EVIDENCE, {
    configurable: false,
    enumerable: false,
    value: child,
    writable: false,
  });
  return Object.freeze(evidence);
}

function childProcessStub({ stdout = null, stderr = null, pid = 1234 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = () => {
    child.killed = true;
    return true;
  };
  return child;
}

async function seedActiveLaneReceipt(env) {
  const expected = expectedNarrativeMaintenanceCiReceipt(env);
  if (!expected) return;
  const nonceDir = path.join(
    env.GRIMODEX_USER_DATA_DIR,
    NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
    expected.nonce,
  );
  await mkdir(nonceDir, { recursive: true });
  await writeFile(
    path.join(nonceDir, "receipt.json"),
    canonicalReceiptText(expected),
    { mode: 0o600 },
  );
}

function createActiveLaneHarness({
  artifactRoot,
  childProcess,
  closeApp,
  page: suppliedPage,
}) {
  const page = suppliedPage ?? {
    isClosed: () => false,
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => childProcess,
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    launchTimeoutMs: 1_000,
    operationTimeoutMs: 1_000,
    electronLauncher: {
      launch: async ({ env }) => {
        await seedActiveLaneReceipt(env);
        return app;
      },
    },
    closeApp,
  });
  return { app, harness, page };
}

async function readRetainedDiagnostics(artifactRoot, artifactName) {
  return JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        artifactName,
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
}

function canonicalValueText(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalValueText(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalValueText(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function createPromiseBarrier() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function awaitPromiseBarrierBeforeOperationSettles(barrier, operation, label) {
  return new Promise((resolve, reject) => {
    barrier.promise.then(resolve);
    operation.then(
      () =>
        reject(new Error(`${label} settled before its launcher-start barrier`)),
      (error) =>
        reject(
          new Error(`${label} settled before its launcher-start barrier`, {
            cause: error,
          }),
        ),
    );
  });
}

async function awaitPromiseBarrier(barrier, label, timeoutMs) {
  let timerId;
  try {
    await Promise.race([
      barrier.promise,
      new Promise((_, reject) => {
        timerId = setTimeout(
          () =>
            reject(new Error(`${label} did not settle within ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

function heldFreshnessReceipt(
  sequence = 1,
  nonce = RECEIPT_NONCE,
  requestNonce = HELD_FRESHNESS_REQUEST_NONCE,
  phase = "held-freshness-file",
  requestedAt = "1970-01-01T00:00:00.000Z",
  observedAt = requestedAt,
  freshnessHoldProjectId = "project-hold",
) {
  const state = {
    authorityId: "authority-1",
    generation: 1,
    freshnessHoldProjectId,
    heldProjectId: freshnessHoldProjectId,
    projects: [],
    marker: null,
  };
  const stateDigest = `sha256:${createHash("sha256")
    .update(canonicalValueText(state), "utf8")
    .digest("hex")}`;
  return {
    version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
    type: NARRATIVE_MAINTENANCE_HELD_FRESHNESS_TYPE,
    nonce,
    requestNonce,
    phase,
    requestedAt,
    sequence,
    observedAt,
    monotonicObservedAtMs: sequence,
    workspaceBinding: { authorityId: "authority-1", generation: 1 },
    freshness: {
      cycleGeneration: sequence + 1,
      requestBarrierCycleGeneration: sequence,
      requestPublishedAtMs: Math.max(0, Date.parse(requestedAt) + sequence),
      cycleStartedAtMs: Math.max(1, Date.parse(requestedAt) + sequence + 1),
      observedAtMs: Math.max(1, Date.parse(requestedAt) + sequence + 1),
      inFlight: false,
      hasMore: false,
      noWrite: true,
      heldProjectId: freshnessHoldProjectId,
      cutoverNotReady: freshnessHoldProjectId !== null,
      wakePending: false,
      timerScheduled: false,
      nextCycleGuardStateDigest: null,
    },
    state: { ...state, stateDigest },
    stateDigest,
  };
}

const HELD_FRESHNESS_STUCK_LAUNCH_TIMEOUT_MS = 3_000;
// before-request の再検証が終わった後の受領書の待ち（deadline）。実時間の待ちは
// 受領書が見えた時点で終わるので、余裕を持たせても成功経路は遅くならない。
const HELD_FRESHNESS_FILE_LAUNCH_TIMEOUT_MS = 3_000;
// 受領書の検査が理由を述べて拒むことを確かめる試験の launch 待ち。短いと、遅い
// runner で検査より先に electron-launch の timeout が切れ、拒む理由が
// ProductJourneyOperationTimeoutError に化ける。拒む検査は即座に終わるので、
// 余裕を持たせても試験は遅くならない。
const RECEIPT_REJECTION_LAUNCH_TIMEOUT_MS = 3_000;
// 受領書が「無い」「書きかけ」の拒みは deadline（launchTimeoutMs）の満了で起きるため、
// 長くすると試験が待つ。launch 自体の timeout は避けつつ、待ちを短く保つ。
const RECEIPT_DEADLINE_REJECTION_LAUNCH_TIMEOUT_MS = 500;
const HELD_FRESHNESS_BEFORE_REQUEST_BARRIER_TIMEOUT_MS = 2_500;
const HELD_FRESHNESS_BEFORE_REQUEST_BARRIER_ITERATION_TIMEOUT_MS = 250;
const HELD_FRESHNESS_BEFORE_REQUEST_BARRIER_POLL_INTERVAL_MS = 10;
const HUNG_SCREENSHOT_CAPTURE_TIMEOUT_MS = 5_000;
const HUNG_SCREENSHOT_STUB_TIMEOUT_MS = 1_000;
const HUNG_SCREENSHOT_ATTEMPT_TIMEOUT_MS =
  HUNG_SCREENSHOT_CAPTURE_TIMEOUT_MS - HUNG_SCREENSHOT_STUB_TIMEOUT_MS;
const HUNG_SCREENSHOT_CAPTURE_COMPLETION_TIMEOUT_MS = 2_000;
// The Electron contract worker runs alongside many independent test workers
// in the full acceptance command. Keep these test-only budgets above the
// journal/receipt setup cost without changing the product watchdogs.
const LOADED_ELECTRON_LANE_TIMEOUT_MS = 1_000;
const LOADED_ELECTRON_OPERATION_TIMEOUT_MS = 3_000;
const LOADED_ELECTRON_BARRIER_TIMEOUT_MS = 5_000;
const HANGING_CLEANUP_TIMEOUT_MS = 500;

async function awaitHeldFreshnessBeforeRequestBarrier(
  harness,
  {
    phase,
    requestNonce,
    workspaceBinding,
    timeoutMs = HELD_FRESHNESS_BEFORE_REQUEST_BARRIER_TIMEOUT_MS,
  },
) {
  const requestPath = path.join(
    harness.receiptRoot,
    RECEIPT_NONCE,
    NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
  );
  const nonceDir = path.dirname(requestPath);
  const journalPhase = `${phase}/before-request`;
  let lastObservation = `root=${harness.receiptRoot}; request=unobserved`;

  try {
    await waitUntil(
      async () => {
        let request;
        try {
          request = JSON.parse(await readFile(requestPath, "utf8"));
        } catch (error) {
          if (error?.code === "ENOENT") {
            lastObservation = `root=${harness.receiptRoot}; request=missing`;
            return false;
          }
          throw error;
        }
        const requestMatches =
          request?.nonce === RECEIPT_NONCE &&
          request?.requestNonce === requestNonce &&
          request?.phase === phase &&
          canonicalValueText(request?.workspaceBinding) ===
            canonicalValueText(workspaceBinding);

        let journalEntries;
        try {
          journalEntries = (await readFile(harness.journalPath, "utf8"))
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
        } catch (error) {
          if (error?.code === "ENOENT") {
            lastObservation = `root=${harness.receiptRoot}; request=${requestMatches}; journal=missing`;
            return false;
          }
          throw error;
        }
        const reverifyCompleted = journalEntries.some(
          (entry) =>
            entry.operation === "receipt-revalidate" &&
            entry.phase === journalPhase &&
            entry.status === "completed",
        );
        const temporaryEntries = (await readdir(nonceDir)).filter((name) =>
          name.endsWith(".tmp"),
        );
        lastObservation =
          `root=${harness.receiptRoot}; request=${requestMatches}; ` +
          `reverify=${reverifyCompleted}; temporary=${temporaryEntries.join(",") || "none"}`;
        return (
          requestMatches && reverifyCompleted && temporaryEntries.length === 0
        );
      },
      `held-Freshness before-request barrier for ${phase}`,
      timeoutMs,
      HELD_FRESHNESS_BEFORE_REQUEST_BARRIER_POLL_INTERVAL_MS,
      {
        iterationTimeoutMs: Math.min(
          HELD_FRESHNESS_BEFORE_REQUEST_BARRIER_ITERATION_TIMEOUT_MS,
          timeoutMs,
        ),
      },
    );
  } catch (error) {
    throw new Error(
      `held-Freshness before-request barrier failed for ${phase}: ${lastObservation}`,
      { cause: error },
    );
  }

  // Let the completed journal write and the reverify continuation settle
  // before publishing the deliberately stuck temp artifact.
  await new Promise((resolve) => setImmediate(resolve));
}

test("maintenance receipt contract is nonce-bound and exact", () => {
  const env = {
    CI: "true",
    [NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV]: NARRATIVE_MAINTENANCE_OWNER_TOKEN,
    [NARRATIVE_MAINTENANCE_NONCE_ENV]: RECEIPT_NONCE,
  };
  const expected = expectedNarrativeMaintenanceCiReceipt(env);
  assert.deepEqual(expected, {
    version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
    type: NARRATIVE_MAINTENANCE_RECEIPT_EVENT,
    nonce: RECEIPT_NONCE,
    active: true,
    setup: null,
    freshness: null,
    freshnessHoldProjectId: null,
    fault: null,
    trigger: null,
    isPackaged: false,
    nativeAck: true,
  });
  assert.deepEqual(
    assertNarrativeMaintenanceCiReceipt(expected, expected),
    expected,
  );
  const heldExpected = expectedNarrativeMaintenanceCiReceipt({
    ...env,
    [NARRATIVE_MAINTENANCE_FRESHNESS_HOLD_PROJECT_ENV]: "project-hold",
  });
  assert.equal(heldExpected.freshnessHoldProjectId, "project-hold");
  assert.equal(Object.hasOwn(heldExpected, "ownerToken"), false);

  for (const [label, candidate] of [
    ["missing", null],
    ["wrong nonce", { ...expected, nonce: RECEIPT_STALE_NONCE }],
    ["mismatch", { ...expected, trigger: "dependency-gap" }],
    ["owner token leak", { ...expected, ownerToken: "secret" }],
  ]) {
    assert.throws(
      () => assertNarrativeMaintenanceCiReceipt(candidate, expected),
      new RegExp(
        label === "missing"
          ? "receipt"
          : label === "wrong nonce"
            ? "nonce"
            : label === "owner token leak"
              ? "owner.*token"
              : label.replace(" ", ".*"),
        "i",
      ),
    );
  }
});

test("production env does not require an active maintenance receipt", () => {
  const expected = expectedNarrativeMaintenanceCiReceipt({ CI: "true" });
  assert.equal(expected, null);
  assert.throws(
    () =>
      assertNarrativeMaintenanceCiReceipt(
        {
          version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
          type: NARRATIVE_MAINTENANCE_RECEIPT_EVENT,
          nonce: RECEIPT_NONCE,
          active: true,
          setup: null,
          freshness: null,
          fault: null,
          trigger: null,
          isPackaged: false,
          nativeAck: true,
        },
        expected,
      ),
    /unexpected/i,
  );
});

test("held-Freshness receipt is exact, digest-bound, nonce-bound, and size-bounded", () => {
  const receipt = heldFreshnessReceipt();
  assert.deepEqual(
    assertNarrativeMaintenanceCiHeldFreshnessReceipt(receipt, RECEIPT_NONCE, 1),
    receipt,
  );
  assert.ok(
    Buffer.byteLength(canonicalValueText(receipt), "utf8") <=
      NARRATIVE_MAINTENANCE_HELD_FRESHNESS_MAX_BYTES,
  );
  for (const [label, candidate] of [
    ["wrong nonce", { ...receipt, nonce: RECEIPT_STALE_NONCE }],
    ["sequence gap", { ...receipt, sequence: 2 }],
    ["extra field", { ...receipt, path: "/tmp/secret" }],
    [
      "unguarded timer",
      {
        ...receipt,
        freshness: { ...receipt.freshness, timerScheduled: true },
      },
    ],
  ]) {
    assert.throws(
      () =>
        assertNarrativeMaintenanceCiHeldFreshnessReceipt(
          candidate,
          RECEIPT_NONCE,
          1,
        ),
      label === "wrong nonce"
        ? /header|nonce/i
        : label === "sequence gap"
          ? /sequence.*contiguous|gap/i
          : label === "extra field"
            ? /unexpected|extra/i
            : label === "unguarded timer"
              ? /freshness|timer|unguarded/i
              : new RegExp(label.replace(" ", ".*"), "i"),
    );
  }
  const heldReceipt = heldFreshnessReceipt(
    1,
    RECEIPT_NONCE,
    HELD_FRESHNESS_REQUEST_NONCE,
    "held-freshness-held",
    "1970-01-01T00:00:00.000Z",
    "1970-01-01T00:00:00.000Z",
    "project-hold",
  );
  assert.equal(
    assertNarrativeMaintenanceCiHeldFreshnessReceipt(
      heldReceipt,
      RECEIPT_NONCE,
      1,
    ).freshness.heldProjectId,
    "project-hold",
  );
  assert.throws(
    () =>
      assertNarrativeMaintenanceCiHeldFreshnessReceipt(
        {
          ...heldReceipt,
          freshness: { ...heldReceipt.freshness, cutoverNotReady: false },
        },
        RECEIPT_NONCE,
        1,
      ),
    /freshness/i,
  );
});

// 受領書を temp に書いてから rename で公開する。product の writer と同じく、
// harness は公開前の途中状態を最終ファイルとして見ない。
async function publishHeldFreshnessReceiptAtomically(finalPath, receipt) {
  const temporaryPath = `${finalPath}.tmp`;
  await writeFile(temporaryPath, canonicalValueText(receipt), { mode: 0o600 });
  await rename(temporaryPath, finalPath);
}

// 「file の held-Freshness」の試験が共有する launch 済みの harness。launch の
// 予算は、遅い runner でも before-request の再検証の後の待ちが切れない余裕を持つ。
async function launchHeldFreshnessFileHarness(t) {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = RECEIPT_NONCE;
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => false,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => childProcessStub({ stdout: new EventEmitter() }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    launchTimeoutMs: HELD_FRESHNESS_FILE_LAUNCH_TIMEOUT_MS,
    electronLauncher: {
      launch: async ({ env }) => {
        const launchExpected = expectedNarrativeMaintenanceCiReceipt(env);
        assert.deepEqual(launchExpected, expected);
        await rename(
          stagedNonceDir,
          path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            launchExpected.nonce,
          ),
        );
        return app;
      },
    },
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await harness.dispose({ success: true, name: "held-freshness-file" });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    }
    if (previousNonce === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
    }
  });
  // Prepare fixture I/O outside the launch budget, keeping the receipt root
  // empty until the mock launcher atomically publishes the complete sequence.
  const expected = expectedNarrativeMaintenanceCiReceipt(process.env);
  const stagedNonceDir = path.join(
    harness.tmpRoot,
    "held-freshness-fixture",
    expected.nonce,
  );
  await mkdir(stagedNonceDir, { recursive: true, mode: 0o700 });
  await writeFile(
    path.join(stagedNonceDir, "receipt.json"),
    canonicalReceiptText(expected),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(
      stagedNonceDir,
      NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
    ),
    canonicalValueText({
      version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
      type: NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_TYPE,
      nonce: expected.nonce,
      requestNonce: HELD_FRESHNESS_INITIAL_REQUEST_NONCE,
      phase: "held-freshness-file",
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
      requestedAt: "1970-01-01T00:00:00.000Z",
    }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(stagedNonceDir, "held-freshness-0000000001.json"),
    canonicalValueText(
      heldFreshnessReceipt(
        1,
        RECEIPT_NONCE,
        HELD_FRESHNESS_INITIAL_REQUEST_NONCE,
      ),
    ),
    { mode: 0o600 },
  );
  const launched = await harness.launch("held-freshness-file");
  assert.equal(launched.heldFreshnessArtifact.receipt.sequence, 1);
  return { harness, launched };
}

test("harness accepts a file held-Freshness sequence independently of stdout", async (t) => {
  const { harness, launched } = await launchHeldFreshnessFileHarness(t);
  const firstHeldFreshnessPath = path.join(
    harness.receiptRoot,
    RECEIPT_NONCE,
    "held-freshness-0000000001.json",
  );
  const firstHeldFreshness = JSON.parse(
    await readFile(firstHeldFreshnessPath, "utf8"),
  );
  const initialRequest = JSON.parse(
    await readFile(
      path.join(
        harness.receiptRoot,
        RECEIPT_NONCE,
        NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
      ),
      "utf8",
    ),
  );
  await writeFile(
    firstHeldFreshnessPath,
    canonicalValueText({
      ...firstHeldFreshness,
      observedAt: "1970-01-01T00:00:00.003Z",
      freshness: {
        ...firstHeldFreshness.freshness,
        observedAtMs: firstHeldFreshness.freshness.observedAtMs + 1,
      },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    harness.awaitHeldFreshness(
      launched.app,
      "held-freshness-file/mutated-history",
      {
        previousSequence: 1,
        requestNonce: "00000000-0000-4000-8000-000000000007",
        authorityId: "authority-1",
        generation: 1,
        workspaceBinding: { authorityId: "authority-1", generation: 1 },
      },
    ),
    /changed|immutable|digest|sha/i,
  );
  await writeFile(
    firstHeldFreshnessPath,
    canonicalValueText(firstHeldFreshness),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(
      harness.receiptRoot,
      RECEIPT_NONCE,
      NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
    ),
    canonicalValueText(initialRequest),
    { mode: 0o600 },
  );
  await assert.rejects(
    harness.awaitHeldFreshness(
      launched.app,
      "held-freshness-file/missing-request-nonce",
      {
        previousSequence: 1,
        authorityId: "authority-1",
        generation: 1,
      },
    ),
    /caller-generated request nonce/i,
  );
  await assert.rejects(
    harness.awaitHeldFreshness(
      launched.app,
      "held-freshness-file/missing-previous-sequence",
      {
        requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
        authorityId: "authority-1",
        generation: 1,
        workspaceBinding: { authorityId: "authority-1", generation: 1 },
      },
    ),
    /previousSequence/i,
  );
  // harness が新しい request を公開し、before-request の再検証を終えるまで待つ。
  // 固定時間の待ちの後に request を読むと、遅い runner では harness が書く前の
  // 古い request（INITIAL の nonce）を読み、seq 1 と同じ requestNonce の
  // 受領書を書いて replay の検出に当たる。
  const freshWait = harness.awaitHeldFreshness(
    launched.app,
    "held-freshness-file/fresh",
    {
      previousSequence: 1,
      requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
      authorityId: "authority-1",
      generation: 1,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    },
  );
  try {
    await awaitHeldFreshnessBeforeRequestBarrier(harness, {
      phase: "held-freshness-file/fresh",
      requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    });
  } catch (error) {
    await freshWait.catch(() => undefined);
    throw error;
  }
  const secondReceipt = (async () => {
    const request = JSON.parse(
      await readFile(
        path.join(
          harness.receiptRoot,
          RECEIPT_NONCE,
          NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
        ),
        "utf8",
      ),
    );
    assert.equal(request.requestNonce, HELD_FRESHNESS_REQUEST_NONCE);
    await publishHeldFreshnessReceiptAtomically(
      path.join(
        harness.receiptRoot,
        RECEIPT_NONCE,
        "held-freshness-0000000002.json",
      ),
      heldFreshnessReceipt(
        2,
        RECEIPT_NONCE,
        request.requestNonce,
        request.phase,
        request.requestedAt,
        new Date().toISOString(),
      ),
    );
  })();
  const fresh = await freshWait;
  await secondReceipt;
  assert.equal(fresh.receipt.sequence, 2);
  assert.equal(
    (
      await harness.readHeldFreshness(
        launched.app,
        "held-freshness-file/fresh",
        {
          previousSequence: 1,
          requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
          authorityId: "authority-1",
          generation: 1,
          workspaceBinding: { authorityId: "authority-1", generation: 1 },
        },
      )
    ).receipt.sequence,
    2,
  );
  assert.equal(
    (
      await readNarrativeMaintenanceCiHeldFreshness(
        harness.receiptRoot,
        expectedNarrativeMaintenanceCiReceipt(process.env),
        "held-freshness-file/fresh",
        {
          previousSequence: 1,
          requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
          authorityId: "authority-1",
          generation: 1,
          workspaceBinding: { authorityId: "authority-1", generation: 1 },
        },
      )
    ).receipt.sequence,
    2,
  );
  const requestPath = path.join(
    harness.receiptRoot,
    RECEIPT_NONCE,
    NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
  );
  const request = JSON.parse(await readFile(requestPath, "utf8"));
  await writeFile(
    requestPath,
    canonicalValueText({
      ...request,
      requestedAt: "1970-01-01T00:00:01.000Z",
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    readNarrativeMaintenanceCiHeldFreshness(
      harness.receiptRoot,
      expectedNarrativeMaintenanceCiReceipt(process.env),
      "held-freshness-file/fresh",
      {
        previousSequence: 1,
        requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
        authorityId: "authority-1",
        generation: 1,
        workspaceBinding: { authorityId: "authority-1", generation: 1 },
      },
    ),
    /stale request|binding/i,
  );
  await harness.close(launched.app, launched.page, "held-freshness-file");
  assert.deepEqual(await readdir(harness.receiptRoot), []);
});

test("harness rejects a held-Freshness sequence that replays an earlier request nonce", async (t) => {
  const { harness, launched } = await launchHeldFreshnessFileHarness(t);
  const replayWait = harness.awaitHeldFreshness(
    launched.app,
    "held-freshness-file/replay",
    {
      previousSequence: 1,
      requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
      authorityId: "authority-1",
      generation: 1,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    },
  );
  try {
    await awaitHeldFreshnessBeforeRequestBarrier(harness, {
      phase: "held-freshness-file/replay",
      requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    });
  } catch (error) {
    await replayWait.catch(() => undefined);
    throw error;
  }
  // seq 1 と同じ（古い）requestNonce を echo する seq 2。新しい request の公開後に
  // 書くので、起動順の揺れに依存せず、duplicate/replay の検出だけで落ちる。
  const request = JSON.parse(
    await readFile(
      path.join(
        harness.receiptRoot,
        RECEIPT_NONCE,
        NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
      ),
      "utf8",
    ),
  );
  assert.equal(request.requestNonce, HELD_FRESHNESS_REQUEST_NONCE);
  await publishHeldFreshnessReceiptAtomically(
    path.join(
      harness.receiptRoot,
      RECEIPT_NONCE,
      "held-freshness-0000000002.json",
    ),
    heldFreshnessReceipt(
      2,
      RECEIPT_NONCE,
      HELD_FRESHNESS_INITIAL_REQUEST_NONCE,
      request.phase,
      request.requestedAt,
      new Date().toISOString(),
    ),
  );
  await assert.rejects(replayWait, /duplicate\/replay/);
});

test("harness tolerates the current held-Freshness temp until atomic rename", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = RECEIPT_NONCE;
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => false,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => childProcessStub({ stdout: new EventEmitter() }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    launchTimeoutMs: HELD_FRESHNESS_FILE_LAUNCH_TIMEOUT_MS,
    electronLauncher: {
      launch: async ({ env }) => {
        const expected = expectedNarrativeMaintenanceCiReceipt(env);
        const nonceDir = path.join(
          env.GRIMODEX_USER_DATA_DIR,
          NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
          expected.nonce,
        );
        await mkdir(nonceDir, { recursive: true });
        await writeFile(
          path.join(nonceDir, "receipt.json"),
          canonicalReceiptText(expected),
          { mode: 0o600 },
        );
        const request = {
          version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
          type: NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_TYPE,
          nonce: expected.nonce,
          requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
          phase: "held-freshness-temp",
          requestedAt: "1970-01-01T00:00:00.000Z",
          workspaceBinding: { authorityId: "authority-1", generation: 1 },
        };
        await writeFile(
          path.join(
            nonceDir,
            NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
          ),
          canonicalValueText(request),
          { mode: 0o600 },
        );
        const temporaryPath = path.join(
          nonceDir,
          "held-freshness-0000000001.json.tmp",
        );
        const finalPath = temporaryPath.slice(0, -4);
        await writeFile(
          temporaryPath,
          canonicalValueText(
            heldFreshnessReceipt(
              1,
              expected.nonce,
              request.requestNonce,
              request.phase,
              request.requestedAt,
            ),
          ),
          { mode: 0o600 },
        );
        setTimeout(() => {
          void rename(temporaryPath, finalPath);
        }, 25);
        return app;
      },
    },
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await harness.dispose({ success: true, name: "held-freshness-temp" });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    }
    if (previousNonce === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
    }
  });

  const launched = await harness.launch("held-freshness-temp");
  assert.equal(launched.heldFreshnessArtifact.receipt.sequence, 1);
  await harness.close(launched.app, launched.page, "held-freshness-temp");
});

test("harness retries only the current held-Freshness temp and reports a stuck temp", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = RECEIPT_NONCE;
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => false,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => childProcessStub({ stdout: new EventEmitter() }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    launchTimeoutMs: HELD_FRESHNESS_STUCK_LAUNCH_TIMEOUT_MS,
    electronLauncher: {
      launch: async ({ env }) => {
        const expected = expectedNarrativeMaintenanceCiReceipt(env);
        const nonceDir = path.join(
          env.GRIMODEX_USER_DATA_DIR,
          NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
          expected.nonce,
        );
        await mkdir(nonceDir, { recursive: true });
        await writeFile(
          path.join(nonceDir, "receipt.json"),
          canonicalReceiptText(expected),
          { mode: 0o600 },
        );
        await writeFile(
          path.join(
            nonceDir,
            NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE,
          ),
          canonicalValueText({
            version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
            type: NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_TYPE,
            nonce: expected.nonce,
            requestNonce: HELD_FRESHNESS_REQUEST_NONCE,
            phase: "held-freshness-retry",
            requestedAt: "1970-01-01T00:00:00.000Z",
            workspaceBinding: { authorityId: "authority-1", generation: 1 },
          }),
          { mode: 0o600 },
        );
        await writeFile(
          path.join(nonceDir, "held-freshness-0000000001.json"),
          canonicalValueText(heldFreshnessReceipt()),
          { mode: 0o600 },
        );
        return app;
      },
    },
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await harness.dispose({ success: true, name: "held-freshness-retry" });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    }
    if (previousNonce === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
    }
  });

  const launched = await harness.launch("held-freshness-retry");
  const nextRequestNonce = "00000000-0000-4000-8000-000000000004";
  const freshWait = harness.awaitHeldFreshness(
    launched.app,
    "held-freshness-retry",
    {
      previousSequence: 1,
      requestNonce: nextRequestNonce,
      authorityId: "authority-1",
      generation: 1,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    },
  );
  // before-request の再検証が終わる前に temp を置くと、再検証は「変わった」と
  // 判定する。stuck 側と同じ barrier で再検証完了後に書き込む。
  try {
    await awaitHeldFreshnessBeforeRequestBarrier(harness, {
      phase: "held-freshness-retry",
      requestNonce: nextRequestNonce,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    });
  } catch (error) {
    await freshWait.catch(() => undefined);
    throw error;
  }
  const transientWrite = (async () => {
    const nonceDir = path.join(harness.receiptRoot, RECEIPT_NONCE);
    const request = JSON.parse(
      await readFile(
        path.join(nonceDir, NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE),
        "utf8",
      ),
    );
    const temporaryPath = path.join(
      nonceDir,
      "held-freshness-0000000002.json.tmp",
    );
    await writeFile(
      temporaryPath,
      canonicalValueText(
        heldFreshnessReceipt(
          2,
          RECEIPT_NONCE,
          nextRequestNonce,
          request.phase,
          request.requestedAt,
          request.requestedAt,
        ),
      ),
      { mode: 0o600 },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await rename(temporaryPath, temporaryPath.slice(0, -4));
  })();
  const fresh = await freshWait;
  await transientWrite;
  assert.equal(fresh.receipt.sequence, 2);

  const stuckRequestNonce = "00000000-0000-4000-8000-000000000005";
  const stuckTempPath = path.join(
    harness.receiptRoot,
    RECEIPT_NONCE,
    "held-freshness-0000000003.json.tmp",
  );
  const stuckWait = harness.awaitHeldFreshness(
    launched.app,
    "held-freshness-retry/stuck",
    {
      previousSequence: 2,
      requestNonce: stuckRequestNonce,
      authorityId: "authority-1",
      generation: 1,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    },
  );
  try {
    await awaitHeldFreshnessBeforeRequestBarrier(harness, {
      phase: "held-freshness-retry/stuck",
      requestNonce: stuckRequestNonce,
      workspaceBinding: { authorityId: "authority-1", generation: 1 },
    });
  } catch (error) {
    await stuckWait.catch(() => undefined);
    throw error;
  }
  const stuckWrite = (async () => {
    const nonceDir = path.dirname(stuckTempPath);
    const request = JSON.parse(
      await readFile(
        path.join(nonceDir, NARRATIVE_MAINTENANCE_HELD_FRESHNESS_REQUEST_FILE),
        "utf8",
      ),
    );
    await writeFile(
      stuckTempPath,
      canonicalValueText(
        heldFreshnessReceipt(
          3,
          RECEIPT_NONCE,
          stuckRequestNonce,
          request.phase,
          request.requestedAt,
          request.requestedAt,
        ),
      ),
      { mode: 0o600 },
    );
  })();
  await assert.rejects(stuckWait, /partial\/stuck/i);
  await stuckWrite;
  await rm(stuckTempPath, { force: true });
  await harness.close(launched.app, launched.page, "held-freshness-retry");
  assert.deepEqual(await readdir(harness.receiptRoot), []);
});

test("file receipt is accepted even when Playwright consumed stdout before launch resolved", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = RECEIPT_NONCE;
  try {
    const expected = expectedNarrativeMaintenanceCiReceipt(process.env);
    const stdout = new EventEmitter();
    const page = {
      on: () => undefined,
      evaluate: async () => [],
      waitForFunction: async () => undefined,
      isClosed: () => false,
    };
    const app = {
      context: () => null,
      firstWindow: async () => page,
      process: () => childProcessStub({ stdout }),
    };
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      launchTimeoutMs: HELD_FRESHNESS_FILE_LAUNCH_TIMEOUT_MS,
      electronLauncher: {
        launch: async ({ env }) => {
          // Simulate Playwright consuming the old stdout event before launch
          // returns.  The file artifact remains independently observable.
          stdout.emit("data", `${canonicalReceiptText(expected)}\n`);
          const nonceDir = path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            expected.nonce,
          );
          await mkdir(nonceDir, { recursive: true });
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText(expected),
            { mode: 0o600 },
          );
          return app;
        },
      },
      closeApp: async () => undefined,
    });
    t.after(() => harness.dispose({ success: true, name: "file-receipt" }));
    const launched = await harness.launch("file-receipt");
    assert.match(launched.launchId, /^launch-[0-9a-f-]{36}$/u);
    assert.equal(launched.launchReceipt.launchId, launched.launchId);
    assert.equal(launched.launchReceipt.receipt.nonce, RECEIPT_NONCE);
    assert.equal(
      launched.launchReceipt.sha256,
      launched.receiptArtifact.sha256,
    );
    assert.equal(launched.receiptArtifact.receipt.nonce, RECEIPT_NONCE);
    assert.match(launched.receiptArtifact.sha256, /^sha256:[0-9a-f]{64}$/);
    await harness.close(launched.app, launched.page, "file-receipt");
    assert.deepEqual(await readdir(harness.receiptRoot), []);
  } finally {
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    }
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  }
});

test("receipt root rejects stale, wrong, partial, symlink, and duplicate artifacts", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = RECEIPT_NONCE;
  try {
    const expected = expectedNarrativeMaintenanceCiReceipt(process.env);
    const cases = [
      {
        name: "wrong-nonce",
        write: async (root) => {
          const nonceDir = path.join(root, RECEIPT_STALE_NONCE);
          await mkdir(nonceDir);
        },
        pattern: /nonce|root entries|clean/i,
      },
      {
        name: "mismatch",
        writeAfterLaunch: true,
        write: async (root) => {
          const nonceDir = path.join(root, expected.nonce);
          await mkdir(nonceDir);
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText({ ...expected, trigger: "dependency-gap" }),
          );
        },
        pattern: /mismatch|trigger/i,
      },
      {
        name: "missing",
        launchTimeoutMs: RECEIPT_DEADLINE_REJECTION_LAUNCH_TIMEOUT_MS,
        writeAfterLaunch: true,
        write: async () => undefined,
        pattern: /missing|receipt/i,
      },
      {
        name: "partial",
        launchTimeoutMs: RECEIPT_DEADLINE_REJECTION_LAUNCH_TIMEOUT_MS,
        writeAfterLaunch: true,
        write: async (root) => {
          const nonceDir = path.join(root, expected.nonce);
          await mkdir(nonceDir);
          await writeFile(path.join(nonceDir, "receipt.tmp"), "partial");
        },
        pattern: /partial|missing|receipt/i,
      },
      {
        name: "extra-file",
        writeAfterLaunch: true,
        write: async (root) => {
          const nonceDir = path.join(root, expected.nonce);
          await mkdir(nonceDir);
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText(expected),
          );
          await writeFile(path.join(nonceDir, "unexpected"), "x");
        },
        pattern: /unexpected|entries/i,
      },
      {
        name: "duplicate-existing-dir",
        write: async (root) => {
          await mkdir(path.join(root, expected.nonce));
        },
        pattern: /clean/i,
      },
      {
        name: "symlink",
        writeAfterLaunch: true,
        write: async (root, harness) => {
          const target = path.join(
            harness?.tmpRoot ?? path.dirname(path.dirname(root)),
            "receipt-target",
          );
          await mkdir(target);
          await symlink(target, path.join(root, expected.nonce));
        },
        pattern: /symlink|entries|regular/i,
      },
      {
        name: "duplicate-same-content",
        writeAfterLaunch: true,
        write: async (root) => {
          const nonceDir = path.join(root, expected.nonce);
          await mkdir(nonceDir);
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText(expected),
          );
          await writeFile(
            path.join(nonceDir, "receipt-copy.json"),
            canonicalReceiptText(expected),
          );
        },
        pattern: /unexpected|entries|duplicate/i,
      },
      {
        name: "duplicate-different-content",
        writeAfterLaunch: true,
        write: async (root) => {
          const nonceDir = path.join(root, expected.nonce);
          await mkdir(nonceDir);
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText(expected),
          );
          await mkdir(path.join(root, RECEIPT_STALE_NONCE));
        },
        pattern: /entries|nonce|duplicate/i,
      },
    ];
    for (const testCase of cases) {
      const harness = createProductJourneyHarness({
        mainCjs: "/tmp/fake-main.cjs",
        electronBin: "/tmp/fake-electron",
        launchTimeoutMs:
          testCase.launchTimeoutMs ?? RECEIPT_REJECTION_LAUNCH_TIMEOUT_MS,
        electronLauncher: {
          launch: async ({ env }) => {
            if (testCase.writeAfterLaunch) {
              await testCase.write(
                path.join(
                  env.GRIMODEX_USER_DATA_DIR,
                  NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
                ),
              );
            }
            return {
              context: () => null,
              firstWindow: async () => ({
                on: () => undefined,
                evaluate: async () => [],
                waitForFunction: async () => undefined,
                isClosed: () => false,
              }),
              process: () => childProcessStub({ stdout: new EventEmitter() }),
            };
          },
        },
        closeApp: async () => undefined,
      });
      await mkdir(harness.receiptRoot, { recursive: true });
      if (!testCase.writeAfterLaunch) {
        await testCase.write(harness.receiptRoot, harness);
      }
      await assert.rejects(harness.launch(testCase.name), (error) => {
        assert.match(String(error?.message), testCase.pattern);
        // 検査が拒んだことの確認。launch の timeout に化けた拒みは通さない。
        assert.doesNotMatch(String(error?.message), /operation timed out/i);
        return true;
      });
      await harness.dispose({ success: false, name: testCase.name });
    }
  } finally {
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined) {
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    } else {
      process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    }
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  }
});

test("interrupted process-exit cleanup consumes the exact receipt after close failure", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const childProcess = childProcessStub();
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => true,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => childProcess,
  };
  let closeCalls = 0;
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async ({ env }) => {
        const expected = expectedNarrativeMaintenanceCiReceipt(env);
        const nonceDir = path.join(
          env.GRIMODEX_USER_DATA_DIR,
          NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
          expected.nonce,
        );
        await mkdir(nonceDir, { recursive: true });
        await writeFile(
          path.join(nonceDir, "receipt.json"),
          canonicalReceiptText(expected),
          { mode: 0o600 },
        );
        return app;
      },
    },
    closeApp: async () => {
      closeCalls += 1;
      throw new Error("Target page, context or browser has been closed");
    },
  });
  t.after(async () => {
    await harness.dispose({
      success: false,
      name: "interrupted-close-failure",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  const launched = await harness.launch("interrupted/close-failure");
  await assert.rejects(
    harness.close(launched.app, launched.page, "interrupted/close-failure"),
    /Target page, context or browser has been closed/,
  );
  await assert.rejects(
    harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
      launched.app,
      "interrupted/close-failure",
      { exitCode: null, signalCode: null },
    ),
    /bound process exit evidence/,
  );
  assert.deepEqual(await readdir(harness.receiptRoot), [
    INTERRUPTED_RECEIPT_NONCE,
  ]);

  await assert.rejects(
    harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
      launched.app,
      "interrupted/close-failure",
      boundProcessExitEvidence(childProcess, 86, null),
    ),
    /before the bound process exits/,
  );

  childProcess.exitCode = 0;
  childProcess.signalCode = null;
  await assert.rejects(
    harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
      launched.app,
      "interrupted/close-failure",
      boundProcessExitEvidence(childProcess, 0, null),
    ),
    /code 86/,
  );

  childProcess.exitCode = null;
  childProcess.signalCode = "SIGTERM";
  await assert.rejects(
    harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
      launched.app,
      "interrupted/close-failure",
      boundProcessExitEvidence(childProcess, null, "SIGTERM"),
    ),
    /code 86|no signal/,
  );

  childProcess.exitCode = 86;
  childProcess.signalCode = null;
  await assert.rejects(
    harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
      launched.app,
      "interrupted/close-failure",
      boundProcessExitEvidence(childProcess, 0, null),
    ),
    /mismatched process exit evidence/,
  );
  await assert.rejects(
    harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
      launched.app,
      "interrupted/close-failure",
      boundProcessExitEvidence(childProcess, "86", null),
    ),
    /mismatched process exit evidence/,
  );

  const otherChildProcess = new EventEmitter();
  otherChildProcess.exitCode = 86;
  otherChildProcess.signalCode = null;
  await assert.rejects(
    harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
      launched.app,
      "interrupted/close-failure",
      boundProcessExitEvidence(otherChildProcess, 86, null),
    ),
    /bound app child process/,
  );

  await harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
    launched.app,
    "interrupted/close-failure",
    boundProcessExitEvidence(childProcess, 86, null),
  );

  assert.equal(closeCalls, 1);
  assert.deepEqual(await readdir(harness.receiptRoot), []);
});

test("process-interruption launch returns without touching a disappearing renderer", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  const previousFault = process.env[NARRATIVE_MAINTENANCE_FAULT_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;
  process.env[NARRATIVE_MAINTENANCE_FAULT_ENV] = "process-interruption";

  const childProcess = childProcessStub();
  let contextCalls = 0;
  let firstWindowCalls = 0;
  const app = {
    context: () => {
      contextCalls += 1;
      throw new Error("context must not run for process interruption");
    },
    firstWindow: async () => {
      firstWindowCalls += 1;
      throw new Error("firstWindow must not run for process interruption");
    },
    process: () => childProcess,
    close: async () => undefined,
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async ({ env }) => {
        await seedActiveLaneReceipt(env);
        return app;
      },
    },
  });
  t.after(async () => {
    if (childProcess.exitCode === null) {
      childProcess.exitCode = 86;
      childProcess.signalCode = null;
      childProcess.emit("exit", 86, null);
    }
    await harness
      .dispose({
        success: false,
        name: "process-interruption-launch-no-renderer",
      })
      .catch(() => undefined);
    await rm(harness.tmpRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
    if (previousFault === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_FAULT_ENV];
    else process.env[NARRATIVE_MAINTENANCE_FAULT_ENV] = previousFault;
  });

  const launched = await harness.launchForProcessInterruption(
    "interrupted/launch-no-renderer",
  );
  assert.equal(launched.page, null);
  assert.equal(launched.appProcess, childProcess);
  assert.equal(contextCalls, 0);
  assert.equal(firstWindowCalls, 0);

  childProcess.exitCode = 86;
  childProcess.signalCode = null;
  await harness.close(
    launched.app,
    launched.page,
    "interrupted/launch-no-renderer",
    {
      expectedExitEvidence: boundProcessExitEvidence(childProcess, 86, null),
    },
  );
  assert.deepEqual(await readdir(harness.receiptRoot), []);
});

test("process-exit observation uses the launch-captured child after app disposal", async () => {
  const childProcess = childProcessStub();
  let processCalls = 0;
  const app = {
    process: () => {
      processCalls += 1;
      if (processCalls > 1) throw new TypeError("disposed app.process");
      return childProcess;
    },
  };
  const capturedChild = app.process();
  const exitEvidence = waitForProcessExit(
    capturedChild,
    "captured child process",
    500,
  );
  setImmediate(() => {
    childProcess.exitCode = 86;
    childProcess.signalCode = null;
    childProcess.emit("exit", 86, null);
  });

  const observed = await exitEvidence;
  assert.equal(observed.exitCode, 86);
  assert.equal(observed.signalCode, null);
  assert.equal(observed[PRODUCT_JOURNEY_PROCESS_EXIT_EVIDENCE], childProcess);
  assert.equal(processCalls, 1);
});

test("post-exit close cleanup requires proof and retains disposed-close diagnostics", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const harnesses = [];
  function createDisposedCloseHarness({
    useDefaultClose = false,
    forgedClose = false,
    sameAppClose = false,
  } = {}) {
    const childProcess = childProcessStub();
    let disposed = false;
    let processCalls = 0;
    let closeCalls = 0;
    let realCloseCalls = 0;
    const page = {
      on: () => undefined,
      evaluate: async () => [],
      waitForFunction: async () => undefined,
      isClosed: () => true,
    };
    const app = {
      context: () => null,
      firstWindow: async () => page,
      process: () => {
        processCalls += 1;
        if (disposed) {
          throw new TypeError(
            "Cannot read properties of undefined (reading '_object')",
          );
        }
        return childProcess;
      },
      close: async () => {
        realCloseCalls += 1;
        closeCalls += 1;
        disposed = true;
        throw new TypeError(
          "Cannot read properties of undefined (reading '_object')",
        );
      },
    };
    const injectedCloseApp = useDefaultClose
      ? undefined
      : async (originalApp, _page, _phase, options) => {
          closeCalls += 1;
          disposed = true;
          if (sameAppClose) {
            originalApp.close = async () => {
              realCloseCalls += 1;
              throw new TypeError(
                "Cannot read properties of undefined (reading '_object')",
              );
            };
            return closeElectronAppWithDiagnostics(originalApp, null, _phase, {
              ...options,
              childProcess: options?.childProcess,
              skipProcessLookup: true,
              throwOnPostExitCloseError: true,
            });
          }
          if (forgedClose) {
            const fakeApp = {
              close: async () => {
                throw new TypeError(
                  "Cannot read properties of undefined (reading '_object')",
                );
              },
            };
            return closeElectronAppWithDiagnostics(fakeApp, null, _phase, {
              ...options,
              childProcess: options?.childProcess,
              skipProcessLookup: true,
              throwOnPostExitCloseError: true,
            });
          }
          void originalApp;
          throw new TypeError(
            "Cannot read properties of undefined (reading '_object')",
          );
        };
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      electronLauncher: {
        launch: async ({ env }) => {
          const expected = expectedNarrativeMaintenanceCiReceipt(env);
          const nonceDir = path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            expected.nonce,
          );
          await mkdir(nonceDir, { recursive: true });
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText(expected),
            { mode: 0o600 },
          );
          return app;
        },
      },
      ...(injectedCloseApp ? { closeApp: injectedCloseApp } : {}),
    });
    harnesses.push(harness);
    return {
      app,
      childProcess,
      harness,
      get closeCalls() {
        return closeCalls;
      },
      get processCalls() {
        return processCalls;
      },
      get realCloseCalls() {
        return realCloseCalls;
      },
      page,
    };
  }

  t.after(async () => {
    await Promise.all(
      harnesses.map(async (harness) => {
        await harness.dispose({
          success: false,
          name: "post-exit-close-proof",
        });
        await rm(harness.tmpRoot, { recursive: true, force: true });
      }),
    );
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  const valid = createDisposedCloseHarness({ useDefaultClose: true });
  const validLaunch = await valid.harness.launch("interrupted/disposed-valid");
  valid.childProcess.exitCode = 86;
  valid.childProcess.signalCode = null;
  await valid.harness.close(
    validLaunch.app,
    validLaunch.page,
    "interrupted/disposed-valid",
    {
      expectedExitEvidence: boundProcessExitEvidence(
        valid.childProcess,
        86,
        null,
      ),
    },
  );
  assert.equal(valid.processCalls, 1);
  assert.equal(valid.closeCalls, 1);
  assert.deepEqual(await readdir(valid.harness.receiptRoot), []);
  const validDiagnostics = valid.harness.finalizeDiagnostics
    ? await valid.harness.finalizeDiagnostics()
    : null;
  assert.equal(validDiagnostics.closeDiagnostics.length, 1);
  assert.deepEqual(validDiagnostics.closeDiagnostics[0], {
    at: validDiagnostics.closeDiagnostics[0].at,
    phase: "interrupted/disposed-valid",
    errorName: "TypeError",
    message: "Cannot read properties of undefined (reading '_object')",
  });
  assert.equal(validDiagnostics.cleanPass, true);
  const journalEntries = (await readFile(valid.harness.journalPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    journalEntries.some(
      (entry) =>
        entry.operation === "electron-close" && entry.status === "failed",
    ),
  );

  const noProof = createDisposedCloseHarness();
  const noProofLaunch = await noProof.harness.launch(
    "interrupted/disposed-without-proof",
  );
  noProof.childProcess.exitCode = 86;
  noProof.childProcess.signalCode = null;
  await assert.rejects(
    noProof.harness.close(
      noProofLaunch.app,
      noProofLaunch.page,
      "interrupted/disposed-without-proof",
    ),
    /Cannot read properties of undefined \(reading '_object'\)/,
  );
  assert.equal(noProof.closeCalls, 1);
  assert.equal(noProof.realCloseCalls, 0);
  assert.deepEqual(await readdir(noProof.harness.receiptRoot), [
    INTERRUPTED_RECEIPT_NONCE,
  ]);

  const mismatch = createDisposedCloseHarness();
  const mismatchLaunch = await mismatch.harness.launch(
    "interrupted/disposed-mismatch",
  );
  mismatch.childProcess.exitCode = 86;
  mismatch.childProcess.signalCode = null;
  const otherChildProcess = new EventEmitter();
  otherChildProcess.exitCode = 86;
  otherChildProcess.signalCode = null;
  await assert.rejects(
    mismatch.harness.close(
      mismatchLaunch.app,
      mismatchLaunch.page,
      "interrupted/disposed-mismatch",
      {
        expectedExitEvidence: boundProcessExitEvidence(
          otherChildProcess,
          86,
          null,
        ),
      },
    ),
    /bound app child process/,
  );
  assert.equal(mismatch.closeCalls, 0);
  assert.deepEqual(await readdir(mismatch.harness.receiptRoot), [
    INTERRUPTED_RECEIPT_NONCE,
  ]);

  const forged = createDisposedCloseHarness({ forgedClose: true });
  const forgedLaunch = await forged.harness.launch(
    "interrupted/disposed-forged",
  );
  forged.childProcess.exitCode = 86;
  forged.childProcess.signalCode = null;
  await assert.rejects(
    forged.harness.close(
      forgedLaunch.app,
      forgedLaunch.page,
      "interrupted/disposed-forged",
      {
        expectedExitEvidence: boundProcessExitEvidence(
          forged.childProcess,
          86,
          null,
        ),
      },
    ),
    /trusted default close helper/,
  );
  assert.equal(forged.closeCalls, 0);
  assert.equal(forged.realCloseCalls, 0);
  assert.equal(forged.harness.diagnostics().cleanPass, false);
  assert.equal(
    forged.harness.diagnostics().closeDiagnostics.at(-1).fatal,
    true,
  );
  assert.deepEqual(await readdir(forged.harness.receiptRoot), [
    INTERRUPTED_RECEIPT_NONCE,
  ]);

  const sameApp = createDisposedCloseHarness({ sameAppClose: true });
  const sameAppLaunch = await sameApp.harness.launch(
    "interrupted/disposed-same-app",
  );
  sameApp.childProcess.exitCode = 86;
  sameApp.childProcess.signalCode = null;
  await assert.rejects(
    sameApp.harness.close(
      sameAppLaunch.app,
      sameAppLaunch.page,
      "interrupted/disposed-same-app",
      {
        expectedExitEvidence: boundProcessExitEvidence(
          sameApp.childProcess,
          86,
          null,
        ),
      },
    ),
    /trusted default close helper/,
  );
  assert.equal(sameApp.closeCalls, 0);
  assert.equal(sameApp.realCloseCalls, 0);
  assert.equal(sameApp.harness.diagnostics().cleanPass, false);
  assert.equal(
    sameApp.harness.diagnostics().closeDiagnostics.at(-1).fatal,
    true,
  );
  assert.deepEqual(await readdir(sameApp.harness.receiptRoot), [
    INTERRUPTED_RECEIPT_NONCE,
  ]);
});

test("post-exit proof does not widen journal or unexpected-close failures", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const cases = ["journal-start", "journal-finalize", "unexpected-close"];
  const harnesses = [];
  const journalRoots = [];
  async function createCaseHarness(testCase) {
    const journalRoot = await mkdtemp(
      path.join(os.tmpdir(), "grimodex-post-exit-journal-"),
    );
    journalRoots.push(journalRoot);
    const journalPath = path.join(journalRoot, "operations.jsonl");
    const childProcess = childProcessStub();
    const page = {
      on: () => undefined,
      evaluate: async () => [],
      waitForFunction: async () => undefined,
      isClosed: () => true,
    };
    const app = {
      context: () => null,
      firstWindow: async () => page,
      process: () => childProcess,
    };
    let receiptPath;
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      journalPath,
      electronLauncher: {
        launch: async ({ env }) => {
          const expected = expectedNarrativeMaintenanceCiReceipt(env);
          receiptPath = path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            expected.nonce,
            "receipt.json",
          );
          await mkdir(path.dirname(receiptPath), { recursive: true });
          await writeFile(receiptPath, canonicalReceiptText(expected), {
            mode: 0o600,
          });
          return app;
        },
      },
      closeApp: async (_app, _page, phase, options) => {
        if (testCase === "journal-finalize") {
          await rm(journalPath, { force: true });
          await mkdir(journalPath);
        }
        if (testCase === "unexpected-close") {
          throw new Error("unexpected close I/O failure");
        }
        throw new TypeError(
          "Cannot read properties of undefined (reading '_object')",
        );
      },
    });
    harnesses.push({
      harness,
      childProcess,
      journalPath,
      receiptPathRef: () => receiptPath,
    });
    return {
      harness,
      childProcess,
      journalPath,
      get receiptPath() {
        return receiptPath;
      },
    };
  }

  t.after(async () => {
    await Promise.all(
      harnesses.map(({ harness }) =>
        harness.dispose({
          success: false,
          name: "post-exit-journal-boundary",
        }),
      ),
    );
    await Promise.all(
      journalRoots.map((root) => rm(root, { recursive: true, force: true })),
    );
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  for (const testCase of cases) {
    const current = await createCaseHarness(testCase);
    const phase = `interrupted/${testCase}`;
    const launched = await current.harness.launch(phase);
    current.childProcess.exitCode = 86;
    current.childProcess.signalCode = null;
    if (testCase === "journal-start") {
      await rm(current.journalPath, { force: true });
      await mkdir(current.journalPath);
    }

    await assert.rejects(
      current.harness.close(launched.app, launched.page, phase, {
        expectedExitEvidence: boundProcessExitEvidence(
          current.childProcess,
          86,
          null,
        ),
      }),
    );
    const diagnostics = current.harness.diagnostics();
    assert.equal(diagnostics.cleanPass, false);
    assert.equal(diagnostics.closeDiagnostics.at(-1).fatal, true);
    assert.deepEqual(await readdir(current.harness.receiptRoot), [
      INTERRUPTED_RECEIPT_NONCE,
    ]);
  }
});

test("harness forwards the launch-captured child to the default close helper after disposal", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const childProcess = childProcessStub();
  let disposed = false;
  let processCalls = 0;
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => true,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => {
      processCalls += 1;
      if (disposed) throw new TypeError("disposed app.process");
      return childProcess;
    },
    close: async () => {
      disposed = true;
      throw new TypeError(
        "Cannot read properties of undefined (reading '_object')",
      );
    },
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async ({ env }) => {
        const expected = expectedNarrativeMaintenanceCiReceipt(env);
        const nonceDir = path.join(
          env.GRIMODEX_USER_DATA_DIR,
          NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
          expected.nonce,
        );
        await mkdir(nonceDir, { recursive: true });
        await writeFile(
          path.join(nonceDir, "receipt.json"),
          canonicalReceiptText(expected),
          { mode: 0o600 },
        );
        return app;
      },
    },
  });
  t.after(async () => {
    await harness.dispose({
      success: false,
      name: "default-close-forwarding",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  const launched = await harness.launch("interrupted/default-close-forwarding");
  childProcess.exitCode = 86;
  childProcess.signalCode = null;
  await harness.close(
    launched.app,
    launched.page,
    "interrupted/default-close-forwarding",
    {
      expectedExitEvidence: boundProcessExitEvidence(childProcess, 86, null),
    },
  );

  assert.equal(launched.appProcess, childProcess);
  assert.equal(processCalls, 1);
  assert.deepEqual(await readdir(harness.receiptRoot), []);
  const diagnostics = await harness.finalizeDiagnostics();
  assert.equal(diagnostics.cleanPass, true);
  assert.equal(diagnostics.closeDiagnostics.length, 1);
});

test("renderer launch fails closed when the initial child cannot be captured", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  let processCalls = 0;
  const closeOptions = [];
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-initial-capture-"),
  );
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => true,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => {
      processCalls += 1;
      throw new TypeError("child process is unavailable");
    },
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async ({ env }) => {
        const expected = expectedNarrativeMaintenanceCiReceipt(env);
        const nonceDir = path.join(
          env.GRIMODEX_USER_DATA_DIR,
          NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
          expected.nonce,
        );
        await mkdir(nonceDir, { recursive: true });
        await writeFile(
          path.join(nonceDir, "receipt.json"),
          canonicalReceiptText(expected),
          { mode: 0o600 },
        );
        return app;
      },
    },
    artifactRoot,
    closeApp: async (_app, _page, _phase, options) => {
      closeOptions.push(options);
      throw new Error("initial cleanup failed");
    },
  });
  t.after(async () => {
    await harness.dispose({
      success: false,
      name: "initial-child-capture-failure",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  await assert.rejects(
    harness.launch("initial-child-capture-failure"),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      assert.match(error.errors[0].message, /child process is unavailable/);
      assert.match(error.errors[1].message, /initial cleanup failed/);
      return true;
    },
  );
  assert.equal(processCalls, 1);

  await harness.dispose({
    success: false,
    name: "initial-child-capture-failure",
  });
  assert.equal(processCalls, 1);
  assert.equal(closeOptions.length, 1);
  assert.equal(closeOptions[0].childProcess, undefined);
  assert.equal(closeOptions[0].skipProcessLookup, true);
  const diagnostics = harness.diagnostics();
  assert.equal(diagnostics.cleanPass, false);
  assert.equal(diagnostics.closeDiagnostics?.length, 2);
  assert.ok(
    diagnostics.closeDiagnostics.some(
      (issue) =>
        issue.errorName === "ElectronChildProcessCaptureError" &&
        issue.fatal === true,
    ),
  );
  assert.ok(
    diagnostics.closeDiagnostics.some(
      (issue) =>
        issue.errorName === "Error" &&
        issue.fatal === true &&
        issue.message.endsWith("initial cleanup failed"),
    ),
  );
  const retainedDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "initial-child-capture-failure",
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(retainedDiagnostics.cleanPass, false);
  assert.equal(retainedDiagnostics.closeDiagnostics?.length, 2);
  assert.ok(
    retainedDiagnostics.closeDiagnostics.some(
      (issue) => issue.errorName === "ElectronChildProcessCaptureError",
    ),
  );
  assert.ok(
    retainedDiagnostics.closeDiagnostics.some((issue) =>
      issue.message.endsWith("initial cleanup failed"),
    ),
  );
});

test("late launch without a child fails closed without a second process lookup", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-late-child-capture-"),
  );
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  let resolveLaunch;
  const launchPromise = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  const electronLaunchStarted = createPromiseBarrier();
  let processCalls = 0;
  let closeCalls = 0;
  const app = {
    process: () => {
      processCalls += 1;
      throw new TypeError("late child process is unavailable");
    },
    close: async () => {
      closeCalls += 1;
    },
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    launchTimeoutMs: 10,
    operationTimeoutMs: 10,
    electronLauncher: {
      launch: () => {
        electronLaunchStarted.resolve();
        return launchPromise;
      },
    },
  });
  t.after(async () => {
    await harness.dispose({
      success: false,
      name: "late-child-capture-failure",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  const launch = harness.launch("late-child-capture-failure");
  await awaitPromiseBarrierBeforeOperationSettles(
    electronLaunchStarted,
    launch,
    "late-child-capture-failure",
  );
  await assert.rejects(launch, /timed out/);
  resolveLaunch(app);
  await harness.dispose({
    success: false,
    name: "late-child-capture-failure",
  });

  assert.equal(processCalls, 1);
  assert.equal(closeCalls, 1);
  const retainedDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "late-child-capture-failure",
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(retainedDiagnostics.cleanPass, false);
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ElectronChildProcessCaptureError" &&
        issue.message.includes("cannot verify process termination"),
    ),
    JSON.stringify(retainedDiagnostics),
  );
  const diagnostics = harness.diagnostics();
  assert.equal(diagnostics.cleanPass, false);
  assert.ok(
    diagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ElectronChildProcessCaptureError" &&
        issue.message.includes("cannot verify process termination"),
    ),
  );
});

test("launch timeout fallback records unverified cleanup when no app resolves", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-no-late-launch-"),
  );
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const launchPromise = new Promise(() => {});
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    failureCleanupTimeoutMs: HANGING_CLEANUP_TIMEOUT_MS,
    launchTimeoutMs: 10,
    operationTimeoutMs: 10,
    electronLauncher: {
      launch: () => launchPromise,
    },
  });
  t.after(async () => {
    await harness.dispose({
      success: false,
      name: "no-late-launch-resolution",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  await assert.rejects(
    harness.launch("no-late-launch-resolution"),
    /timed out/,
  );
  await harness.dispose({
    success: false,
    name: "no-late-launch-resolution",
  });

  const retainedDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "no-late-launch-resolution",
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(retainedDiagnostics.cleanPass, false);
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ElectronChildProcessCaptureError" &&
        issue.message.includes("cannot verify process termination"),
    ),
    JSON.stringify(retainedDiagnostics),
  );
});

test("late cleanup owns the capture when it starts before the fallback deadline", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-late-cleanup-deadline-"),
  );
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  let resolveLaunch;
  const launchPromise = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  let resolveClose;
  let resolveCloseStarted;
  const closeStarted = new Promise((resolve) => {
    resolveCloseStarted = resolve;
  });
  const closeCompletion = new Promise((resolve) => {
    resolveClose = resolve;
  });
  const app = {
    process: () => {
      throw new TypeError("late child process is unavailable");
    },
    close: () => {
      resolveCloseStarted();
      return closeCompletion;
    },
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    failureCleanupTimeoutMs: HANGING_CLEANUP_TIMEOUT_MS,
    launchTimeoutMs: 10,
    operationTimeoutMs: 10,
    electronLauncher: {
      launch: () => launchPromise,
    },
  });
  t.after(async () => {
    resolveClose?.();
    resolveLaunch?.(app);
    await harness.dispose({
      success: false,
      name: "late-cleanup-deadline",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  await assert.rejects(harness.launch("late-cleanup-deadline"), /timed out/);
  setTimeout(() => resolveLaunch(app), HANGING_CLEANUP_TIMEOUT_MS / 2);
  await closeStarted;
  await harness.dispose({ success: false, name: "late-cleanup-deadline" });

  const diagnostics = harness.diagnostics();
  assert.equal(diagnostics.cleanPass, false);
  assert.ok(
    diagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ProductJourneyOperationTimeoutError",
    ),
    JSON.stringify(diagnostics),
  );
  const retainedDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "late-cleanup-deadline",
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(retainedDiagnostics.cleanPass, false);
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ElectronChildProcessCaptureError",
    ),
    JSON.stringify(retainedDiagnostics),
  );
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ProductJourneyOperationTimeoutError",
    ),
    JSON.stringify(retainedDiagnostics),
  );
  resolveClose();
});

test("lane watchdog waits for late Electron cleanup before publishing evidence", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-lane-late-finalizer-"),
  );
  let resolveLaunch;
  const launchPromise = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  const electronLaunchStarted = createPromiseBarrier();
  const childProcess = childProcessStub({ pid: 424300 });
  childProcess.killSignals = [];
  childProcess.kill = (signal) => {
    childProcess.killSignals.push(signal);
    childProcess.exitCode = 0;
    return true;
  };
  let closeCalls = 0;
  const app = {
    process: () => childProcess,
    close: async () => {
      closeCalls += 1;
      childProcess.exitCode = 0;
    },
  };
  const phase = "probe/lane-late-finalizer";
  const laneTimeoutMs = LOADED_ELECTRON_LANE_TIMEOUT_MS;
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    launchTimeoutMs: LOADED_ELECTRON_LANE_TIMEOUT_MS + 500,
    operationTimeoutMs: 1_000,
    electronLauncher: {
      launch: () => {
        electronLaunchStarted.resolve();
        setTimeout(() => resolveLaunch(app), laneTimeoutMs + 50);
        return launchPromise;
      },
    },
    closeApp: async (value, page, reason, options) =>
      app.close(value, page, reason, options),
  });
  t.after(async () => {
    resolveLaunch?.(app);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await harness.dispose({ success: false, name: "lane-late-finalizer" });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const running = harness.withLaneWatchdog(() => harness.launch(phase), {
    phase,
    timeoutMs: laneTimeoutMs,
  });
  await awaitPromiseBarrierBeforeOperationSettles(
    electronLaunchStarted,
    running,
    phase,
  );
  await assert.rejects(running, /watchdog|aborted|timed out/i);

  assert.equal(closeCalls, 1);
  const retainedDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "probe-lane-late-finalizer",
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(retainedDiagnostics.cleanPass, false);
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ProductJourneyLaneWatchdogError",
    ),
    JSON.stringify(retainedDiagnostics),
  );
  const journal = (await readFile(harness.journalPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    journal.some(
      (entry) =>
        entry.operation === "electron-close" && entry.status === "completed",
    ),
    JSON.stringify(journal),
  );
});

test("active lane cleanup publishes close rejection and unverified child termination", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-active-close-reject-"),
  );
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const childProcess = childProcessStub({ pid: 424302 });
  childProcess.killSignals = [];
  childProcess.kill = (signal) => {
    childProcess.killSignals.push(signal);
    return false;
  };
  const phase = "probe/active-close-reject";
  const artifactName = "probe-active-close-reject";
  const { harness } = createActiveLaneHarness({
    artifactRoot,
    childProcess,
    closeApp: async () => {
      throw new Error("active close rejected");
    },
  });
  t.after(async () => {
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  await harness.launch(phase);
  const running = harness.withLaneWatchdog(() => new Promise(() => {}), {
    phase,
    timeoutMs: 15,
  });
  await assert.rejects(running, /watchdog.*active-close-reject/i);

  const retainedDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        artifactName,
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(retainedDiagnostics.cleanPass, false);
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "Error" &&
        issue.message.endsWith("active close rejected"),
    ),
    JSON.stringify(retainedDiagnostics),
  );
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ElectronChildProcessTerminationError" &&
        issue.message.includes("child.kill(SIGTERM) returned false"),
    ),
    JSON.stringify(retainedDiagnostics),
  );
  assert.ok(
    retainedDiagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ProductJourneyLaneWatchdogError",
    ),
    JSON.stringify(retainedDiagnostics),
  );
  assert.deepEqual(
    await readdir(artifactRoot),
    [artifactName],
    "lane failure must publish exactly one artifact",
  );
  const journal = await readFile(
    path.join(artifactRoot, artifactName, "runtime", "operations.jsonl"),
    "utf8",
  );
  assert.match(journal, /"operation":"electron-close"/u);
  assert.match(journal, /"status":"failed"/u);

  const signalsAfterLaneCleanup = [...childProcess.killSignals];
  await harness.dispose({ success: false, name: artifactName });
  assert.deepEqual(
    childProcess.killSignals,
    signalsAfterLaneCleanup,
    "dispose must reuse the completed lane cleanup",
  );
});

test("active lane ignores a false kill result when the child exit is verified", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-active-kill-verified-"),
  );
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const childProcess = childProcessStub({ pid: 424303 });
  childProcess.killSignals = [];
  childProcess.kill = (signal) => {
    childProcess.killSignals.push(signal);
    if (signal === "SIGTERM") {
      setImmediate(() => {
        childProcess.exitCode = 0;
        childProcess.signalCode = null;
        childProcess.emit("exit", 0, null);
        childProcess.emit("close", 0, null);
      });
    }
    return false;
  };
  const phase = "probe/active-kill-verified";
  const artifactName = "probe-active-kill-verified";
  const { harness } = createActiveLaneHarness({
    artifactRoot,
    childProcess,
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  await harness.launch(phase);
  await assert.rejects(
    harness.withLaneWatchdog(() => new Promise(() => {}), {
      phase,
      timeoutMs: 15,
    }),
    /watchdog.*active-kill-verified/i,
  );

  const retainedDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        artifactName,
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(retainedDiagnostics.cleanPass, false);
  assert.deepEqual(
    retainedDiagnostics.closeDiagnostics?.map((issue) => issue.errorName),
    ["ProductJourneyLaneWatchdogError"],
    JSON.stringify(retainedDiagnostics),
  );
  assert.deepEqual(childProcess.killSignals, ["SIGTERM"]);
  const signalsAfterLaneCleanup = [...childProcess.killSignals];
  await harness.dispose({ success: false, name: artifactName });
  assert.deepEqual(childProcess.killSignals, signalsAfterLaneCleanup);
});

test("late valid launches persist close and termination failures before capture", async (t) => {
  const scenarios = [
    {
      name: "late-valid-close-reject",
      close: () => Promise.reject(new Error("late default close failed")),
      kill: () => false,
      closeErrorName: "Error",
    },
    {
      name: "late-valid-close-hang",
      closeErrorName: "ProductJourneyOperationTimeoutError",
      kill: () => {
        throw new Error("late child kill failed");
      },
    },
  ];
  for (const scenario of scenarios) {
    const artifactRoot = await mkdtemp(
      path.join(os.tmpdir(), `grimodex-product-${scenario.name}-`),
    );
    let resolveLaunch;
    const launchPromise = new Promise((resolve) => {
      resolveLaunch = resolve;
    });
    let resolveClose;
    const childProcess = childProcessStub({ pid: 424301 });
    childProcess.killSignals = [];
    childProcess.kill = (signal) => {
      childProcess.killSignals.push(signal);
      if (scenario.kill) return scenario.kill(signal);
      return false;
    };
    const app = {
      process: () => childProcess,
      close:
        scenario.close ??
        (() =>
          new Promise((resolve) => {
            resolveClose = resolve;
          })),
    };
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      artifactRoot,
      failureCleanupTimeoutMs: HANGING_CLEANUP_TIMEOUT_MS,
      launchTimeoutMs: 10,
      operationTimeoutMs: 10,
      electronLauncher: {
        launch: () => launchPromise,
      },
    });
    try {
      await assert.rejects(harness.launch(scenario.name), /timed out/);
      resolveLaunch(app);
      await harness.dispose({ success: false, name: scenario.name });
      const retainedDiagnostics = JSON.parse(
        await readFile(
          path.join(
            artifactRoot,
            scenario.name,
            "runtime",
            "diagnostics",
            "renderer-diagnostics.json",
          ),
          "utf8",
        ),
      );
      assert.equal(retainedDiagnostics.cleanPass, false);
      assert.ok(
        retainedDiagnostics.closeDiagnostics?.some(
          (issue) =>
            issue.fatal === true && issue.errorName === scenario.closeErrorName,
        ),
        JSON.stringify(retainedDiagnostics),
      );
      assert.ok(
        retainedDiagnostics.closeDiagnostics?.some(
          (issue) =>
            issue.fatal === true &&
            issue.errorName === "ElectronChildProcessTerminationError" &&
            issue.message.includes("termination"),
        ),
        JSON.stringify(retainedDiagnostics),
      );
      if (resolveClose) resolveClose();
    } finally {
      await harness.dispose({ success: false, name: scenario.name });
      await rm(harness.tmpRoot, { recursive: true, force: true });
      await rm(artifactRoot, { recursive: true, force: true });
    }
  }
});

test("late close timeout treats a concurrent verified exit as authoritative", async (t) => {
  for (const [label, killBehavior] of [
    ["false", () => false],
    [
      "throw",
      () => {
        throw new Error("late verified kill threw");
      },
    ],
  ]) {
    const artifactRoot = await mkdtemp(
      path.join(os.tmpdir(), `grimodex-product-late-verified-${label}-`),
    );
    let resolveLaunch;
    const launchPromise = new Promise((resolve) => {
      resolveLaunch = resolve;
    });
    const childProcess = childProcessStub({
      pid: label === "false" ? 424307 : 424308,
    });
    childProcess.killSignals = [];
    childProcess.kill = (signal) => {
      childProcess.killSignals.push(signal);
      queueMicrotask(() => {
        childProcess.exitCode = 0;
        childProcess.signalCode = null;
        childProcess.emit("exit", 0, null);
        childProcess.emit("close", 0, null);
      });
      return killBehavior();
    };
    const app = {
      process: () => childProcess,
      close: () => new Promise(() => {}),
    };
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      artifactRoot,
      failureCleanupTimeoutMs: HANGING_CLEANUP_TIMEOUT_MS,
      launchTimeoutMs: 10,
      operationTimeoutMs: 10,
      electronLauncher: {
        launch: () => launchPromise,
      },
    });
    const phase = `observability/late-verified-${label}`;
    const artifactName = phase.replaceAll("/", "-");
    try {
      await assert.rejects(harness.launch(phase), /timed out/);
      resolveLaunch(app);
      await harness.dispose({ success: false, name: artifactName });

      const retainedDiagnostics = await readRetainedDiagnostics(
        artifactRoot,
        artifactName,
      );
      assert.equal(retainedDiagnostics.cleanPass, false);
      assert.ok(
        retainedDiagnostics.closeDiagnostics?.some(
          (issue) =>
            issue.fatal === true &&
            issue.errorName === "ProductJourneyOperationTimeoutError",
        ),
        JSON.stringify(retainedDiagnostics),
      );
      assert.equal(
        retainedDiagnostics.closeDiagnostics?.some(
          (issue) =>
            issue.fatal === true &&
            issue.errorName === "ElectronChildProcessTerminationError",
        ),
        false,
        JSON.stringify(retainedDiagnostics),
      );
      assert.deepEqual(childProcess.killSignals, ["SIGTERM"]);
      assert.deepEqual(await readdir(artifactRoot), [artifactName]);
    } finally {
      await harness.dispose({ success: false, name: artifactName });
      await rm(harness.tmpRoot, { recursive: true, force: true });
      await rm(artifactRoot, { recursive: true, force: true });
    }
  }
});

test("late launch without a child aggregates Playwright cleanup failure", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  let resolveLaunch;
  const launchPromise = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  const electronLaunchStarted = createPromiseBarrier();
  let processCalls = 0;
  let closeCalls = 0;
  const app = {
    process: () => {
      processCalls += 1;
      throw new TypeError("late child process is unavailable");
    },
    close: async () => {
      closeCalls += 1;
      throw new Error("late Playwright cleanup failed");
    },
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    launchTimeoutMs: 10,
    operationTimeoutMs: 10,
    electronLauncher: {
      launch: () => {
        electronLaunchStarted.resolve();
        return launchPromise;
      },
    },
  });
  t.after(async () => {
    await harness.dispose({
      success: false,
      name: "late-child-capture-close-failure",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  const launch = harness.launch("late-child-capture-close-failure");
  await awaitPromiseBarrierBeforeOperationSettles(
    electronLaunchStarted,
    launch,
    "late-child-capture-close-failure",
  );
  await assert.rejects(launch, /timed out/);
  resolveLaunch(app);
  await harness.dispose({
    success: false,
    name: "late-child-capture-close-failure",
  });

  assert.equal(processCalls, 1);
  assert.equal(closeCalls, 1);
  const diagnostics = harness.diagnostics();
  assert.equal(diagnostics.cleanPass, false);
  assert.ok(
    diagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ElectronChildProcessCaptureError" &&
        issue.message.includes("cannot verify process termination"),
    ),
  );
  assert.ok(
    diagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "Error" &&
        issue.message.endsWith("late Playwright cleanup failed"),
    ),
    JSON.stringify(diagnostics.closeDiagnostics),
  );
});

test("receipt consumption failure retains the child for final cleanup", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const childProcess = childProcessStub();
  childProcess.killSignals = [];
  childProcess.kill = (signal) => childProcess.killSignals.push(signal);
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => true,
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => childProcess,
  };
  const closeCalls = [];
  let receiptPath;
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async ({ env }) => {
        const expected = expectedNarrativeMaintenanceCiReceipt(env);
        receiptPath = path.join(
          env.GRIMODEX_USER_DATA_DIR,
          NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
          expected.nonce,
          "receipt.json",
        );
        await mkdir(path.dirname(receiptPath), { recursive: true });
        await writeFile(receiptPath, canonicalReceiptText(expected), {
          mode: 0o600,
        });
        return app;
      },
    },
    closeApp: async (closedApp, closedPage, phase, options) => {
      closeCalls.push({ closedApp, closedPage, phase, options });
    },
  });
  t.after(async () => {
    await harness.dispose({
      success: false,
      name: "receipt-consumption-failure",
    });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  const launched = await harness.launch("receipt-consumption-failure");
  const expected = expectedNarrativeMaintenanceCiReceipt(process.env);
  await writeFile(
    receiptPath,
    canonicalReceiptText({ ...expected, trigger: "dependency-gap" }),
  );
  await assert.rejects(
    harness.close(launched.app, launched.page, "receipt-consumption-failure"),
    /trigger|mismatch|receipt/i,
  );

  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].options.childProcess, childProcess);

  await harness.dispose({
    success: false,
    name: "receipt-consumption-failure",
  });
  assert.equal(closeCalls.length, 2);
  assert.equal(closeCalls[1].options.childProcess, childProcess);
  assert.deepEqual(childProcess.killSignals, ["SIGTERM", "SIGKILL"]);
});

test("interrupted process-exit cleanup keeps wrong, foreign, and partial receipts", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = INTERRUPTED_RECEIPT_NONCE;

  const cases = ["wrong", "foreign", "partial"];
  const harnesses = [];
  t.after(async () => {
    await Promise.all(
      harnesses.map(async (harness) => {
        await harness.dispose({
          success: false,
          name: "interrupted-receipt-boundary",
        });
        await rm(harness.tmpRoot, { recursive: true, force: true });
      }),
    );
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  });

  for (const testCase of cases) {
    const childProcess = childProcessStub();
    const page = {
      on: () => undefined,
      evaluate: async () => [],
      waitForFunction: async () => undefined,
      isClosed: () => true,
    };
    const app = {
      context: () => null,
      firstWindow: async () => page,
      process: () => childProcess,
    };
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      electronLauncher: {
        launch: async ({ env }) => {
          const expected = expectedNarrativeMaintenanceCiReceipt(env);
          const nonceDir = path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            expected.nonce,
          );
          await mkdir(nonceDir, { recursive: true });
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText(expected),
            { mode: 0o600 },
          );
          return app;
        },
      },
      closeApp: async () => {
        throw new Error("close failed after process exit");
      },
    });
    harnesses.push(harness);
    const phase = `interrupted/receipt-${testCase}`;
    const launched = await harness.launch(phase);
    await assert.rejects(harness.close(launched.app, launched.page, phase));
    childProcess.exitCode = 86;
    childProcess.signalCode = null;
    const expectedDir = path.join(
      harness.receiptRoot,
      INTERRUPTED_RECEIPT_NONCE,
    );
    if (testCase === "wrong") {
      await rm(expectedDir, { recursive: true, force: true });
      await mkdir(path.join(harness.receiptRoot, RECEIPT_STALE_NONCE));
    } else if (testCase === "foreign") {
      await mkdir(path.join(harness.receiptRoot, RECEIPT_STALE_NONCE));
    } else {
      await writeFile(path.join(expectedDir, "receipt.tmp"), "partial", {
        mode: 0o600,
      });
    }
    await assert.rejects(
      harness.consumeNarrativeMaintenanceReceiptAfterProcessExit(
        launched.app,
        phase,
        boundProcessExitEvidence(childProcess, 86, null),
      ),
      /mismatch|partial|entries|clean/i,
    );
    const entries = await readdir(harness.receiptRoot);
    assert.ok(entries.length > 0, `${testCase} receipt evidence was deleted`);
  }
});

test("production launch ignores consumed stdout but rejects any receipt file", async (t) => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  delete process.env.CI;
  try {
    const stdout = new EventEmitter();
    const page = {
      on: () => undefined,
      evaluate: async () => [],
      waitForFunction: async () => undefined,
      isClosed: () => false,
    };
    const app = {
      context: () => null,
      firstWindow: async () => page,
      process: () => childProcessStub({ stdout }),
    };
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      launchTimeoutMs: RECEIPT_REJECTION_LAUNCH_TIMEOUT_MS,
      electronLauncher: {
        launch: async () => {
          stdout.emit(
            "data",
            `${canonicalReceiptText({
              version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
              type: NARRATIVE_MAINTENANCE_RECEIPT_EVENT,
              nonce: RECEIPT_NONCE,
              active: true,
              setup: null,
              freshness: null,
              fault: null,
              trigger: null,
              isPackaged: false,
              nativeAck: true,
            })}\n`,
          );
          return app;
        },
      },
      closeApp: async () => undefined,
    });
    t.after(() => harness.dispose({ success: true, name: "production-file" }));
    const launched = await harness.launch("production-file");
    await harness.close(launched.app, launched.page, "production-file");

    const failingHarness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      launchTimeoutMs: RECEIPT_REJECTION_LAUNCH_TIMEOUT_MS,
      electronLauncher: {
        launch: async ({ env }) => {
          const nonceDir = path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            RECEIPT_NONCE,
          );
          await mkdir(nonceDir, { recursive: true });
          await writeFile(
            path.join(nonceDir, "receipt.json"),
            canonicalReceiptText({
              version: NARRATIVE_MAINTENANCE_RECEIPT_VERSION,
              type: NARRATIVE_MAINTENANCE_RECEIPT_EVENT,
              nonce: RECEIPT_NONCE,
              active: true,
              setup: null,
              freshness: null,
              fault: null,
              trigger: null,
              isPackaged: false,
              nativeAck: true,
            }),
          );
          return app;
        },
      },
      closeApp: async () => undefined,
    });
    await assert.rejects(
      failingHarness.launch("production-unexpected-file"),
      /unexpected|receipt/i,
    );
    await failingHarness.dispose({
      success: false,
      name: "production-unexpected-file",
    });
  } finally {
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  }
});

const PRODUCT_JOURNEY_GUARD =
  "${{ !inputs.source_focused && !inputs.source_canonical_contracts && !inputs.canonical_profile && !inputs.candidate_base && !inputs.candidate_head && !inputs.max_parallel_tasks && !inputs.independent_gates }}";

function namedStep(job, name) {
  const step = job.steps.find((candidate) => candidate.name === name);
  assert.ok(step, `${name} step is required`);
  return step;
}

function assertRestoresSharedEvidence(job, label) {
  const restore = namedStep(job, "Restore build outputs and C2-ZC evidence");
  const evidence = namedStep(
    job,
    "Bind candidate-bound product journey evidence",
  );
  assert.match(
    restore.run,
    /tar -xf "\$RUNNER_TEMP\/product-journey-build\/product-journey-build\.tar"/,
  );
  assert.match(
    restore.run,
    /mv "\$RUNNER_TEMP\/c2zc-evidence\/fixture" "\$RUNNER_TEMP\/grimodex-c2zc-restore-fixture"/,
  );
  assert.match(
    restore.run,
    /test -z "\$\(git status --porcelain\)"/,
    `${label} must bind a clean candidate`,
  );
  assert.equal(
    evidence.env.GRIMODEX_C2ZC_RESTORE_FIXTURE_BUILD_DIR,
    "${{ runner.temp }}/grimodex-c2zc-restore-fixture",
  );
  assert.match(
    evidence.run,
    /node scripts\/prepare-electron-product-journey-evidence\.mjs/,
  );
  assert.ok(
    job.steps.indexOf(restore) < job.steps.indexOf(evidence),
    `${label} must restore outputs before binding evidence`,
  );
  for (const name of [
    "electron-product-journeys-build",
    "electron-product-journeys-c2zc",
  ]) {
    assert.ok(job.needs.includes(name), `${label} must need ${name}`);
  }
  assert.equal(
    job.env.GRIMODEX_C2ZC_RUST_RECEIPT_PATH,
    ".artifacts/local-ci/c2-zc-rust-acceptance.json",
  );
  return evidence;
}

test("CI prepares candidate-bound C2-ZC product evidence before journeys", async () => {
  const workflow = yaml.load(await read(".github/workflows/ci.yml"));
  const build = workflow.jobs["electron-product-journeys-build"];
  const c2zc = workflow.jobs["electron-product-journeys-c2zc"];
  const shards = workflow.jobs["electron-product-journeys"];
  const aggregate = workflow.jobs["electron-product-journeys-aggregate"];
  const electronJob = workflow.jobs.electron;

  for (const job of [build, c2zc, shards, aggregate]) {
    assert.ok(job, "every product journey job is required");
    assert.equal(job["runs-on"], "ubuntu-24.04");
    const checkout = job.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.ok(checkout, "product journey checkout is required");
    assert.equal(checkout.with["fetch-depth"], 0);
    assert.notEqual(checkout.with.clean, false, "checkout must be clean");
  }

  // N-API, app and MCP are built once and shipped with their modes intact.
  const appBuild = namedStep(
    build,
    "Build native module and production Electron app",
  );
  const mcpBuild = namedStep(build, "Build selected MCP journey dependency");
  const packageStep = namedStep(build, "Package product journey build outputs");
  assert.match(appBuild.run, /pnpm napi:build/);
  assert.match(appBuild.run, /pnpm electron:build/);
  assert.equal(mcpBuild.run, "pnpm mcp:build");
  for (const output of [
    "dist",
    "dist-electron",
    "electron/native/grimodex-node/grimodex-node.node",
    "src-tauri/target/debug/grimodex-mcp",
  ]) {
    assert.ok(packageStep.run.includes(output), output);
  }
  assert.match(packageStep.run, /tar -cf "\$RUNNER_TEMP\/product-journey-build\.tar"/);
  assert.ok(
    build.steps.indexOf(appBuild) < build.steps.indexOf(packageStep) &&
      build.steps.indexOf(mcpBuild) < build.steps.indexOf(packageStep),
    "packaging must follow all selected artifact builds",
  );
  for (const job of [shards, aggregate]) {
    assert.doesNotMatch(runCommands(job), /napi:build|electron:build|mcp:build|cargo /);
  }

  // The evidence job resolves origin/master once and every consumer verifies
  // the receipt against that SHA, so a master push during the run (or a
  // re-run of only the failed consumers) cannot become a base mismatch.
  assert.equal(c2zc.env.GRIMODEX_C2ZC_RUST_REQUESTED_BASE, undefined);
  assert.equal(c2zc.env.GRIMODEX_C2ZC_RUST_REQUESTED_HEAD, "HEAD");
  const pinBase = namedStep(c2zc, "Pin the C2-ZC base for this run");
  assert.equal(pinBase.id, "c2zc-base");
  assert.match(
    pinBase.run,
    /echo "sha=\$\(git rev-parse 'origin\/master\^\{commit\}'\)" >> "\$GITHUB_OUTPUT"/,
  );
  assert.equal(c2zc.outputs?.["c2zc-base-sha"], "${{ steps.c2zc-base.outputs.sha }}");
  for (const job of [shards, aggregate]) {
    assert.equal(
      job.env.GRIMODEX_C2ZC_RUST_REQUESTED_BASE,
      "${{ needs.electron-product-journeys-c2zc.outputs.c2zc-base-sha }}",
    );
    assert.ok(
      [job.needs].flat().includes("electron-product-journeys-c2zc"),
      "a consumer of the pinned base must need the evidence job",
    );
  }
  const receipt = namedStep(c2zc, "Candidate-bound C2-ZC Rust acceptance gate");
  assert.equal(
    receipt.env.GRIMODEX_C2ZC_RUST_REQUESTED_BASE,
    "${{ steps.c2zc-base.outputs.sha }}",
  );
  assert.ok(
    c2zc.steps.indexOf(pinBase) < c2zc.steps.indexOf(receipt),
    "the base must be pinned before the receipt is produced",
  );
  const fixture = namedStep(
    c2zc,
    "Build and verify candidate-bound C2-ZC restore fixture",
  );
  const stage = namedStep(c2zc, "Stage C2-ZC evidence");
  assert.equal(receipt.env.CARGO_BUILD_JOBS, "2");
  assert.equal(receipt.env.RUST_TEST_THREADS, "2");
  assert.match(receipt.run, /node scripts\/c2zc-rust-acceptance-receipt\.mjs/);
  assert.match(receipt.run, /--base "\$GRIMODEX_C2ZC_RUST_REQUESTED_BASE"/);
  assert.match(receipt.run, /--head "\$GRIMODEX_C2ZC_RUST_REQUESTED_HEAD"/);
  assert.match(receipt.run, /--output "\$GRIMODEX_C2ZC_RUST_RECEIPT_PATH"/);
  assert.equal(fixture.env.CARGO_BUILD_JOBS, "2");
  assert.match(
    fixture.run,
    /output_dir="\$RUNNER_TEMP\/grimodex-c2zc-restore-fixture"/,
  );
  assert.match(fixture.run, /--features c2zc-fixture-builder/);
  assert.match(fixture.run, /--bin c2zc-restore-fixture/);
  assert.match(fixture.run, /expected_head="\$\(git rev-parse HEAD\)"/);
  assert.match(
    fixture.run,
    /expected_tree="\$\(git rev-parse 'HEAD\^\{tree\}'\)"/,
  );
  assert.match(fixture.run, /--expected-head "\$expected_head"/);
  assert.match(fixture.run, /--expected-tree "\$expected_tree"/);
  assert.match(fixture.run, /--output-dir "\$output_dir"/);
  assert.match(
    fixture.run,
    /--manifest "\$output_dir\/c2zc-restore-fixture\.manifest\.json"/,
  );
  assert.match(fixture.run, /--candidate HEAD/);
  assert.match(
    stage.run,
    /"\$GRIMODEX_C2ZC_RUST_RECEIPT_PATH" "\$GRIMODEX_C2ZC_RUST_RECEIPT_PATH\.sha256"/,
  );
  assert.ok(
    c2zc.steps.indexOf(receipt) < c2zc.steps.indexOf(fixture) &&
      c2zc.steps.indexOf(fixture) < c2zc.steps.indexOf(stage),
    "Rust acceptance and fixture validation must precede staging",
  );

  const shardEvidence = assertRestoresSharedEvidence(shards, "each shard");
  const aggregateEvidence = assertRestoresSharedEvidence(aggregate, "aggregate");
  const shardRun = namedStep(shards, "Product journey shard");
  const gate = namedStep(aggregate, "Product journey gate");
  assert.ok(shards.steps.indexOf(shardEvidence) < shards.steps.indexOf(shardRun));
  assert.ok(
    aggregate.steps.indexOf(aggregateEvidence) < aggregate.steps.indexOf(gate),
  );
  for (const step of [shardRun, gate]) {
    for (const variable of [
      "GRIMODEX_C2ZC_RUST_RECEIPT_PATH",
      "GRIMODEX_C2ZC_RUST_REQUESTED_BASE",
      "GRIMODEX_C2ZC_RUST_REQUESTED_HEAD",
      "GRIMODEX_PRODUCT_JOURNEY_BUILD_RECEIPT",
      "GRIMODEX_C2ZC_RESTORE_FIXTURE",
    ]) {
      assert.equal(
        step.env?.[variable],
        undefined,
        `${variable} must stay shared and consumer-verified`,
      );
    }
  }
  const evidenceScript = await read(
    "scripts/prepare-electron-product-journey-evidence.mjs",
  );
  for (const requiredSource of [
    "readC2ZcRustAcceptanceEvidence",
    "assertOutsideRepository,",
    "assertOutsideRepository(\n    repository,\n    fixtureDirectory,",
    "bindC2ZcProductJourneyCommand",
    "readC2ZcRestoreFixtureEvidence",
    "captureC2ZcRestoreFixtureEvidence",
    "buildStagePassed: true",
    "restoreFixtureEvidence: fixtureEvidence",
    "GRIMODEX_PRODUCT_JOURNEY_BUILD_RECEIPT",
    "GRIMODEX_C2ZC_RESTORE_FIXTURE",
    "GRIMODEX_C2ZC_RUST_RECEIPT_SHA256",
    "await appendFile(",
    "GITHUB_ENV",
  ]) {
    assert.ok(evidenceScript.includes(requiredSource), requiredSource);
  }

  // Seven fixed shards run in parallel and merge in the aggregate.
  assert.deepEqual(
    shards.strategy.matrix.shard,
    FIXED_PRODUCT_JOURNEY_SHARDS.map((_, index) => index + 1),
  );
  assert.equal(shards.strategy["fail-fast"], false);
  assert.match(runCommands(shards), /pnpm exec playwright install-deps chromium/);
  // Shards 2-7 run inside the canonical private Xvfb wrapper; shard 1 keeps
  // editor-persistence on plain Xvfb instead of the canonical-only native B.
  assert.match(
    shardRun.run,
    /if \[\[ "\$SHARD" == 1 \]\]; then\n\s*xvfb=\(xvfb-run --auto-servernum --server-args="-screen 0 1920x1080x24"\)\n\s*else\n\s*xvfb=\(node scripts\/local-ci-xvfb\.mjs\)\n\s*fi/,
  );
  assert.match(
    shardRun.run,
    /"\$\{xvfb\[@\]\}" node electron\/scripts\/product-journey-shards\.mjs run \\\n\s+--shard "\$SHARD" \\\n\s+--output-dir "\$GRIMODEX_PRODUCT_JOURNEY_ARTIFACT_DIR"/,
  );
  // The wrapper admits only the canonical local-CI run layout.
  for (const job of [shards, aggregate]) {
    assert.equal(
      job.env.GRIMODEX_PRODUCT_JOURNEY_ARTIFACT_DIR,
      ".artifacts/local-ci/runs/ci-${{ github.run_id }}/product-journeys",
    );
  }
  assert.match(
    "ci-1234567890",
    /^[A-Za-z0-9_-]+$/u,
    "the run segment must satisfy the wrapper's output-dir pattern",
  );
  assert.equal(shardRun.env.SHARD, "${{ matrix.shard }}");
  assert.ok(aggregate.needs.includes("electron-product-journeys"));
  assert.match(
    gate.run,
    /node electron\/scripts\/product-journey-shards\.mjs aggregate/,
  );
  const shardDownload = aggregate.steps.find(
    (step) => step.name === "Download product journey shard results",
  );
  assert.equal(
    shardDownload.with.pattern,
    "electron-product-journeys-shard-*-${{ github.run_id }}",
  );
  // Re-running only failed jobs reuses the other jobs' run-scoped artifacts.
  for (const [job, name] of [
    [build, "Upload product journey build outputs"],
    [c2zc, "Upload C2-ZC evidence"],
    [shards, "Upload product journey shard artifacts"],
  ]) {
    const step = namedStep(job, name);
    assert.doesNotMatch(step.with.name, /run_attempt/);
    assert.equal(step.with.overwrite, true);
  }
  assert.equal(
    shardDownload.with.path,
    "${{ env.GRIMODEX_PRODUCT_JOURNEY_ARTIFACT_DIR }}",
  );
  assert.equal(shardDownload.with["merge-multiple"], true);

  const upload = shards.steps.find(
    (step) =>
      typeof step.uses === "string" &&
      step.uses.startsWith("actions/upload-artifact@"),
  );
  assert.ok(upload, "product journey failures must upload artifacts");
  assert.equal(upload.if, "always()");
  assert.equal(
    upload.with.path,
    "${{ env.GRIMODEX_PRODUCT_JOURNEY_ARTIFACT_DIR }}",
  );
  assert.equal(upload.with["retention-days"], 14);
  assert.match(
    runCommands(electronJob),
    /scripts\/product-journey-mcp-client\.test\.mjs/,
  );
});

test("CI keeps automatic triggers alongside manual and reusable controls", async () => {
  const workflow = yaml.load(await read(".github/workflows/ci.yml"));
  const input = workflow.on.workflow_call.inputs.product_journey_mode;
  const manualInput = workflow.on.workflow_dispatch.inputs.product_journey_mode;
  const job = workflow.jobs["electron-product-journeys-build"];
  const checkoutIndex = job.steps.findIndex((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  const selectorIndex = job.steps.findIndex(
    (step) => step.id === "product-journey-impact",
  );
  const nativeDependenciesIndex = job.steps.findIndex(
    (step) => step.name === "Native build dependencies",
  );

  assert.deepEqual(input, {
    description: "Product journey selection mode",
    required: false,
    type: "string",
    default: "all",
  });
  assert.deepEqual(manualInput, {
    description: "Product journey selection mode",
    required: true,
    type: "choice",
    default: "all",
    options: ["all", "shadow"],
  });
  assert.deepEqual(workflow.on.push, { branches: ["master"] });
  assert.ok(workflow.on.pull_request);
  assert.ok(workflow.on.schedule);
  assert.ok(checkoutIndex >= 0, "product journey checkout is required");
  assert.equal(job.steps[checkoutIndex].with["fetch-depth"], 0);
  assert.equal(
    selectorIndex,
    checkoutIndex + 1,
    "selector must run immediately after checkout",
  );
  assert.ok(
    selectorIndex < nativeDependenciesIndex,
    "selector must run before native dependency setup",
  );
  assert.equal(
    job.outputs.catalog_digest,
    "${{ steps.product-journey-impact.outputs.catalog_digest }}",
  );

  const selector = job.steps[selectorIndex];
  assert.match(
    selector.env.PRODUCT_JOURNEY_MODE,
    /inputs\.product_journey_mode/,
  );
  assert.match(
    selector.env.PRODUCT_JOURNEY_MODE,
    /github\.event_name == 'pull_request' && 'shadow'/,
  );
  assert.match(
    selector.env.PRODUCT_JOURNEY_MODE,
    /refs\/heads\/master' && 'shadow'/,
  );
  assert.match(selector.env.PRODUCT_JOURNEY_MODE, /schedule/);
  assert.match(selector.env.PRODUCT_JOURNEY_MODE, /all/);
  assert.match(
    selector.env.PRODUCT_JOURNEY_BASE_SHA,
    /github\.event\.pull_request\.base\.sha/,
  );
  assert.match(selector.env.PRODUCT_JOURNEY_BASE_SHA, /github\.event\.before/);
  assert.match(
    selector.env.PRODUCT_JOURNEY_HEAD_SHA,
    /github\.event\.pull_request\.head\.sha/,
  );
  assert.match(selector.env.PRODUCT_JOURNEY_HEAD_SHA, /github\.sha/);
  assert.match(
    selector.run,
    /node electron\/scripts\/product-journey-impact\.mjs/,
  );
  assert.match(selector.run, /--mode "\$PRODUCT_JOURNEY_MODE"/);
  assert.match(selector.run, /--base "\$PRODUCT_JOURNEY_BASE_SHA"/);
  assert.match(selector.run, /--head "\$PRODUCT_JOURNEY_HEAD_SHA"/);
  assert.match(
    selector.run,
    /--report "\$GRIMODEX_PRODUCT_JOURNEY_ARTIFACT_DIR\/impact\.json"/,
  );

  const shouldRunCondition =
    "steps.product-journey-impact.outputs.should_run == 'true'";
  const uploadIndex = job.steps.findIndex(
    (step) => step.name === "Upload product journey build outputs",
  );
  assert.ok(uploadIndex > nativeDependenciesIndex);
  for (const step of job.steps.slice(nativeDependenciesIndex, uploadIndex + 1)) {
    if (step.name === "Build selected MCP journey dependency") continue;
    assert.equal(
      step.if,
      shouldRunCondition,
      `${step.name ?? step.uses ?? step.run} must skip expensive setup when no journey is selected`,
    );
  }

  const mcpBuild = job.steps.find(
    (step) => step.name === "Build selected MCP journey dependency",
  );
  assert.ok(mcpBuild, "capability-gated MCP build is required");
  assert.equal(mcpBuild.run, "pnpm mcp:build");
  assert.match(mcpBuild.if, /should_run.*true/);
  assert.match(mcpBuild.if, /execution_capabilities.*mcp/);
});

test("Full CI product journey gate cannot receive a subset and binds the catalog", async () => {
  const workflow = yaml.load(await read(".github/workflows/ci.yml"));
  const gate = workflow.jobs["electron-product-journeys-aggregate"].steps.find(
    (step) => step.name === "Product journey gate",
  );
  const shard = workflow.jobs["electron-product-journeys"].steps.find(
    (step) => step.name === "Product journey shard",
  );

  assert.equal(gate.env.GRIMODEX_PRODUCT_JOURNEY_IDS, undefined);
  assert.equal(gate.env.GRIMODEX_PRODUCT_JOURNEY_REQUIRE_ALL, "true");
  for (const step of [gate, shard]) {
    assert.equal(step.env.GRIMODEX_PRODUCT_JOURNEY_IDS, undefined);
    assert.equal(step.env.GRIMODEX_PRODUCT_JOURNEY_SET, undefined);
    assert.equal(
      step.env.GRIMODEX_PRODUCT_JOURNEY_CATALOG_DIGEST,
      "${{ needs.electron-product-journeys-build.outputs.catalog_digest }}",
    );
  }
  assert.match(gate.run, /GRIMODEX_PRODUCT_JOURNEY_IDS/);
  assert.match(gate.run, /subset|must not be set/i);
});

test("paused CI keeps every product journey job definition available", async () => {
  const workflow = yaml.load(await read(".github/workflows/ci.yml"));
  const productJourneyJobIds = [
    "electron-product-journeys-build",
    "electron-product-journeys-c2zc",
    "electron-product-journeys",
    "electron-product-journeys-aggregate",
  ];
  const jobEntries = Object.entries(workflow.jobs);

  for (const id of productJourneyJobIds) {
    assert.ok(
      jobEntries.some(([jobId]) => jobId === id),
      `${id} job is required`,
    );
  }
  assert.equal(
    workflow.jobs["electron-product-journeys-aggregate"].name,
    "Electron product journeys (persistence / workspace authority)",
    "the Gate B2 required job name stays on the aggregate",
  );
  const canonicalExclusion =
    " && !inputs.canonical_profile && !inputs.candidate_base && !inputs.candidate_head && !inputs.max_parallel_tasks";
  for (const [jobId, job] of jobEntries) {
    if (jobId === "canonical") {
      assert.equal(job.uses, "./.github/workflows/canonical-ci.yml");
      continue;
    }
    // Like canonical, the OS-suitability owner runs only for its own profiles.
    if (jobId === "existing-os-suitability") {
      assert.equal(job.if, "${{ startsWith(inputs.canonical_profile, 'os-') }}");
      continue;
    }
    // The pull-request change scope runs wherever the journeys run, so a
    // failed or skipped `changes` can never be what skips a journey root.
    if (jobId === "changes") {
      assert.equal(job.if, PRODUCT_JOURNEY_GUARD, jobId);
      continue;
    }
    // Only the two journey roots carry the change-scope gate; the shards, the
    // aggregate and runtime-performance keep their guard and skip through needs.
    const gate = stripScopeGate(job.if);
    if (productJourneyJobIds.includes(jobId)) {
      const isRoot = ["electron-product-journeys-build", "electron-product-journeys-c2zc"].includes(jobId);
      assert.equal(gate.lane, isRoot ? "journeys" : undefined, jobId);
      assert.equal(unwrapIf(gate.original), unwrapIf(PRODUCT_JOURNEY_GUARD), jobId);
      continue;
    }
    const independentExclusion = ["electron-runtime-performance", "electron-native", "rust", "rust-aggregate", "migration-recovery-gate"].includes(jobId)
      ? " && !inputs.independent_gates" : "";
    // The runtime-performance job is not a pull request check (thresholds are absolute times on a shared VM).
    const eventCondition = jobId === "electron-runtime-performance"
      ? "github.event_name != 'schedule' && github.event_name != 'pull_request'"
      : "github.event_name != 'schedule'";
    // A job may additionally be selected by its own exact canonical profiles;
    // its ordinary guard must still be the exact grouped alternative. The
    // change-scope gate, when present, is peeled off first.
    // `rust-aggregate` wraps the same expression in `!cancelled() && (...) && needs.rust.result != 'skipped'`.
    const aggregateWrap = jobId === "rust-aggregate"
      ? /^\$\{\{ !cancelled\(\) && \((.+)\) && needs\.rust\.result != 'skipped' \}\}$/su.exec(job.if ?? "")
      : null;
    if (jobId === "rust-aggregate") assert.ok(aggregateWrap, "rust-aggregate must wrap its guard in the shard-result gate");
    const guardSource = aggregateWrap ? `\${{ ${aggregateWrap[1]} }}` : gate.gated ? `\${{ ${gate.original} }}` : job.if ?? "";
    const selected = /^\$\{\{ ((?:inputs\.canonical_profile == '[a-z0-9-]+' \|\| )+)\((.+)\) \}\}$/u.exec(guardSource);
    // The frontend aggregate adds `!cancelled()` so a failed split job turns the check red instead of skipped,
    // and (like rust-aggregate) is skipped when its first child is; its admission is still the ordinary guard.
    const aggregate = jobId === "frontend" ? /^!cancelled\(\) && \((.+)\) && needs\.frontend-static\.result != 'skipped'$/su.exec(unwrapIf(job.if)) : null;
    if (jobId === "frontend") assert.ok(aggregate, "frontend aggregate must run after a failed split job");
    // The Browser aggregate has the same shape over its matrix of shards.
    const shards = jobId === "browser" ? /^!cancelled\(\) && \((.+)\) && needs\.browser-shard\.result != 'skipped'$/su.exec(unwrapIf(job.if)) : null;
    if (jobId === "browser") assert.ok(shards, "Browser aggregate must run after a failed shard");
    const ordinaryGuard = (aggregate ?? shards) ? (aggregate ?? shards)[1] : selected ? selected[2] : unwrapIf(guardSource);
    assert.equal(
      ordinaryGuard,
      jobId === "electron"
        ? `github.event_name != 'schedule'${canonicalExclusion}`
        : jobId === "quality" || jobId === "nir1-c-query-worker"
          ? // The Quality job and the C-query worker (macOS and Windows only) also run on the nightly schedule: they have no event condition.
            `!inputs.source_focused && !inputs.source_canonical_contracts${canonicalExclusion}${independentExclusion}`
          : `${eventCondition} && !inputs.source_focused && !inputs.source_canonical_contracts${canonicalExclusion}${independentExclusion}`,
      `${jobId} must retain its ordinary execution guard and exact canonical/independent exclusions`,
    );
  }
});

test("catalog and runner implementation IDs match in deterministic order", () => {
  assert.deepEqual(
    PRODUCT_JOURNEYS.map((journey) => journey.id),
    PRODUCT_JOURNEY_CATALOG.map((journey) => journey.id),
  );
});

test("active anchor-stream journeys retain coverage and outer-lane ownership", async () => {
  const source = await read("electron/scripts/product-journeys.mjs");
  for (const [runner, kind] of [
    ["runFolderStreamSwitchJourney", "folder"],
    ["runSnippetStreamSwitchJourney", "snippet"],
    ["runCodexStreamSwitchJourney", "codex"],
  ]) {
    const start = source.indexOf(`async function ${runner}(`);
    const end = source.indexOf("\nasync function ", start + 1);
    assert.notEqual(start, -1, `${runner} must remain implemented`);
    assert.notEqual(end, -1, `${runner} must remain a distinct journey`);
    const runnerBody = source.slice(start, end);
    assert.match(
      runnerBody,
      new RegExp(
        `runIsolatedChatStreamAnchorScopeJourney\\(\\s*harness,\\s*"${kind}",\\s*laneContext,`,
      ),
    );
    assert.match(runnerBody, /return \{ anchorScopeDiagnostics \}/);
  }
  const anchorStart = source.indexOf(
    "async function runChatStreamAnchorScopeJourney(",
  );
  const anchorEnd = source.indexOf("\nasync function ", anchorStart + 1);
  assert.notEqual(
    anchorStart,
    -1,
    "the anchor-scope journey must remain implemented",
  );
  assert.notEqual(
    anchorEnd,
    -1,
    "the anchor-scope journey must remain a distinct helper",
  );
  const anchorJourney = source.slice(anchorStart, anchorEnd);
  const isolatedStart = source.indexOf(
    "async function runIsolatedChatStreamAnchorScopeJourney(",
  );
  const isolatedEnd = source.indexOf("\nasync function ", isolatedStart + 1);
  assert.notEqual(isolatedStart, -1);
  assert.notEqual(isolatedEnd, -1);
  const isolatedJourney = source.slice(isolatedStart, isolatedEnd);
  assert.match(isolatedJourney, /createProductJourneyHarness\(/);
  assert.match(isolatedJourney, /onChildProcess: laneContext\.registerChild/);
  assert.match(isolatedJourney, /scopeHarness\.withLaneWatchdog\(/);
  assert.match(isolatedJourney, /signal: laneContext\.signal/);
  assert.match(isolatedJourney, /laneContext\.registerCleanup\(/);
  assert.match(isolatedJourney, /scopeHarness\.finalizeDiagnostics\(\)/);
  assert.match(isolatedJourney, /error\.diagnostics = diagnostics/);
  assert.match(isolatedJourney, /error\.nestedDiagnostics = diagnostics/);
  assert.match(
    isolatedJourney,
    /await runChatStreamAnchorScopeJourney\(scopeHarness, kind\)/,
  );
  assert.match(
    isolatedJourney,
    /scopeHarness\.dispose\(\{ success: succeeded, name \}/,
  );
  assert.match(isolatedJourney, /diagnostics,/);
  assert.match(anchorJourney, /scope changed during the old stream/);
  assert.match(anchorJourney, /scope did not commit after stream completion/);
  assert.match(anchorJourney, /new scope persistence/);
  assert.match(anchorJourney, /scope reused the old stream session authority/);
  assert.match(
    source,
    /const runJourney = \(laneContext\) => journey\.run\(harness, laneContext\)/,
  );
});

test("receipt is reverified after bridge readiness and after process close", async () => {
  const previousCi = process.env.CI;
  const previousOwner = process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
  const previousNonce = process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
  process.env.CI = "true";
  process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] =
    NARRATIVE_MAINTENANCE_OWNER_TOKEN;
  process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = RECEIPT_NONCE;
  try {
    const expected = expectedNarrativeMaintenanceCiReceipt(process.env);
    let bridgeReceiptPath;
    const bridgePage = {
      on: () => undefined,
      evaluate: async () => [],
      waitForFunction: async () => {
        await writeFile(
          bridgeReceiptPath,
          canonicalReceiptText({ ...expected, trigger: "dependency-gap" }),
        );
      },
      isClosed: () => false,
    };
    const bridgeApp = {
      context: () => null,
      firstWindow: async () => bridgePage,
      process: () => childProcessStub({ stdout: new EventEmitter() }),
    };
    const bridgeHarness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      launchTimeoutMs: RECEIPT_REJECTION_LAUNCH_TIMEOUT_MS,
      electronLauncher: {
        launch: async ({ env }) => {
          bridgeReceiptPath = path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            expected.nonce,
            "receipt.json",
          );
          await mkdir(path.dirname(bridgeReceiptPath), { recursive: true });
          await writeFile(bridgeReceiptPath, canonicalReceiptText(expected));
          return bridgeApp;
        },
      },
      closeApp: async () => undefined,
    });
    await assert.rejects(
      bridgeHarness.launch("receipt-bridge-reverify"),
      /mismatch|trigger|receipt/i,
    );
    await bridgeHarness.dispose({
      success: false,
      name: "receipt-bridge-reverify",
    });

    let closeReceiptPath;
    const closePage = {
      on: () => undefined,
      evaluate: async () => [],
      waitForFunction: async () => undefined,
      isClosed: () => false,
    };
    const closeApp = {
      context: () => null,
      firstWindow: async () => closePage,
      process: () => childProcessStub({ stdout: new EventEmitter() }),
    };
    const closeHarness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      launchTimeoutMs: RECEIPT_REJECTION_LAUNCH_TIMEOUT_MS,
      electronLauncher: {
        launch: async ({ env }) => {
          closeReceiptPath = path.join(
            env.GRIMODEX_USER_DATA_DIR,
            NARRATIVE_MAINTENANCE_RECEIPT_ROOT_NAME,
            expected.nonce,
            "receipt.json",
          );
          await mkdir(path.dirname(closeReceiptPath), { recursive: true });
          await writeFile(closeReceiptPath, canonicalReceiptText(expected));
          return closeApp;
        },
      },
      closeApp: async () => undefined,
    });
    const launched = await closeHarness.launch("receipt-close-reverify");
    await writeFile(
      closeReceiptPath,
      canonicalReceiptText({ ...expected, trigger: "dependency-gap" }),
    );
    await assert.rejects(
      closeHarness.close(launched.app, launched.page, "receipt-close-reverify"),
      /mismatch|trigger|changed|receipt/i,
    );
    await closeHarness.dispose({
      success: false,
      name: "receipt-close-reverify",
    });
  } finally {
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
    if (previousOwner === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV];
    else process.env[NARRATIVE_MAINTENANCE_OWNER_TOKEN_ENV] = previousOwner;
    if (previousNonce === undefined)
      delete process.env[NARRATIVE_MAINTENANCE_NONCE_ENV];
    else process.env[NARRATIVE_MAINTENANCE_NONCE_ENV] = previousNonce;
  }
});

test("workspace pairs wait for cold startup before Native preparation", async (t) => {
  const temporaryRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-workspace-pair-"),
  );
  t.after(() => rm(temporaryRoot, { recursive: true, force: true }));
  const workspaceA = path.join(temporaryRoot, "workspace-a");
  const workspaceB = path.join(temporaryRoot, "workspace-b");
  const calls = [];
  const app = {};
  let finishStartup;
  const startup = new Promise((resolve) => {
    finishStartup = resolve;
  });
  let observeBoundary;
  const boundary = new Promise((resolve) => {
    observeBoundary = resolve;
  });
  const page = {
    getByRole(role, { name, includeHidden }) {
      assert.equal(role, "button");
      assert.ok(name.test("🇯🇵 日本語"));
      assert.equal(
        includeHidden,
        true,
        "EULA hides the welcome screen from accessibility",
      );
      return {
        async waitFor(options) {
          assert.deepEqual(options, { state: "attached" });
          calls.push({ kind: "startup-wait" });
          observeBoundary();
          await startup;
          calls.push({ kind: "startup-ready" });
        },
      };
    },
  };
  const harness = {
    async launch(phase) {
      calls.push({ kind: "launch", phase });
      return { app, page };
    },
    async invokeOk(_page, command, args) {
      calls.push({ kind: "invoke", command, args });
      if (command === "open_workspace") observeBoundary();
      if (command === "get_global_settings") {
        return {
          recentWorkspaces: [],
          trustedWorkspaces: [],
          showLauncherOnStartup: true,
        };
      }
      return undefined;
    },
    async close(closedApp, closedPage, phase) {
      calls.push({ kind: "close", closedApp, closedPage, phase });
    },
    async executeFixtureOperations(workspace, operations) {
      calls.push({ kind: "fixture-operations", workspace, operations });
    },
  };

  const configuring = configureWorkspace(harness, workspaceA, {
    appSettings: { "editor.autoSaveDelay": 60_000 },
    additionalWorkspaces: [workspaceB],
  });
  await boundary;
  const opensBeforeStartup = calls.filter(
    (call) => call.command === "open_workspace",
  ).length;
  finishStartup();
  await configuring;
  assert.equal(
    opensBeforeStartup,
    0,
    "Native Open must not change recents while the cold renderer is still initializing",
  );

  assert.deepEqual(
    calls
      .filter(
        (call) => call.kind === "invoke" && call.command === "open_workspace",
      )
      .map((call) => call.args.path),
    [workspaceA, workspaceB, workspaceA],
    "the secondary DB must be created and authority restored before the cold configure renderer closes",
  );
  assert.equal(
    calls.filter((call) => call.kind === "launch").length,
    1,
    "pair setup must not launch an auto-opening renderer between DB swaps",
  );
  const savedSettings = calls.find(
    (call) => call.kind === "invoke" && call.command === "save_global_settings",
  );
  assert.deepEqual(savedSettings.args.settings.trustedWorkspaces, [
    workspaceA,
    workspaceB,
  ]);
  assert.equal(savedSettings.args.settings.lastActiveWorkspace, workspaceA);
  assert.equal(savedSettings.args.settings.showLauncherOnStartup, false);
  const closeIndex = calls.findIndex((call) => call.kind === "close");
  const fixtureDmlIndex = calls.findIndex(
    (call) => call.kind === "fixture-operations",
  );
  assert.ok(closeIndex >= 0 && closeIndex < fixtureDmlIndex);
  assert.deepEqual(calls[fixtureDmlIndex], {
    kind: "fixture-operations",
    workspace: workspaceA,
    operations: [
      {
        kind: "app-settings-upsert",
        key: "editor.autoSaveDelay",
        value: "60000",
      },
    ],
  });
});

test("CI fixture operations are typed, exact-workspace, renderer-fenced, and fail-closed", async (t) => {
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => ({
        firstWindow: async () => ({
          on: () => undefined,
          waitForFunction: async () => undefined,
        }),
        process: () => childProcessStub(),
      }),
    },
    closeApp: async () => undefined,
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  assert.throws(
    () => harness.workspacePath("."),
    /invalid product journey workspace/,
  );
  assert.throws(
    () => harness.workspacePath(".."),
    /invalid product journey workspace/,
  );
  const workspace = harness.workspacePath("fixture-operations");
  await mkdir(workspace, { recursive: true });
  const databasePath = path.join(workspace, "grimodex.db");
  await execFile("sqlite3", [
    databasePath,
    `PRAGMA foreign_keys = ON;
     CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
     CREATE TABLE projects (id TEXT PRIMARY KEY);
     CREATE TABLE project_settings (project_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (project_id, key));
     CREATE TABLE tree_nodes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
     CREATE TABLE content_versions (id TEXT PRIMARY KEY, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, content TEXT NOT NULL, version_number INTEGER NOT NULL, snapshot_type TEXT NOT NULL, created_at TEXT NOT NULL);
     CREATE TABLE narrative_extraction_runs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
     CREATE TABLE narrative_dependency_edges (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, consumer_kind TEXT NOT NULL, consumer_key TEXT NOT NULL, source_object_identity TEXT NOT NULL, read_set_json TEXT NOT NULL, generated_by_transaction_id TEXT, created_at TEXT NOT NULL, owning_run_id TEXT);
     CREATE TABLE narrative_dependency_edge_states (edge_id TEXT NOT NULL, project_id TEXT NOT NULL);
     CREATE TABLE narrative_consumer_freshness (project_id TEXT NOT NULL, consumer_kind TEXT NOT NULL, consumer_key TEXT NOT NULL);
     INSERT INTO projects VALUES ('project-1');
     INSERT INTO tree_nodes VALUES ('scene-1', 'project-1');
     INSERT INTO narrative_extraction_runs VALUES ('run-1', 'project-1');`,
  ]);

  const launched = await harness.launch("fixture-operations-active");
  await assert.rejects(
    harness.executeFixtureOperations(workspace, [
      {
        kind: "app-settings-upsert",
        key: "blocked",
        value: "must-not-run",
      },
    ]),
    /requires the renderer to be closed/,
  );
  await harness.close(launched.app, launched.page, "fixture-operations-active");

  const launchPending = harness.launch("fixture-operations-launch-race");
  await assert.rejects(
    harness.executeFixtureOperations(workspace, [
      {
        kind: "app-settings-upsert",
        key: "blocked",
        value: "launch-race",
      },
    ]),
    /requires the renderer to be closed/,
  );
  const launchRace = await launchPending;
  await harness.close(
    launchRace.app,
    launchRace.page,
    "fixture-operations-launch-race",
  );

  const receipt = await harness.executeFixtureOperations(workspace, [
    {
      kind: "app-settings-upsert",
      key: "editor.autoSaveDelay",
      value: "O'Reilly'); DELETE FROM app_settings; --",
    },
    {
      kind: "project-settings-upsert",
      projectId: "project-1",
      key: "fixture.key",
      value: "fixture.value",
    },
    {
      kind: "content-version-insert",
      id: "version-1",
      entityId: "scene-1",
      content: "fixture content",
      createdAt: "2026-08-28T00:00:00.000Z",
    },
  ]);
  assert.equal(receipt.operationCount, 3);
  assert.match(receipt.operationDigest, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(receipt.beforeCounts, [
    { rows: 0 },
    { rows: 0 },
    { rows: 0 },
  ]);
  assert.deepEqual(receipt.afterCounts, [
    { rows: 1 },
    { rows: 1 },
    { rows: 1 },
  ]);
  assert.deepEqual(
    receipt.operations.map(({ operation }) => operation),
    [
      {
        kind: "app-settings-upsert",
        key: "editor.autoSaveDelay",
        value: "O'Reilly'); DELETE FROM app_settings; --",
      },
      {
        kind: "project-settings-upsert",
        projectId: "project-1",
        key: "fixture.key",
        value: "fixture.value",
      },
      {
        kind: "content-version-insert",
        id: "version-1",
        entityId: "scene-1",
        content: "fixture content",
        createdAt: "2026-08-28T00:00:00.000Z",
      },
    ],
  );
  const { stdout } = await execFile("sqlite3", [
    "-json",
    databasePath,
    "SELECT key, value FROM app_settings WHERE key = 'editor.autoSaveDelay';",
  ]);
  assert.deepEqual(JSON.parse(String(stdout)), [
    {
      key: "editor.autoSaveDelay",
      value: "O'Reilly'); DELETE FROM app_settings; --",
    },
  ]);

  const edgeReceipt = await harness.executeFixtureOperations(workspace, [
    {
      kind: "dependency-edge-insert",
      id: "edge-1",
      projectId: "project-1",
      consumerKind: "narrative-extraction-run",
      consumerKey: "run-1",
      sourceObjectIdentity: "project:scene:scene-1",
      readSetJson: '["v1@2026-08-28T00:00:00.000Z"]',
      generatedByTransactionId: null,
      createdAt: "2026-08-28T00:00:01.000Z",
      owningRunId: "run-1",
    },
  ]);
  assert.deepEqual(edgeReceipt.beforeCounts, [{ rows: 0 }]);
  assert.deepEqual(edgeReceipt.afterCounts, [{ rows: 1 }]);
  await execFile("sqlite3", [
    databasePath,
    "INSERT INTO narrative_dependency_edge_states VALUES ('edge-1', 'project-1'); INSERT INTO narrative_consumer_freshness VALUES ('project-1', 'narrative-extraction-run', 'run-1');",
  ]);
  const gapReceipt = await harness.executeFixtureOperations(workspace, [
    {
      kind: "dependency-derived-state-gap-delete",
      projectId: "project-1",
      edgeId: "edge-1",
      consumerKind: "narrative-extraction-run",
      consumerKey: "run-1",
    },
  ]);
  assert.deepEqual(gapReceipt.beforeCounts, [
    { edgeStateRows: 1, freshnessRows: 1 },
  ]);
  assert.deepEqual(gapReceipt.afterCounts, [
    { edgeStateRows: 0, freshnessRows: 0 },
  ]);

  await assert.rejects(
    harness.executeFixtureOperations(path.join(harness.tmpRoot, "other"), [
      {
        kind: "app-settings-upsert",
        key: "key",
        value: "value",
      },
    ]),
    /exact harness-owned workspace path/,
  );
  const symlinkWorkspace = harness.workspacePath("fixture-operations-symlink");
  await mkdir(symlinkWorkspace, { recursive: true });
  const symlinkTarget = path.join(symlinkWorkspace, "target.db");
  await execFile("sqlite3", [
    symlinkTarget,
    "CREATE TABLE fixture_values (text_value TEXT);",
  ]);
  await symlink(symlinkTarget, path.join(symlinkWorkspace, "grimodex.db"));
  await assert.rejects(
    harness.executeFixtureOperations(symlinkWorkspace, [
      {
        kind: "app-settings-upsert",
        key: "symlink",
        value: "rejected",
      },
    ]),
    /non-directory workspace or non-regular database/,
  );
  await assert.rejects(
    harness.executeFixtureOperations(workspace, [
      {
        kind: "arbitrary-sql",
        sql: "DELETE FROM narrative_extraction_runs",
      },
    ]),
    /unsupported fixture operation kind/,
  );
  await assert.rejects(
    harness.executeFixtureOperations(workspace, [
      {
        kind: "app-settings-upsert",
        key: "extra",
        value: "value",
        sql: "DELETE FROM app_settings",
      },
    ]),
    /extra or missing fields/,
  );
  await assert.rejects(
    harness.executeFixtureOperations(workspace, [
      {
        kind: "project-settings-upsert",
        projectId: "unowned-project",
        key: "key",
        value: "value",
      },
    ]),
    /unowned project ID/,
  );
  await assert.rejects(
    harness.executeFixtureOperations(workspace, [
      {
        kind: "dependency-derived-state-gap-delete",
        projectId: "project-1",
        edgeId: "unowned-edge",
        consumerKind: "narrative-extraction-run",
        consumerKey: "run-1",
      },
    ]),
    /unowned dependency gap/,
  );
});

test("fixture DML seam stays outside production bundle and preload entrypoints", async () => {
  const [
    harnessSource,
    buildSource,
    mainSource,
    preloadSource,
    contractSource,
  ] = await Promise.all([
    read("electron/scripts/product-journey-harness.mjs"),
    read("electron/scripts/build.mjs"),
    read("electron/main/index.ts"),
    read("electron/preload/index.ts"),
    read("electron/shared/ipcContract.ts"),
  ]);
  assert.match(harnessSource, /executeFixtureOperations/);
  assert.match(harnessSource, /ci-product-journey-harness-v1/);
  for (const source of [
    buildSource,
    mainSource,
    preloadSource,
    contractSource,
  ]) {
    assert.doesNotMatch(source, /executeFixtureOperations/);
    assert.doesNotMatch(source, /executeFixtureDml/);
  }
});

test("cleanup timeout stays production-safe and rejects non-positive overrides", async () => {
  const [harnessSource, runnerSource] = await Promise.all([
    read("electron/scripts/product-journey-harness.mjs"),
    read("electron/scripts/product-journeys.mjs"),
  ]);
  assert.match(
    harnessSource,
    /const PRODUCT_JOURNEY_LANE_CLEANUP_TIMEOUT_MS = 5_000;/,
  );
  assert.match(
    harnessSource,
    /failureCleanupTimeoutMs\s*=\s*PRODUCT_JOURNEY_LANE_CLEANUP_TIMEOUT_MS/,
  );
  assert.doesNotMatch(runnerSource, /failureCleanupTimeoutMs/);

  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () =>
        createProductJourneyHarness({
          mainCjs: "/tmp/fake-main.cjs",
          failureCleanupTimeoutMs: timeoutMs,
        }),
      /positive failureCleanupTimeoutMs/,
    );
  }
});

test("fixture seam exposes only typed allowlisted operations", async () => {
  const source = await read("electron/scripts/product-journey-harness.mjs");
  assert.match(source, /executeFixtureOperations/);
  assert.doesNotMatch(source, /executeFixtureDml/);
  assert.match(source, /app-settings-upsert/);
  assert.match(source, /project-settings-upsert/);
  assert.match(source, /content-version-insert/);
  assert.match(source, /dependency-edge-insert/);
  assert.match(source, /dependency-derived-state-gap-delete/);
});

test("product runner keeps the real boundary assertions", async () => {
  const source = await read("electron/scripts/product-journeys.mjs");
  assert.match(source, /open_workspace/);
  assert.match(source, /db_execute/);
  assert.match(source, /workspace-menu-trigger/);
  assert.match(source, /PENDING_SAVE_AUTOSAVE_DELAY_MS\s*=\s*60_000/);
  assert.match(source, /pending-editor-draft/);
  assert.match(source, /workspaceOpenRevision/);
  assert.match(source, /persistedBeforeSwitch/);
  assert.match(source, /leakedIntoWorkspaceB/);
  assert.match(source, /persistedAfterReturn/);
  assert.match(source, /workspace B received workspace A pending editor text/);
  assert.match(source, /clean-external-write-reloaded/);
  assert.match(source, /dirty-external-write-conflict/);
  assert.match(source, /"tree_node_patch"/);
  assert.match(source, /requestId:\s*eventUid/);
  assert.match(source, /origin:\s*"human"/);
  assert.match(source, /originalTransactionId:\s*null/);
  assert.match(source, /undoJournalId:\s*null/);
  assert.match(source, /baseVersion/);
  assert.match(source, /changeEvent:\s*\{/);
  assert.match(source, /eventUid/);
  assert.match(source, /sessionId:\s*"external-product-journey"/);
  assert.match(source, /"codex_create"/);
  assert.doesNotMatch(source, /"agent_codex_create"/);
  assert.doesNotMatch(source, /INSERT INTO codex_entries/);
  assert.doesNotMatch(source, /UPDATE tree_nodes SET content/);
  assert.doesNotMatch(source, /INSERT INTO change_events/);
  assert.doesNotMatch(source, /`prev-\$\{eventUid\}`/);
  assert.doesNotMatch(source, /`hash-\$\{eventUid\}`/);
  assert.match(source, /undoHistoryInvalidated/);
  assert.match(source, /external-edit-reload/);
  assert.match(source, /chat-late-chunk-isolated/);
  assert.match(source, /staleChunkInNewScope:\s*false/);
  assert.match(source, /promptSnapshotInNewScope:\s*false/);
  assert.match(source, /sessionMutationInNewScope:\s*false/);
  assert.match(source, /cross-feature-authoring-persisted/);
  assert.match(source, /promptIncludedCodex:\s*true/);
  assert.match(source, /aiAttributionPersisted:\s*true/);
  assert.match(source, /cross-feature-authoring-restored/);
  assert.match(source, /project-chat-switch-cancelled/);
  assert.match(source, /project-chat-stream-stopped/);
  assert.match(source, /runAgentStreamProjectSwitchJourney/);
  assert.match(source, /pathId:\s*"chat_agent_main"/);
  assert.match(source, /transport:\s*"send_agent_message"/);
  assert.match(source, /responseContinuedAfterCancel:\s*true/);
  assert.match(source, /agent-project-switch-cancelled/);
  assert.match(source, /agent-project-switch-stopped/);
  assert.match(source, /runAgentStreamWorkspaceSwitchJourney/);
  assert.match(source, /AGENT_WORKSPACE_SWITCH_PROMPT/);
  assert.match(
    source,
    /workspace authority revision changed when the Agent switch was cancelled/,
  );
  assert.match(source, /agent-workspace-switch-cancelled/);
  assert.match(source, /agent-workspace-switch-stopped/);
  assert.match(source, /workspace-chat-switch-cancelled/);
  assert.match(source, /workspace-chat-stream-stopped/);
  assert.match(source, /chat-stop-confirm/);
  assert.match(source, /chat-stop-confirm-accept/);
  assert.match(source, /chat-stop-confirm-cancel/);
  assert.match(source, /assertNoLifecycleTransition/);
  assert.match(source, /assertAiTurnCancelled/);
  assert.match(source, /oldScopeStoppedAndPersisted:\s*true/);
  assert.match(source, /project-pending-editor-restored/);
  assert.match(source, /mcp-d2a-pre-dispatch-denial/);
  assert.match(source, /D2A_EGRESS_DENIED/);
  assert.match(source, /propose_scene_body/);
  assert.match(source, /mcp-clean-external-write-reloaded/);
  assert.match(source, /mcp-dirty-external-write-conflict/);
  assert.match(source, /"get_mcp_config"/);
  assert.match(source, /--profile-egress-file/);
  assert.match(source, /argsPrefix/);
  assert.match(source, /writeFile\(\s*stateFile/);
  assert.match(source, /restricted:\s*true/);
  assert.match(source, /reason:\s*"restricted"/);
  assert.match(source, /rm\(stateFile,\s*\{\s*force:\s*true\s*\}\)/);
  assert.match(source, /chronicle_bulk_mutate/);
  assert.match(source, /chronicle-native-roundtrip-restored/);
  assert.match(source, /lint_term_dictionary_insert/);
  assert.match(source, /lint_term_dictionary_list/);
  assert.match(source, /lint-native-roundtrip-restored/);
  assert.match(source, /map_write_bundle/);
  assert.match(source, /map-native-roundtrip-restored/);
  assert.match(source, /project_snapshot_create/);
  assert.match(source, /project_snapshot_restore_context/);
  assert.match(source, /snapshot-native-roundtrip-restored/);
});

test("native round-trip fixtures route protected narrative seeds through typed writers", async () => {
  const source = await read(
    "electron/scripts/product-journey-native-roundtrips.mjs",
  );
  const registry = JSON.parse(
    await read("policies/narrative/protected-writers.json"),
  );
  const protectedTables = new Set(
    registry
      .filter((entry) => entry.enforcement === "active")
      .map((entry) => entry.table.toLowerCase()),
  );
  const mutationTargets = [
    ...source.matchAll(
      /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)/gi,
    ),
  ].map((match) => match[1].toLowerCase());

  assert.match(source, /"event_create"/);
  assert.match(source, /"tree_node_create"/);
  assert.deepEqual(
    mutationTargets.filter((table) => protectedTables.has(table)),
    [],
    "product fixtures must not seed active protected tables through generic SQL",
  );
});

test("product journey fixture mutations use the harness-owned non-renderer seam", async () => {
  const sources = await Promise.all([
    read("electron/scripts/product-journeys.mjs"),
    read("electron/scripts/product-journey-native-roundtrips.mjs"),
    read("electron/scripts/narrative-maintenance-product-journeys.mjs"),
  ]);
  for (const source of sources) {
    assert.doesNotMatch(
      source,
      /["`]db_execute(?:_batch)?["`]\s*,\s*\{[\s\S]{0,300}\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i,
      "fixture DML must not cross the renderer db_execute boundary",
    );
  }
  assert.match(sources[0], /harness\.executeFixtureOperations/);
  assert.match(sources[1], /relaunchAfterFixtureOperations/);
  assert.match(sources[2], /harness\.executeFixtureOperations/);
});

test("native round-trip fixture relaunch waits for matching Project authority", async () => {
  const source = await read(
    "electron/scripts/product-journey-native-roundtrips.mjs",
  );
  const helperIndex = source.indexOf(
    "relaunchAfterFixtureOperations: async (operations) => {",
  );
  const relaunchIndex = source.indexOf(
    "writing = await harness.launch(`${id}/write`)",
    helperIndex,
  );
  const authorityIndex = source.indexOf(
    "await projectIdFor(harness, writing.page)",
    relaunchIndex,
  );
  const mismatchIndex = source.indexOf(
    "reopenedProjectId !== projectId",
    authorityIndex,
  );
  const returnIndex = source.indexOf("return writing.page", mismatchIndex);

  assert.ok(
    helperIndex >= 0 &&
      helperIndex < relaunchIndex &&
      relaunchIndex < authorityIndex &&
      authorityIndex < mismatchIndex &&
      mismatchIndex < returnIndex,
    "fixture relaunch must wait for and verify Project authority before returning the page",
  );
});

test("product harness enables only the deterministic main-boundary AI provider", async () => {
  const source = await read("electron/scripts/product-journey-harness.mjs");
  assert.match(source, /GRIMODEX_PRODUCT_JOURNEY_FAKE_AI/);
  assert.match(source, /deterministic-v1/);
  assert.match(source, /env\[PRODUCT_JOURNEY_AI_ENV\]/);
});

test("performance smoke reuses the product journey boundary helpers", async () => {
  const source = await read("electron/scripts/smoke.mjs");

  assert.match(
    source,
    /import \{ invokeOk, waitUntil \} from "\.\/product-journey-harness\.mjs";/,
  );
  assert.doesNotMatch(source, /async function invokeOk\(/);
  assert.doesNotMatch(source, /async function waitUntil\(/);
});

test("product journey harness closes Electron when firstWindow fails", async (t) => {
  const app = {
    process: () => childProcessStub(),
    firstWindow: async () => {
      throw new Error("window was never created");
    },
  };
  const closed = [];
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    closeApp: async (launchedApp, page, phase) => {
      closed.push({ launchedApp, page, phase });
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  await assert.rejects(harness.launch("startup"), /window was never created/);
  await harness.dispose({ success: false, name: "startup-failure" });

  assert.deepEqual(closed, [
    {
      launchedApp: app,
      page: null,
      phase: "failure:startup-failure",
    },
  ]);
});

test("journey close timeout only includes framed close-veto lines from this launch", async (t) => {
  const stderr = new EventEmitter();
  const childProcess = childProcessStub({ stderr });
  const veto = "[close-veto] event=reply-late phase=request elapsedMs=1843";
  const { harness, app, page } = createActiveLaneHarness({
    childProcess,
    closeApp: (app, page, phase, options) =>
      closeElectronAppWithDiagnostics(app, page, phase, {
        ...options,
        timeoutMs: 5,
        processExitGraceMs: 5,
      }),
  });
  t.after(() => harness.dispose({ success: true }));
  app.close = async () => {
    stderr.emit("data", "[close-veto] event=issued\n");
    stderr.emit("end");
    childProcess.exitCode = 0;
    childProcess.emit("exit");
  };
  await harness.launch("write");
  await harness.close(app, page, "write");
  childProcess.exitCode = null;
  await harness.launch("restart");
  app.close = () => {
    stderr.emit("data", "unrelated\n[close-ve");
    stderr.emit("data", `to] event=dialog-open\n${veto}\nother\n`);
    return new Promise(() => {});
  };
  try {
    await assert.rejects(harness.close(app, page, "restart"), (error) => {
      const prefix = "restart app close timed out: ";
      assert.ok(error.message.startsWith(prefix));
      assert.deepEqual(
        JSON.parse(error.message.slice(prefix.length)).closeVetoLines,
        ["[close-veto] event=dialog-open", veto],
      );
      return true;
    });
  } finally {
    stderr.emit("end");
    childProcess.exitCode = 0;
    childProcess.emit("exit");
  }
});

for (const skip of [true, false]) {
  test(`journey pre-close screenshot records ${skip ? "skipped" : "timeout"} without blocking close`, async (t) => {
    const key = "GRIMODEX_PRODUCT_JOURNEY_SKIP_PRE_CLOSE_SCREENSHOT";
    const { env } = globalThis.process;
    const previous = env[key];
    if (skip) env[key] = "1";
    else delete env[key];
    t.after(() => {
      if (previous === undefined) delete env[key];
      else env[key] = previous;
    });
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "pre-close-"));
    const events = [];
    const { harness, app, page } = createActiveLaneHarness({
      artifactRoot,
      childProcess: childProcessStub(),
      closeApp: async () => events.push("close"),
    });
    t.after(async () => {
      await harness.dispose({ success: true });
      await rm(artifactRoot, { recursive: true, force: true });
    });
    page.screenshot = () => {
      events.push("screenshot");
      return new Promise(() => {});
    };
    await harness.launch("restart");
    await harness.close(app, page, "restart");
    assert.deepEqual(events, skip ? ["close"] : ["screenshot", "close"]);
    await harness.captureFailureArtifact("restart");
    const timeline = JSON.parse(
      await readFile(
        path.join(
          artifactRoot,
          "restart/runtime/diagnostics/authority-timeline.json",
        ),
        "utf8",
      ),
    );
    const shots = timeline.filter((e) => e.event === "pre-close-screenshot");
    assert.equal(shots.length, 1);
    assert.equal(shots[0].phase, "restart");
    assert.equal(shots[0].status, skip ? "skipped" : "timeout");
    assert.equal(shots[0].completedWithinTimeout, false);
    assert.ok(Number.isFinite(shots[0].elapsedMs));
  });
}

test("product journey harness retains the renderer screenshot before close", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-artifacts-"),
  );
  let pageClosed = false;
  const events = [];
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => pageClosed,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async ({ path: screenshotPath }) => {
      events.push("screenshot");
      await writeFile(screenshotPath, "renderer-state");
    },
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    electronLauncher: {
      launch: async () => app,
    },
    mainProcessNoiseAllowlist: [
      {
        id: "test-main-noise-only",
        phases: ["editor-persistence/write"],
        reason:
          "Proves a main-only allowance never suppresses renderer errors.",
        expiresOn: "2099-12-31",
        pattern: /lifecycle read failed/,
      },
    ],
    closeApp: async () => {
      events.push("close");
      pageClosed = true;
      mainStderr.emit("end");
    },
  });
  t.after(async () => {
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const launched = await harness.launch("editor-persistence/write");
  mainStderr.emit("data", "Error: lifecycle read failed\n");
  harness.recordTimeline("test-authority", { workspace: "workspace-a" });
  await harness.close(launched.app, launched.page, "editor-persistence/write");
  await harness.dispose({
    success: false,
    name: "editor-persistence",
  });

  assert.deepEqual(events, ["screenshot", "close"]);
  assert.equal(
    await readFile(
      path.join(artifactRoot, "editor-persistence", "renderer.png"),
      "utf8",
    ),
    "renderer-state",
  );
  const timeline = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "editor-persistence",
        "runtime",
        "diagnostics",
        "authority-timeline.json",
      ),
      "utf8",
    ),
  );
  const shots = timeline.filter((e) => e.event === "pre-close-screenshot");
  assert.equal(shots.length, 1);
  assert.equal(shots[0].status, "completed");
  assert.equal(shots[0].completedWithinTimeout, true);
  assert.ok(shots[0].elapsedMs >= 0);
  assert.ok(
    timeline.some(
      (event) =>
        event.event === "test-authority" && event.workspace === "workspace-a",
    ),
  );
  assert.equal(
    await readFile(
      path.join(
        artifactRoot,
        "editor-persistence",
        "runtime",
        "diagnostics",
        "main.log",
      ),
      "utf8",
    ),
    "  [product:editor-persistence/write:main] Error: lifecycle read failed\n",
  );
  assert.equal(
    await readFile(
      path.join(
        artifactRoot,
        "editor-persistence",
        "runtime",
        "diagnostics",
        "renderer.log",
      ),
      "utf8",
    ),
    "",
  );
  const rendererDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "editor-persistence",
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.deepEqual(
    {
      rendererErrorCount: rendererDiagnostics.rendererErrorCount,
      pageErrors: rendererDiagnostics.pageErrors,
      mainErrorCount: rendererDiagnostics.mainErrorCount,
      unallowedMainErrors: rendererDiagnostics.unallowedMainErrors,
      mainCleanPass: rendererDiagnostics.mainCleanPass,
      cleanPass: rendererDiagnostics.cleanPass,
    },
    {
      rendererErrorCount: 0,
      pageErrors: [],
      mainErrorCount: 1,
      unallowedMainErrors: [],
      mainCleanPass: true,
      cleanPass: true,
    },
  );
  const mainDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        "editor-persistence",
        "runtime",
        "diagnostics",
        "main-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.deepEqual(
    mainDiagnostics.map(({ phase, message, classification, allowance }) => ({
      phase,
      message,
      classification,
      allowance,
    })),
    [
      {
        phase: "editor-persistence/write",
        message: "Error: lifecycle read failed\n",
        classification: "error",
        allowance: {
          id: "test-main-noise-only",
          phases: ["editor-persistence/write"],
          reason:
            "Proves a main-only allowance never suppresses renderer errors.",
          expiresOn: "2099-12-31",
          pattern: "/lifecycle read failed/",
        },
      },
    ],
  );
});

test("lane failure retains one live renderer frame before final diagnostics", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-lane-screenshot-"),
  );
  const phase = "observability/lane-screenshot";
  const artifactName = "observability-lane-screenshot";
  const child = childProcessStub({ pid: 424306 });
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    child.exitCode = 0;
    child.signalCode = null;
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    return true;
  };
  let pageClosed = false;
  let screenshotCalls = 0;
  const page = {
    isClosed: () => pageClosed,
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    screenshot: async ({ path: screenshotPath }) => {
      assert.equal(pageClosed, false, "renderer frame must be captured live");
      screenshotCalls += 1;
      await writeFile(screenshotPath, "lane-renderer-frame");
    },
  };
  const events = [];
  const { harness } = createActiveLaneHarness({
    artifactRoot,
    childProcess: child,
    page,
    closeApp: async () => {
      events.push("close");
      pageClosed = true;
    },
  });
  t.after(async () => {
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  await harness.launch(phase);
  await assert.rejects(
    harness.withLaneWatchdog(() => new Promise(() => {}), {
      phase,
      timeoutMs: 15,
    }),
    /watchdog.*lane-screenshot/i,
  );

  assert.equal(screenshotCalls, 1);
  assert.deepEqual(events, ["close"]);
  assert.equal(
    await readFile(
      path.join(artifactRoot, artifactName, "renderer.png"),
      "utf8",
    ),
    "lane-renderer-frame",
  );
  const diagnostics = await readRetainedDiagnostics(artifactRoot, artifactName);
  assert.equal(diagnostics.cleanPass, false);
  assert.ok(
    diagnostics.closeDiagnostics?.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ProductJourneyLaneWatchdogError",
    ),
    JSON.stringify(diagnostics),
  );
  assert.deepEqual(await readdir(artifactRoot), [artifactName]);
  await harness.dispose({ success: false, name: artifactName });
  assert.equal(screenshotCalls, 1);
});

test("lane cleanup survives a renderer screenshot availability failure", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-screenshot-guard-"),
  );
  const phase = "observability/screenshot-guard";
  const artifactName = "observability-screenshot-guard";
  const child = childProcessStub({ pid: 424309 });
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    child.exitCode = 0;
    child.signalCode = null;
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    return true;
  };
  const page = {
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    isClosed: () => {
      throw new Error("page state unavailable");
    },
    screenshot: async () => {
      throw new Error("screenshot must not be required for cleanup");
    },
  };
  let closeCalls = 0;
  const { harness } = createActiveLaneHarness({
    artifactRoot,
    childProcess: child,
    page,
    closeApp: async () => {
      closeCalls += 1;
    },
  });
  t.after(async () => {
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  let unhandledRejections = 0;
  const onUnhandledRejection = () => {
    unhandledRejections += 1;
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    await harness.launch(phase);
    await assert.rejects(
      harness.withLaneWatchdog(() => new Promise(() => {}), {
        phase,
        timeoutMs: 15,
      }),
      /watchdog.*screenshot-guard/i,
    );
    const diagnostics = await readRetainedDiagnostics(
      artifactRoot,
      artifactName,
    );
    assert.equal(closeCalls, 1);
    assert.deepEqual(child.killSignals, ["SIGTERM"]);
    assert.equal(child.exitCode, 0);
    assert.equal(diagnostics.cleanPass, false);
    assert.ok(
      diagnostics.closeDiagnostics?.some(
        (issue) =>
          issue.fatal === true &&
          issue.errorName === "ProductJourneyLaneWatchdogError",
      ),
      JSON.stringify(diagnostics),
    );
    assert.deepEqual(await readdir(artifactRoot), [artifactName]);
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
  }
  assert.equal(unhandledRejections, 0);
});

test("product journey harness keeps warnings diagnostic but fails closed on close-time renderer errors", async (t) => {
  const listeners = new Map();
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: (event, listener) => {
      listeners.set(event, listener);
    },
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    mainProcessNoiseAllowlist: [
      {
        id: "renderer-is-never-allowlisted",
        phases: ["project-switch"],
        reason: "This allowance applies only to matching main stderr.",
        expiresOn: "2099-12-31",
        pattern: /lifecycle read failed/,
      },
    ],
    closeApp: async () => {
      mainStderr.emit("end");
      setImmediate(() => {
        listeners.get("console")?.({
          type: () => "error",
          text: () => "[Global] unhandled rejection: lifecycle read failed",
          location: () => ({
            url: "app://renderer/main.js",
            lineNumber: 42,
            columnNumber: 7,
          }),
        });
        setImmediate(() => {
          listeners.get("pageerror")?.(
            Object.assign(new Error("lifecycle read failed"), {
              stack: "Error: lifecycle read failed\n    at MessageBadge",
            }),
          );
        });
      });
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("project-switch");
  mainStderr.emit("data", "Error: lifecycle read failed\n");
  listeners.get("console")?.({
    type: () => "warning",
    text: () => "optional renderer warning",
    location: () => ({}),
  });
  await harness.close(launched.app, launched.page, "project-switch");

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.ok(error instanceof Error);
  assert.match(error.message, /renderer diagnostics failed/i);
  assert.deepEqual(error.diagnostics, {
    rendererErrorCount: 1,
    pageErrors: [
      {
        phase: "project-switch",
        name: "Error",
        message: "lifecycle read failed",
        stack: "Error: lifecycle read failed\n    at MessageBadge",
      },
    ],
    mainErrorCount: 1,
    unallowedMainErrors: [],
    mainCleanPass: true,
    cleanPass: false,
  });
});

test("product journey harness reports a clean pass when renderer output contains warnings only", async (t) => {
  const listeners = new Map();
  const page = {
    isClosed: () => false,
    on: (event, listener) => {
      listeners.set(event, listener);
    },
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub(),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    closeApp: async () => undefined,
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("warning-only");
  listeners.get("console")?.({
    type: () => "warning",
    text: () => "tokenizer heuristic fallback",
    location: () => ({}),
  });
  await harness.close(launched.app, launched.page, "warning-only");

  assert.deepEqual(await harness.finalizeDiagnostics(), {
    rendererErrorCount: 0,
    pageErrors: [],
    mainErrorCount: 0,
    unallowedMainErrors: [],
    mainCleanPass: true,
    cleanPass: true,
  });
  await harness.dispose({ success: true, name: "warning-only" });
});

test("product journey harness fails closed on unallowed error-class main stderr", async (t) => {
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    mainProcessNoiseAllowlist: [
      {
        id: "known-current-phase",
        phases: ["main-gate"],
        reason: "Known bounded shutdown error in this exact phase.",
        expiresOn: "2099-12-31",
        pattern: /known shutdown error/,
      },
      {
        id: "wrong-phase",
        phases: ["another-phase"],
        reason: "Must not match outside the declared phase.",
        expiresOn: "2099-12-31",
        pattern: /phase mismatch/,
      },
      {
        id: "expired",
        phases: ["main-gate"],
        reason: "Must not match after its expiry.",
        expiresOn: "2000-01-01",
        pattern: /expired allowance/,
      },
      {
        id: "wrong-pattern",
        phases: ["main-gate"],
        reason: "Must not match a different stderr message.",
        expiresOn: "2099-12-31",
        pattern: /a different failure/,
      },
    ],
    closeApp: async () => {
      mainStderr.emit("end");
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("main-gate");
  mainStderr.emit(
    "data",
    "Debugger ending on ws://127.0.0.1:9229/session\nFor help, see: https://nodejs.org/\n",
  );
  mainStderr.emit("data", "Error: known shutdown error\n");
  mainStderr.emit("data", "Error: phase mismatch\n");
  mainStderr.emit("data", "Error: expired allowance\n");
  mainStderr.emit("data", "Fatal: unmatched failure\n");
  mainStderr.emit("data", "UnhandledPromiseRejectionWarning: write rejected\n");
  await harness.close(launched.app, launched.page, "main-gate");

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.equal(error?.name, "MainProcessDiagnosticsError");
  assert.match(error.message, /main-process diagnostics failed/i);
  const { unallowedMainErrors, ...summary } = error.diagnostics;
  assert.deepEqual(summary, {
    rendererErrorCount: 0,
    pageErrors: [],
    mainErrorCount: 5,
    mainCleanPass: false,
    cleanPass: false,
  });
  assert.deepEqual(
    unallowedMainErrors.map(({ phase, message }) => ({ phase, message })),
    [
      { phase: "main-gate", message: "Error: phase mismatch\n" },
      { phase: "main-gate", message: "Error: expired allowance\n" },
      { phase: "main-gate", message: "Fatal: unmatched failure\n" },
      {
        phase: "main-gate",
        message: "UnhandledPromiseRejectionWarning: write rejected\n",
      },
    ],
  );
});

test("expired default Ubuntu Xvfb allowances leave every error unallowed", async (t) => {
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    closeApp: async () => {
      mainStderr.emit("end");
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  assert.equal(MAIN_PROCESS_NOISE_ALLOWLIST.length, 5);
  assert.ok(
    MAIN_PROCESS_NOISE_ALLOWLIST.every(
      (allowance) =>
        allowance.id !== "ubuntu-xvfb-restore-reload-shared-image-skia" &&
        !allowance.pattern.source.includes("ProduceSkia"),
    ),
    "the restore reload ProduceSkia exception was removed after #710",
  );
  const mainMessages = [
    '[6341:0730/134519.105645:ERROR:dbus/bus.cc:405] Failed to connect to the bus: Could not parse server address: Unknown address type (examples of valid types are "tcp" and on UNIX "unix")\n',
    "[6341:0730/134519.106425:ERROR:dbus/object_proxy.cc:572] Failed to call method: org.freedesktop.DBus.NameHasOwner: object_path= /org/freedesktop/DBus: unknown error type: \n",
    "[6468:0730/134521.502865:ERROR:gpu/command_buffer/service/context_group.cc:148] ContextResult::kFatalFailure: WebGL2 blocklisted\n",
    "[8054:0730/135929.157713:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:395] SharedImageManager::ProduceMemory: Trying to Produce a Memory representation from a non-existent mailbox.\n",
    "Fatal: database corruption\n",
  ];
  const launched = await harness.launch("configure");
  for (const message of mainMessages) mainStderr.emit("data", message);
  await harness.close(launched.app, launched.page, "configure");

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.equal(error?.name, "MainProcessDiagnosticsError");
  assert.equal(error.diagnostics.mainErrorCount, mainMessages.length);
  assert.equal(error.diagnostics.mainCleanPass, false);
  assert.deepEqual(
    error.diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
      phase,
      message,
    })),
    mainMessages.map((message) => ({ phase: "configure", message })),
  );
});

for (const phase of [
  "chronicle-extract-review-apply-reopen/reopen",
  "chronicle-extract-edit-approve-apply-reopen/reopen",
  "chronicle-extract-current-scene-apply-reopen/reopen",
]) {
  test(`GTK dialog handler line is allowed only up to the dialogs opened in the same phase: ${phase}`, async (t) => {
    const allowance = MAIN_PROCESS_NOISE_ALLOWLIST.find(
      ({ id }) => id === "electron-gtk-message-box-handler",
    );
    assert.equal(allowance.expiresOn, "2027-03-31");
    assert.match(allowance.reason, /Electron 43\.8\.3 の GTK の確認窓/);
    assert.deepEqual(
      MAIN_PROCESS_NOISE_ALLOWLIST.filter(({ phases }) =>
        phases.includes(phase),
      ).map(({ id }) => id),
      [allowance.id],
    );
    const opened =
      "[close-veto] event=dialog-open requestId=1 phase=request elapsedMs=2001\n";
    const gtk =
      "[1263732:1224/110607.474256:ERROR:content/browser/browser_main_loop.cc:276] GLib-GObject: ../glib/gobject/gsignal.c:2723: instance '0x3dc000b50c0' has no handler with id '3414'\n";
    const otherBuild =
      "[77:0101/000000.000001:ERROR:content/browser/browser_main_loop.cc:9] GLib-GObject: gsignal.c:2685: instance '0x55d0a1b2c3d4' has no handler with id '7'\n";
    for (const { name, earlier, lines, unallowed } of [
      {
        name: "one line per opened dialog",
        lines: [opened, gtk, opened, otherBuild],
        unallowed: [],
      },
      {
        name: "dialog opened after the close was issued",
        lines: [
          "[close-veto] event=dialog-open requestId=1 elapsedMs=1500\n",
          gtk,
        ],
        unallowed: [],
      },
      { name: "no opened dialog", lines: [gtk], unallowed: [gtk] },
      {
        name: "dialog opened in another phase",
        earlier: [opened],
        lines: [gtk],
        unallowed: [gtk],
      },
      {
        name: "more lines than opened dialogs",
        lines: [opened, gtk, otherBuild],
        unallowed: [otherBuild],
      },
    ].map((entry) => ({ earlier: [], ...entry }))) {
      await t.test(name, async (t) => {
        t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-24") });
        const artifactRoot = await mkdtemp(
          path.join(os.tmpdir(), "gtk-dialog-boundary-"),
        );
        t.after(() => rm(artifactRoot, { recursive: true, force: true }));
        let mainStderr;
        const page = {
          isClosed: () => false,
          on: () => undefined,
          waitForFunction: async () => undefined,
          screenshot: async () => undefined,
        };
        const harness = createProductJourneyHarness({
          artifactRoot,
          mainCjs: "/tmp/fake-main.cjs",
          electronBin: "/tmp/fake-electron",
          electronLauncher: {
            launch: async () => {
              mainStderr = new EventEmitter();
              const stderr = mainStderr;
              return {
                firstWindow: async () => page,
                process: () => childProcessStub({ stderr }),
              };
            },
          },
          closeApp: async () => {
            mainStderr.emit("end");
          },
        });
        t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));
        for (const [launchPhase, messages] of [
          ["configure", earlier],
          [phase, lines],
        ]) {
          const launched = await harness.launch(launchPhase);
          for (const message of messages) mainStderr.emit("data", message);
          await harness.close(launched.app, launched.page, launchPhase);
        }

        const error = await harness.finalizeDiagnostics().then(
          () => null,
          (cause) => cause,
        );
        assert.deepEqual(
          (error?.diagnostics.unallowedMainErrors ?? []).map(
            ({ message }) => message,
          ),
          unallowed,
        );
      });
    }
  });
}

test("restore reload ProduceSkia warning has no allowance in any phase", async (t) => {
  const exact =
    "[146128:0824/022134.434622:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:254] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.\n";
  for (const { name, phase, message, now = "2026-10-31" } of [
    ...[
      "c2-5b-restore-verify-rebuild-verify/restore",
      "c2-zc-canonical-authority-cutover/restore",
      "c2-zc-post-marker-lifecycle/bootstrap-restore",
    ].map((phase) => ({
      name: `exact message in former allowance phase ${phase}`,
      phase,
      message: exact,
    })),
    {
      name: "exact message in an open phase",
      phase: "c2-5b-restore-verify-rebuild-verify/open",
      message: exact,
    },
    {
      name: "near match in restore",
      phase: "c2-5b-restore-verify-rebuild-verify/restore",
      message: exact.replace("ProduceSkia:", "ProduceSkiaNearMatch:"),
    },
    {
      name: "other GPU error in restore",
      phase: "c2-5b-restore-verify-rebuild-verify/restore",
      message: exact.replace("ProduceSkia:", "ProduceMemory:"),
    },
    {
      name: "exact message before the former expiry date",
      phase: "c2-5b-restore-verify-rebuild-verify/restore",
      message: exact,
      now: "2026-10-03",
    },
  ]) {
    await t.test(name, async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: new Date(now) });
      const artifactRoot = await mkdtemp(
        path.join(os.tmpdir(), "skia-boundary-"),
      );
      t.after(() => rm(artifactRoot, { recursive: true, force: true }));
      const mainStderr = new EventEmitter();
      const page = {
        isClosed: () => false,
        on: () => undefined,
        waitForFunction: async () => undefined,
        screenshot: async () => undefined,
      };
      const app = {
        firstWindow: async () => page,
        process: () => childProcessStub({ stderr: mainStderr }),
      };
      const harness = createProductJourneyHarness({
        artifactRoot,
        mainCjs: "/tmp/fake-main.cjs",
        electronBin: "/tmp/fake-electron",
        electronLauncher: {
          launch: async () => app,
        },
        closeApp: async () => {
          mainStderr.emit("end");
        },
      });
      t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

      const launched = await harness.launch(phase);
      mainStderr.emit("data", message);
      await harness.close(launched.app, launched.page, phase);

      const error = await harness.finalizeDiagnostics().then(
        () => null,
        (cause) => cause,
      );
      assert.equal(error?.name ?? null, "MainProcessDiagnosticsError");
      const diagnostics = harness.diagnostics();
      assert.equal(diagnostics.mainErrorCount, 1);
      assert.equal(diagnostics.mainCleanPass, false);
      assert.deepEqual(
        diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
          phase,
          message,
        })),
        [{ phase, message }],
      );
      await harness.captureFailureArtifact("boundary");
      const records = JSON.parse(
        await readFile(
          path.join(
            artifactRoot,
            "boundary",
            "runtime",
            "diagnostics",
            "main-diagnostics.json",
          ),
          "utf8",
        ),
      );
      assert.equal(records.length, 1);
      assert.equal(records[0].phase, phase);
      assert.equal(records[0].message, message);
      assert.equal(records[0].classification, "error");
      assert.equal(records[0].allowance, null);
      assert.equal(Object.hasOwn(records[0], "deferredAllowanceId"), false);
      assert.equal(Object.hasOwn(records[0], "guardReceiptId"), false);
    });
  }
});

test("restore reload guard verifies a recovered WebGL reload and never allows a Skia warning", async (t) => {
  const exact =
    "[146128:0824/022134.434622:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:254] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.\n";
  const png = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(8, 16);
  png.writeUInt32BE(8, 20);
  const phases = [
    "c2-5b-restore-verify-rebuild-verify/restore",
    "c2-zc-canonical-authority-cutover/restore",
    "c2-zc-post-marker-lifecycle/bootstrap-restore",
  ];
  // Without a warning a recovered reload passes. Any ProduceSkia warning, even
  // one bound to a recovered reload inside the former allowance phases and
  // before its former expiry, is an ordinary main-process error.
  const cases = [
    ...phases.map((phase) => ({
      name: `recovered ${phase}`,
      phase,
      message: null,
    })),
    ...phases.map((phase) => ({
      name: `recovered ${phase} with one exact warning`,
      phase,
    })),
    { name: "warning before the guard", emission: "before" },
    { name: "warning after the callback", emission: "after" },
    { name: "two exact warnings", warningCount: 2 },
    {
      name: "no main-frame navigation",
      navigationCount: 0,
      recoveryFails: true,
    },
    {
      name: "two main-frame navigations",
      navigationCount: 2,
      recoveryFails: true,
    },
    { name: "unchanged time origin", changeOrigin: false, recoveryFails: true },
    {
      name: "callback throws after warning",
      callbackThrows: true,
      recoveryFails: true,
    },
    {
      name: "page closes during restore",
      pageCloses: true,
      recoveryFails: true,
    },
    {
      name: "renderer fallback",
      proof: { renderer: "none" },
      recoveryFails: true,
    },
    {
      name: "lost context",
      proof: { contextLost: true },
      recoveryFails: true,
    },
    {
      name: "blank canvas pixels",
      pixels: { nonBlankPixels: false },
      recoveryFails: true,
    },
    {
      name: "no UI interaction",
      proof: { interaction: false },
      recoveryFails: true,
    },
    {
      name: "exact warning in a non-restore phase",
      phase: "c2-zc-canonical-authority-cutover/open",
    },
    { name: "exact warning after the former expiry date", now: "2026-11-11" },
    {
      name: "near-match GPU warning",
      message: exact.replace("ProduceSkia:", "ProduceSkiaNearMatch:"),
    },
    {
      name: "warning long after the navigation",
      earlyMs: 5_001,
    },
    {
      name: "recovered non-restore phase without warning",
      phase: "c2-zc-canonical-authority-cutover/open",
      message: null,
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      t.mock.timers.enable({
        apis: ["Date"],
        now: new Date(scenario.now ?? "2026-10-03T00:00:00Z"),
      });
      const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "skia-guard-"));
      t.after(() => rm(artifactRoot, { recursive: true, force: true }));
      const stderr = new EventEmitter();
      const frame = {};
      let timeOrigin = 100;
      let pageClosed = false;
      const page = new EventEmitter();
      page.isClosed = () => pageClosed;
      page.mainFrame = () => frame;
      page.evaluate = async (fn) =>
        fn.toString().includes("performance.timeOrigin") ? timeOrigin : [];
      page.waitForFunction = async () => undefined;
      page.screenshot = async () => undefined;
      page.locator = (selector) => {
        assert.equal(selector, "[data-editor-ambient] canvas");
        return {
          screenshot: async (options) => {
            assert.match(
              options.style,
              /html, body \{ background: #000 !important; \}/,
            );
            assert.match(
              options.style,
              /body \* \{ visibility: hidden !important; \}/,
            );
            assert.match(
              options.style,
              /\[data-editor-ambient\] canvas \{ visibility: visible !important; background: #000 !important; \}/,
            );
            assert.doesNotMatch(
              options.style,
              /\[data-editor-ambient\]\s*(?:,|\*)/,
            );
            return png;
          },
        };
      };
      let appEvaluations = 0;
      const app = {
        firstWindow: async () => page,
        process: () => childProcessStub({ stderr }),
        evaluate: async (_fn, screenshotBase64) => {
          appEvaluations += 1;
          assert.equal(screenshotBase64, png.toString("base64"));
          return {
            width: 8,
            height: 8,
            pixelSampleCount: 64,
            nonBlankPixels: true,
            ...scenario.pixels,
          };
        },
      };
      const harness = createProductJourneyHarness({
        artifactRoot,
        mainCjs: "/tmp/fake-main.cjs",
        electronBin: "/tmp/fake-electron",
        electronLauncher: { launch: async () => app },
        closeApp: async () => stderr.emit("end"),
      });
      t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

      const phase = scenario.phase ?? phases[0];
      const launched = await harness.launch(phase);
      const message = scenario.message === undefined ? exact : scenario.message;
      if (scenario.emission === "before") stderr.emit("data", message);
      const restore = harness.withRestoreRendererReload(page, async () => {
        if (scenario.name === `recovered ${phases[0]}`) {
          await assert.rejects(
            harness.withRestoreRendererReload(page, async () => undefined),
            /one live, unused launch/,
          );
        }
        if (scenario.emission !== "before" && scenario.emission !== "after") {
          for (let n = 0; n < (scenario.warningCount ?? 1); n += 1) {
            if (message) stderr.emit("data", message);
          }
        }
        if (scenario.earlyMs) {
          t.mock.timers.setTime(Date.now() + scenario.earlyMs);
        }
        if ((scenario.navigationCount ?? 1) > 0) {
          if (scenario.changeOrigin !== false) timeOrigin = 200;
          for (let n = 0; n < (scenario.navigationCount ?? 1); n += 1) {
            page.emit("framenavigated", frame);
          }
        }
        if (scenario.pageCloses) pageClosed = true;
        if (scenario.callbackThrows) {
          throw new Error("deliberate restore callback failure");
        }
        return {
          renderer: "webgl",
          canvasSelector: "[data-editor-ambient] canvas",
          canvasWidth: 8,
          canvasHeight: 8,
          contextLost: false,
          drawCount: 2,
          interaction: true,
          timeOrigin,
          ...scenario.proof,
        };
      });
      if (scenario.recoveryFails) {
        await assert.rejects(
          restore,
          scenario.callbackThrows
            ? /deliberate restore callback failure/
            : /restore reload/,
        );
      } else {
        await restore;
      }
      if (scenario.name === `recovered ${phases[0]}`) {
        await assert.rejects(
          harness.withRestoreRendererReload(page, async () => undefined),
          /one live, unused launch/,
        );
      }
      if (scenario.emission === "after" && message)
        stderr.emit("data", message);
      await harness.close(launched.app, launched.page, phase);
      const diagnosticError = await harness.finalizeDiagnostics().then(
        () => null,
        (error) => error,
      );
      const allowed = message === null && scenario.recoveryFails !== true;
      assert.equal(
        diagnosticError?.name ?? null,
        allowed ? null : "MainProcessDiagnosticsError",
      );
      const diagnostics = harness.diagnostics();
      assert.equal(diagnostics.mainCleanPass, allowed);
      assert.equal(
        diagnostics.mainErrorCount,
        message ? (scenario.warningCount ?? 1) : 0,
      );
      assert.equal(diagnostics.restoreReloadGuards.length, 1);
      assert.equal(page.listenerCount("framenavigated"), 0);
      const receipt = diagnostics.restoreReloadGuards[0];
      assert.equal(
        receipt.status,
        scenario.recoveryFails ? "failed" : "verified",
      );
      for (const removed of [
        "runtime",
        "armedSequence",
        "completedSequence",
        "exactWarningCount",
        "allowanceApplied",
      ]) {
        assert.equal(Object.hasOwn(receipt, removed), false, removed);
      }
      if (!scenario.recoveryFails) assert.equal(appEvaluations, 1);
      if (scenario.name === `recovered ${phases[0]} with one exact warning`) {
        assert.deepEqual(
          diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
            phase,
            message,
          })),
          [{ phase: phases[0], message: exact }],
        );
      }
      if (scenario.name === `recovered ${phases[0]}`) {
        assert.equal(receipt.proof.pixelSampleCount, 64);
        assert.equal(receipt.proof.nonBlankPixels, true);
        assert.equal(
          receipt.proof.screenshotSha256,
          createHash("sha256").update(png).digest("hex"),
        );
        assert.deepEqual(await readFile(receipt.proof.screenshotPath), png);
        await harness.captureFailureArtifact("boundary");
        const records = JSON.parse(
          await readFile(
            path.join(
              artifactRoot,
              "boundary",
              "runtime",
              "diagnostics",
              "main-diagnostics.json",
            ),
            "utf8",
          ),
        );
        assert.deepEqual(records, []);
        const timeline = JSON.parse(
          await readFile(
            path.join(
              artifactRoot,
              "boundary",
              "runtime",
              "diagnostics",
              "authority-timeline.json",
            ),
            "utf8",
          ),
        );
        assert.ok(
          timeline.some((entry) => entry.event === "restore-reload-guard"),
        );
      }
    });
  }
});

test("expired C2-ZC Skia mailbox allowance fails clean diagnostics", async (t) => {
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    closeApp: async () => {
      mainStderr.emit("end");
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const phase = "c2-zc-canonical-authority-cutover/restore";
  const launched = await harness.launch(phase);
  mainStderr.emit(
    "data",
    "[1145775:0828/155801.947748:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:254] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.\n",
  );
  await harness.close(launched.app, launched.page, phase);

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.equal(error?.name, "MainProcessDiagnosticsError");
  assert.equal(error.diagnostics.mainErrorCount, 1);
  assert.equal(error.diagnostics.mainCleanPass, false);
  assert.deepEqual(
    error.diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
      phase,
      message,
    })),
    [
      {
        phase,
        message:
          "[1145775:0828/155801.947748:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:254] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.\n",
      },
    ],
  );
});

test("C2-ZC Skia mailbox allowance remains phase- and message-exact", async (t) => {
  const exact =
    "[1145775:0828/155801.947748:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:254] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.\n";
  for (const [phase, message] of [
    ["c2-zc-canonical-authority-cutover/open", exact],
    ["c2-zc-canonical-authority-cutover/typed-write", exact],
    [
      "c2-zc-canonical-authority-cutover/restore",
      exact.replace("ProduceSkia:", "ProduceSkiaNearMatch:"),
    ],
  ]) {
    const mainStderr = new EventEmitter();
    const page = {
      isClosed: () => false,
      on: () => undefined,
      waitForFunction: async () => undefined,
      screenshot: async () => undefined,
    };
    const app = {
      firstWindow: async () => page,
      process: () => childProcessStub({ stderr: mainStderr }),
    };
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      electronLauncher: {
        launch: async () => app,
      },
      closeApp: async () => {
        mainStderr.emit("end");
      },
    });
    t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

    const launched = await harness.launch(phase);
    mainStderr.emit("data", message);
    await harness.close(launched.app, launched.page, phase);
    const error = await harness.finalizeDiagnostics().then(
      () => null,
      (cause) => cause,
    );
    assert.equal(error?.name, "MainProcessDiagnosticsError", phase);
    assert.deepEqual(
      error?.diagnostics.unallowedMainErrors.map(
        ({ phase: actualPhase }) => actualPhase,
      ),
      [phase],
      phase,
    );
  }
});

test("shared-image mailbox noise remains gated outside configure and for near matches", async (t) => {
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    closeApp: async () => {
      mainStderr.emit("end");
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("chat-stream-project-switch");
  mainStderr.emit(
    "data",
    "[8054:0730/135929.157713:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:395] SharedImageManager::ProduceMemory: Trying to Produce a Memory representation from a non-existent mailbox.\n",
  );
  mainStderr.emit(
    "data",
    "[8054:0730/135929.157830:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:395] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.\n",
  );
  await harness.close(
    launched.app,
    launched.page,
    "chat-stream-project-switch",
  );

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.equal(error?.name, "MainProcessDiagnosticsError");
  assert.equal(error.diagnostics.mainErrorCount, 2);
  assert.deepEqual(
    error.diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
      phase,
      message,
    })),
    [
      {
        phase: "chat-stream-project-switch",
        message:
          "[8054:0730/135929.157713:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:395] SharedImageManager::ProduceMemory: Trying to Produce a Memory representation from a non-existent mailbox.\n",
      },
      {
        phase: "chat-stream-project-switch",
        message:
          "[8054:0730/135929.157830:ERROR:gpu/command_buffer/service/shared_image/shared_image_manager.cc:395] SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.\n",
      },
    ],
  );
});

test("product journey harness frames main stderr lines before applying allowances", async (t) => {
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    mainProcessNoiseAllowlist: [
      {
        id: "known-current-phase",
        phases: ["main-framing"],
        reason: "Only this one complete stderr line is known noise.",
        expiresOn: "2099-12-31",
        pattern: /^Error: known shutdown error\n$/,
      },
    ],
    closeApp: async () => {
      mainStderr.emit("end");
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("main-framing");
  mainStderr.emit(
    "data",
    "Error: known shutdown error\nFatal: coalesced database corruption\nErr",
  );
  mainStderr.emit(
    "data",
    "or: split-boundary persistence failure\nTypeError: trailing fragment",
  );
  await harness.close(launched.app, launched.page, "main-framing");

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.equal(error?.name, "MainProcessDiagnosticsError");
  assert.deepEqual(
    error.diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
      phase,
      message,
    })),
    [
      {
        phase: "main-framing",
        message: "Fatal: coalesced database corruption\n",
      },
      {
        phase: "main-framing",
        message: "Error: split-boundary persistence failure\n",
      },
      {
        phase: "main-framing",
        message: "TypeError: trailing fragment",
      },
    ],
  );
  assert.equal(error.diagnostics.mainErrorCount, 4);
});

test("product journey harness waits for delayed main stderr before finalizing", async (t) => {
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    mainProcessDrainTimeoutMs: 250,
    closeApp: async () => {
      setTimeout(() => {
        mainStderr.emit("data", "Fatal: emitted after process exit\n");
        mainStderr.emit("end");
      }, 20);
    },
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("main-delayed");
  await harness.close(launched.app, launched.page, "main-delayed");

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.equal(error?.name, "MainProcessDiagnosticsError");
  assert.deepEqual(
    error.diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
      phase,
      message,
    })),
    [
      {
        phase: "main-delayed",
        message: "Fatal: emitted after process exit\n",
      },
    ],
  );
});

test("product journey harness fails closed when main stderr never drains", async (t) => {
  const mainStderr = new EventEmitter();
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub({ stderr: mainStderr }),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    mainProcessDrainTimeoutMs: 20,
    closeApp: async () => undefined,
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("main-drain-timeout");
  await harness.close(launched.app, launched.page, "main-drain-timeout");

  const error = await harness.finalizeDiagnostics().then(
    () => null,
    (cause) => cause,
  );
  assert.equal(error?.name, "MainProcessDiagnosticsError");
  assert.deepEqual(
    error.diagnostics.unallowedMainErrors.map(({ phase, message }) => ({
      phase,
      message,
    })),
    [
      {
        phase: "main-drain-timeout",
        message:
          "Main stderr stream did not end or close within 20ms after application close.",
      },
    ],
  );
});

test("product journey harness opts in before launch and reads structured lifecycle events", async (t) => {
  const lifecycleEvents = [
    {
      schemaVersion: 1,
      transitionId: "project:trace",
      sequence: 0,
      timestampMs: 100,
      kind: "project",
      phase: "switch-requested",
      from: { projectId: "a" },
      to: { projectId: "b" },
    },
  ];
  let initScriptConfig = null;
  const page = {
    isClosed: () => false,
    on: () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
    evaluate: async (_operation, argument) => {
      if (typeof argument === "string") return lifecycleEvents;
      return undefined;
    },
  };
  const app = {
    context: () => ({
      addInitScript: async (_operation, config) => {
        initScriptConfig = config;
      },
    }),
    firstWindow: async () => page,
    process: () => childProcessStub(),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    electronLauncher: {
      launch: async () => app,
    },
    closeApp: async () => undefined,
  });
  t.after(() => rm(harness.tmpRoot, { recursive: true, force: true }));

  const launched = await harness.launch("lifecycle-trace");
  assert.equal(
    initScriptConfig.optInKey,
    "__GRIMODEX_PRODUCT_JOURNEY_LIFECYCLE_TRACE__",
  );
  assert.equal(initScriptConfig.eventName, "grimodex:lifecycle-trace");
  assert.deepEqual(
    await harness.readLifecycleTrace(launched.page),
    lifecycleEvents,
  );

  await harness.close(launched.app, launched.page, "lifecycle-trace");
  await harness.dispose({ success: true, name: "lifecycle-trace" });
});

test("invokeOk hard-stops a hung renderer operation with phase, command, and request identity", async () => {
  const result = invokeOk(
    {
      evaluate: async () => new Promise(() => {}),
    },
    "hung_command",
    { secret: "must-not-be-logged" },
    {
      phase: "observability/hung-ipc",
      requestId: "request-hung-ipc",
      timeoutMs: 20,
    },
  );
  await assert.rejects(
    Promise.race([
      result,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("test timeout")), 250),
      ),
    ]),
    (error) => {
      assert.match(error.message, /timed out/i);
      assert.match(error.message, /observability\/hung-ipc/);
      assert.match(error.message, /hung_command/);
      assert.match(error.message, /request-hung-ipc/);
      return true;
    },
  );
});

test("waitUntil bounds each predicate iteration even when the predicate never settles", async () => {
  const startedAt = Date.now();
  await assert.rejects(
    Promise.race([
      waitUntil(() => new Promise(() => {}), "hung predicate", 35, 1, {
        phase: "observability/hung-predicate",
        iterationTimeoutMs: 8,
      }),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("test timeout")), 250),
      ),
    ]),
    (error) => {
      assert.match(error.message, /timeout waiting for hung predicate/i);
      assert.match(error.message, /observability\/hung-predicate/);
      assert.ok(Date.now() - startedAt < 200);
      return true;
    },
  );
});

test("harness records durable operation journal entries without raw arguments", async (t) => {
  const journalRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-journal-"),
  );
  const journalPath = path.join(journalRoot, "operations.jsonl");
  const page = {
    isClosed: () => false,
    on: () => undefined,
    evaluate: async (_operation, argument) =>
      Array.isArray(argument) ? { ok: true, value: null } : undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => childProcessStub(),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    journalPath,
    operationTimeoutMs: 100,
    electronLauncher: { launch: async () => app },
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(journalRoot, { recursive: true, force: true });
  });

  const launched = await harness.launch("observability/journal");
  await harness.invokeOk(launched.page, "journal_command", {
    token: "do-not-write-this-secret",
  });
  await harness.close(launched.app, launched.page, "observability/journal");

  const lines = (await readFile(journalPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(lines.length >= 2);
  assert.equal(
    lines.every((entry) => entry.phase.startsWith("observability/journal")),
    true,
  );
  assert.equal(
    lines.every((entry) => typeof entry.operation === "string"),
    true,
  );
  assert.equal(
    lines.every((entry) => /^request-[0-9a-f-]{36}$/u.test(entry.requestId)),
    true,
  );
  assert.equal(
    lines.every((entry) => /^sha256:[0-9a-f]{64}$/u.test(entry.argsDigest)),
    true,
  );
  assert.equal(
    lines.every((entry) => typeof entry.startedAt === "string"),
    true,
  );
  assert.equal(
    lines.every((entry) => typeof entry.finishedAt === "string"),
    true,
  );
  assert.equal(
    lines.every((entry) =>
      ["started", "completed", "failed", "timeout"].includes(entry.status),
    ),
    true,
  );
  assert.equal(
    (await readFile(journalPath, "utf8")).includes("do-not-write-this-secret"),
    false,
  );
  assert.ok(
    lines.some(
      (entry) =>
        entry.operation === "ipc:journal_command" && entry.status === "started",
    ),
  );
  assert.ok(
    lines.some(
      (entry) =>
        entry.operation === "ipc:journal_command" &&
        entry.status === "completed",
    ),
  );
});

test("lane watchdog captures partial evidence and kills registered children", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-watchdog-"),
  );
  const child = new EventEmitter();
  child.pid = 424242;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    child.killed = true;
    return true;
  };
  let captured = 0;
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));

  await assert.rejects(
    runWithLaneWatchdog(() => new Promise(() => {}), {
      phase: "observability/watchdog",
      timeoutMs: 20,
      children: [child],
      captureFailureArtifact: async (name) => {
        captured += 1;
        await writeFile(path.join(artifactRoot, `${name}.partial`), "partial");
      },
    }),
    /watchdog.*observability\/watchdog/i,
  );
  assert.equal(captured, 1);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  assert.equal(
    await readFile(
      path.join(artifactRoot, "observability-watchdog.partial"),
      "utf8",
    ),
    "partial",
  );
});

test("harness lane watchdog relays outer-lane cancellation", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-linked-watchdog-"),
  );
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
  });
  const outerController = new AbortController();
  const started = createPromiseBarrier();
  let nestedSignal;
  t.after(async () => {
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const running = harness.withLaneWatchdog(
    ({ signal }) => {
      nestedSignal = signal;
      started.resolve();
      return new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
    },
    {
      phase: "observability/linked-watchdog",
      timeoutMs: 1_000,
      signal: outerController.signal,
    },
  );
  await started.promise;
  outerController.abort("outer-lane-timeout");
  await assert.rejects(running, /aborted.*outer-lane-timeout/i);
  assert.equal(nestedSignal.aborted, true);
  await harness.dispose({ success: false, name: "linked-watchdog" });
});

test("timeout abort reasons name what timed out and stay bounded", () => {
  assert.equal(timeoutAbortReason(new Error("anything")), "timeout");
  assert.equal(
    timeoutAbortReason(new Error("anything"), {
      label: "external write history invalidation",
    }),
    "timeout (waiting for external write history invalidation)",
  );
  assert.equal(
    timeoutAbortReason(
      new ProductJourneyOperationTimeoutError({
        phase: "external-write-conflict",
        operation: "ipc:db_execute",
        command: "db_execute",
        requestId: "request-1",
        timeoutMs: 30_000,
      }),
    ),
    "timeout (db_execute timed out after 30000ms)",
  );
  // A label wins over the error shape, whitespace collapses, length is capped.
  const reason = timeoutAbortReason(new Error("anything"), {
    label: `first\n  second ${"x".repeat(500)}`,
  });
  assert.match(reason, /^timeout \(waiting for first second x+…\)$/u);
  assert.ok(reason.length < 160, reason);
});

test("a waitUntil timeout aborts its lane naming the awaited label", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-wait-label-"),
  );
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    operationTimeoutMs: 100,
  });
  t.after(async () => {
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  await assert.rejects(
    harness.withLaneWatchdog(
      () =>
        harness.waitUntil(
          async () => null,
          "external write history invalidation",
          40,
          5,
        ),
      { phase: "observability/wait-label", timeoutMs: 5_000 },
    ),
    (error) => {
      // The lane failure is the primary message of the results report, so it
      // must say what was awaited, not only that the lane timed out.
      assert.equal(error.name, "ProductJourneyLaneAbortError");
      assert.match(
        error.message,
        /aborted by timeout \(waiting for external write history invalidation\)/,
      );
      assert.match(error.message, /observability\/wait-label/);
      return true;
    },
  );
  await harness.dispose({ success: false, name: "wait-label" });
});

test("an operation timeout aborts its lane naming the command", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-command-timeout-"),
  );
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    operationTimeoutMs: 100,
  });
  t.after(async () => {
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  await assert.rejects(
    harness.withLaneWatchdog(
      () =>
        harness.invokeOk(
          { evaluate: async () => new Promise(() => {}) },
          "hung_command",
          {},
          { timeoutMs: 30 },
        ),
      { phase: "observability/command-timeout", timeoutMs: 5_000 },
    ),
    (error) => {
      assert.equal(error.name, "ProductJourneyLaneAbortError");
      assert.match(
        error.message,
        /aborted by timeout \(hung_command timed out after 30ms\)/,
      );
      return true;
    },
  );
  await harness.dispose({ success: false, name: "command-timeout" });
});

test("lane watchdog owns dynamic children and awaits registered cleanup", async () => {
  const child = new EventEmitter();
  child.pid = 424246;
  child.exitCode = null;
  child.signalCode = null;
  let cleanupSettled = false;
  let captureAfterCleanup = false;
  let terminationVerified = false;
  await assert.rejects(
    runWithLaneWatchdog(
      ({ registerChild, registerCleanup }) => {
        registerChild(child);
        registerCleanup(async ({ status, error }) => {
          assert.equal(status, "timeout");
          await new Promise((resolve) => setTimeout(resolve, 5));
          cleanupSettled = true;
          error.cleanupDiagnosticsAttached = true;
        });
        return new Promise(() => {});
      },
      {
        phase: "observability/registered-cleanup",
        timeoutMs: 20,
        killGraceMs: 0,
        killChildren: async (registeredChild) => {
          assert.equal(registeredChild, child);
          registeredChild.exitCode = 0;
          terminationVerified = true;
          return { terminationVerified: true, failures: [] };
        },
        cleanup: async () => {
          assert.equal(cleanupSettled, true);
        },
        captureFailureArtifact: async () => {
          captureAfterCleanup = cleanupSettled;
        },
      },
    ),
    (error) => {
      assert.match(
        error.message,
        /watchdog.*observability\/registered-cleanup/i,
      );
      assert.equal(error.cleanupDiagnosticsAttached, true);
      return true;
    },
  );
  assert.equal(cleanupSettled, true);
  assert.equal(captureAfterCleanup, true);
  assert.equal(terminationVerified, true);
  assert.equal(child.exitCode, 0);
});

test("harness bounds lifecycle init-script installation and retains a partial lane artifact", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-init-timeout-"),
  );
  const mainProcess = new EventEmitter();
  mainProcess.pid = 424243;
  mainProcess.exitCode = null;
  mainProcess.signalCode = null;
  mainProcess.killSignals = [];
  mainProcess.kill = (signal) => {
    mainProcess.killSignals.push(signal);
    return true;
  };
  const app = {
    context: () => ({ addInitScript: async () => new Promise(() => {}) }),
    process: () => mainProcess,
    firstWindow: async () => {
      throw new Error("firstWindow must not run after init timeout");
    },
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    operationTimeoutMs: 15,
    launchTimeoutMs: 200,
    electronLauncher: { launch: async () => app },
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  await assert.rejects(harness.launch("observability/init-script"), (error) => {
    assert.match(error.message, /timed out/i);
    assert.match(error.message, /observability\/init-script/);
    assert.match(error.message, /page\.addInitScript:lifecycle-trace/);
    assert.match(error.message, /request-[0-9a-f-]{36}/u);
    return true;
  });
  await harness.dispose({ success: false, name: "observability-init-script" });
  assert.deepEqual(mainProcess.killSignals, ["SIGTERM", "SIGKILL"]);
  assert.ok(
    await readFile(
      path.join(
        artifactRoot,
        "observability-init-script",
        "runtime",
        "operations.jsonl",
      ),
      "utf8",
    ).then((contents) =>
      contents.includes("page.addInitScript:lifecycle-trace"),
    ),
  );
});

test("harness signal abort captures exactly once before child cleanup", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-signal-"),
  );
  const baselineSignalListeners = {
    sigint: process.listenerCount("SIGINT"),
    sigterm: process.listenerCount("SIGTERM"),
  };
  const child = new EventEmitter();
  child.pid = 424244;
  child.exitCode = null;
  child.signalCode = null;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    return true;
  };
  const page = {
    isClosed: () => false,
    on: () => undefined,
    evaluate: async () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const app = {
    firstWindow: async () => page,
    process: () => child,
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    laneWatchdogMs: 250,
    operationTimeoutMs: 100,
    electronLauncher: { launch: async () => app },
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });
  const launched = await harness.launch("observability/signal");
  const running = harness.withLaneWatchdog(
    () => new Promise(() => {}),
    "observability/signal",
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(
    process.listenerCount("SIGINT"),
    baselineSignalListeners.sigint + 1,
  );
  assert.equal(
    process.listenerCount("SIGTERM"),
    baselineSignalListeners.sigterm + 1,
  );
  process.emit("SIGTERM");
  process.emit("SIGTERM");
  assert.equal(
    process.listenerCount("SIGTERM"),
    baselineSignalListeners.sigterm + 1,
  );
  await Promise.all([harness.abort("SIGTERM"), harness.abort("SIGTERM")]);
  await assert.rejects(running, /aborted.*observability\/signal/i);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  await harness
    .close(launched.app, launched.page, "observability/signal")
    .catch(() => undefined);
  await harness.dispose({ success: false, name: "observability-signal" });
  assert.equal(process.listenerCount("SIGINT"), baselineSignalListeners.sigint);
  assert.equal(
    process.listenerCount("SIGTERM"),
    baselineSignalListeners.sigterm,
  );
  const retained = await readdir(artifactRoot);
  assert.deepEqual(retained, ["observability-signal"]);
});

test("late electron launch resolution is registered and cleaned after timeout", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-late-launch-"),
  );
  const child = new EventEmitter();
  child.pid = 424245;
  child.exitCode = null;
  child.signalCode = null;
  child.killSignals = [];
  const childKillStarted = createPromiseBarrier();
  child.kill = (signal) => {
    child.killSignals.push(signal);
    child.killed = true;
    childKillStarted.resolve();
    child.exitCode = 0;
    return true;
  };
  let resolveLaunch;
  const launchResult = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const lateApp = {
    context: () => null,
    process: () => child,
    firstWindow: async () => {
      throw new Error("late launch must not reach firstWindow");
    },
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    operationTimeoutMs: 15,
    launchTimeoutMs: 100,
    electronLauncher: { launch: async () => launchResult },
    closeApp: async (app) => {
      app.closed = true;
      resolveClosed();
    },
  });
  t.after(async () => {
    resolveLaunch?.(lateApp);
    await harness.dispose({ success: false, name: "late-launch" });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  await assert.rejects(harness.launch("observability/late-launch"), (error) => {
    assert.match(error.message, /timed out/i);
    assert.match(error.message, /electron-launch/);
    assert.match(error.message, /observability\/late-launch/);
    return true;
  });
  resolveLaunch(lateApp);
  let cleanupTimer;
  await Promise.race([
    closed,
    new Promise((_, reject) => {
      cleanupTimer = setTimeout(
        () => reject(new Error("late launch cleanup timeout")),
        LOADED_ELECTRON_BARRIER_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(cleanupTimer));
  assert.equal(lateApp.closed, true);
  await awaitPromiseBarrier(
    childKillStarted,
    "late Electron child cleanup",
    LOADED_ELECTRON_BARRIER_TIMEOUT_MS,
  );
  assert.equal(child.killed, true);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  await harness.dispose({ success: false, name: "late-launch" });
});

test("lane timeout owns late Electron cleanup before publishing one artifact", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-lane-late-owned-"),
  );
  const child = new EventEmitter();
  child.pid = 0x7ffffff3;
  child.exitCode = null;
  child.signalCode = null;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    child.exitCode = 0;
    return true;
  };
  let resolveLaunch;
  const launchResult = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  const electronLaunchStarted = createPromiseBarrier();
  const lateApp = { process: () => child };
  const phase = "observability/lane-late-owned";
  const artifactName = "observability-lane-late-owned";
  const laneTimeoutMs = LOADED_ELECTRON_LANE_TIMEOUT_MS;
  let closeCalls = 0;
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    operationTimeoutMs: 100,
    launchTimeoutMs: 10_000,
    electronLauncher: {
      launch: async () => {
        electronLaunchStarted.resolve();
        setTimeout(() => resolveLaunch(lateApp), laneTimeoutMs + 50);
        return launchResult;
      },
    },
    closeApp: async (app) => {
      closeCalls += 1;
      app.closed = true;
    },
  });
  t.after(async () => {
    resolveLaunch?.(lateApp);
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const running = harness.withLaneWatchdog(() => harness.launch(phase), {
    phase,
    timeoutMs: laneTimeoutMs,
  });
  await awaitPromiseBarrierBeforeOperationSettles(
    electronLaunchStarted,
    running,
    phase,
  );
  await assert.rejects(running, /watchdog.*lane-late-owned/i);
  assert.equal(closeCalls, 1);
  assert.equal(lateApp.closed, true);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);

  await harness.dispose({ success: false, name: artifactName });
  assert.deepEqual(await readdir(artifactRoot), [artifactName]);
  const artifactDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        artifactName,
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(artifactDiagnostics.cleanPass, false);
  assert.equal(artifactDiagnostics.closeDiagnostics.length, 1);
  assert.equal(
    artifactDiagnostics.closeDiagnostics[0].errorName,
    "ProductJourneyLaneWatchdogError",
  );
  assert.equal(artifactDiagnostics.closeDiagnostics[0].fatal, true);
  const journal = await readFile(
    path.join(artifactRoot, artifactName, "runtime", "operations.jsonl"),
    "utf8",
  );
  assert.match(journal, /"operation":"electron-close"/u);
  assert.match(journal, /"status":"completed"/u);
});

test("lane timeout records pending Electron launch cleanup without duplicate artifacts", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-lane-pending-forever-"),
  );
  const phase = "observability/lane-pending-forever";
  const artifactName = "observability-lane-pending-forever";
  const laneTimeoutMs = LOADED_ELECTRON_LANE_TIMEOUT_MS;
  let launchCalls = 0;
  const electronLaunchStarted = createPromiseBarrier();
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    failureCleanupTimeoutMs: HANGING_CLEANUP_TIMEOUT_MS,
    operationTimeoutMs: 100,
    launchTimeoutMs: 10_000,
    electronLauncher: {
      launch: () => {
        launchCalls += 1;
        electronLaunchStarted.resolve();
        return new Promise(() => {});
      },
    },
  });
  t.after(async () => {
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const startedAt = Date.now();
  const running = harness.withLaneWatchdog(() => harness.launch(phase), {
    phase,
    timeoutMs: laneTimeoutMs,
  });
  await awaitPromiseBarrierBeforeOperationSettles(
    electronLaunchStarted,
    running,
    phase,
  );
  await assert.rejects(running, /watchdog.*lane-pending-forever/i);
  assert.ok(
    Date.now() - startedAt < 4_000,
    "pending launch must use the injected cleanup timeout",
  );
  assert.equal(launchCalls, 1);

  assert.deepEqual(await readdir(artifactRoot), [artifactName]);
  const diagnostics = await readRetainedDiagnostics(artifactRoot, artifactName);
  assert.equal(diagnostics.cleanPass, false);
  assert.equal(diagnostics.closeDiagnostics.length, 2);
  assert.ok(
    diagnostics.closeDiagnostics.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ProductJourneyLaneWatchdogError",
    ),
    JSON.stringify(diagnostics),
  );
  assert.ok(
    diagnostics.closeDiagnostics.some(
      (issue) =>
        issue.fatal === true &&
        issue.errorName === "ElectronChildProcessCaptureError" &&
        issue.message.includes("Late Electron launch did not settle"),
    ),
    JSON.stringify(diagnostics),
  );
  await harness.dispose({ success: false, name: artifactName });
  assert.deepEqual(await readdir(artifactRoot), [artifactName]);
});

test("late Electron close rejection is retained as a fatal diagnostic", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-late-close-reject-"),
  );
  const child = new EventEmitter();
  child.pid = 0x7ffffff4;
  child.exitCode = null;
  child.signalCode = null;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    child.exitCode = 0;
    return true;
  };
  let resolveLaunch;
  const launchResult = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  const electronLaunchStarted = createPromiseBarrier();
  const lateApp = { process: () => child };
  const phase = "observability/late-close-reject";
  const artifactName = "observability-late-close-reject";
  // The harness performs journal fsync and receipt preflight before invoking
  // Electron; allow that deterministic setup to complete under the loaded
  // Electron contract worker while keeping the late-launch offset intact.
  const laneTimeoutMs = LOADED_ELECTRON_LANE_TIMEOUT_MS;
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    operationTimeoutMs: 100,
    launchTimeoutMs: 10_000,
    electronLauncher: {
      launch: async () => {
        electronLaunchStarted.resolve();
        setTimeout(() => resolveLaunch(lateApp), laneTimeoutMs + 50);
        return launchResult;
      },
    },
    closeApp: async () => {
      throw new Error("late close rejected");
    },
  });
  t.after(async () => {
    resolveLaunch?.(lateApp);
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const running = harness.withLaneWatchdog(() => harness.launch(phase), {
    phase,
    timeoutMs: laneTimeoutMs,
  });
  await awaitPromiseBarrierBeforeOperationSettles(
    electronLaunchStarted,
    running,
    phase,
  );
  await assert.rejects(running, /watchdog.*late-close-reject/i);
  await harness.dispose({ success: false, name: artifactName });

  assert.deepEqual(await readdir(artifactRoot), [artifactName]);
  const artifactDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        artifactName,
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(artifactDiagnostics.cleanPass, false);
  assert.equal(artifactDiagnostics.closeDiagnostics.length, 2);
  const closeDiagnostic = artifactDiagnostics.closeDiagnostics.find((issue) =>
    issue.message.includes("late close rejected"),
  );
  assert.ok(closeDiagnostic, JSON.stringify(artifactDiagnostics));
  assert.equal(closeDiagnostic.fatal, true);
  assert.ok(
    artifactDiagnostics.closeDiagnostics.some(
      (issue) => issue.errorName === "ProductJourneyLaneWatchdogError",
    ),
    JSON.stringify(artifactDiagnostics),
  );
  assert.match(closeDiagnostic.message, /late close rejected/u);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
});

test("late Electron close hang is bounded and retained as a fatal diagnostic", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-late-close-hang-"),
  );
  const child = new EventEmitter();
  child.pid = 0x7ffffff0;
  child.exitCode = null;
  child.signalCode = null;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    child.exitCode = 0;
    return true;
  };
  let resolveLaunch;
  const launchResult = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  const electronLaunchStarted = createPromiseBarrier();
  const lateApp = { process: () => child };
  const phase = "observability/late-close-hang";
  const artifactName = "observability-late-close-hang";
  const laneTimeoutMs = LOADED_ELECTRON_LANE_TIMEOUT_MS;
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    failureCleanupTimeoutMs: HANGING_CLEANUP_TIMEOUT_MS,
    operationTimeoutMs: 100,
    launchTimeoutMs: 10_000,
    electronLauncher: {
      launch: async () => {
        electronLaunchStarted.resolve();
        setTimeout(() => resolveLaunch(lateApp), laneTimeoutMs + 50);
        return launchResult;
      },
    },
    closeApp: async () => new Promise(() => {}),
  });
  t.after(async () => {
    resolveLaunch?.(lateApp);
    await harness.dispose({ success: false, name: artifactName });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const startedAt = Date.now();
  const running = harness.withLaneWatchdog(() => harness.launch(phase), {
    phase,
    timeoutMs: laneTimeoutMs,
  });
  await awaitPromiseBarrierBeforeOperationSettles(
    electronLaunchStarted,
    running,
    phase,
  );
  await assert.rejects(running, /watchdog.*late-close-hang/i);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 4_000, `late cleanup exceeded bound: ${elapsedMs}ms`);
  await harness.dispose({ success: false, name: artifactName });

  assert.deepEqual(await readdir(artifactRoot), [artifactName]);
  const artifactDiagnostics = JSON.parse(
    await readFile(
      path.join(
        artifactRoot,
        artifactName,
        "runtime",
        "diagnostics",
        "renderer-diagnostics.json",
      ),
      "utf8",
    ),
  );
  assert.equal(artifactDiagnostics.cleanPass, false);
  // 負荷の高い runner では late cleanup の完了が awaitLateElectronLaunches の期限
  // (failureCleanupBudget + 250ms) に競り負け、期限競合の fatal
  // (ElectronChildProcessCaptureError "Late Electron cleanup did not settle") が
  // 3 件目として入りうる。件数は固定せず、必須の 2 種が各 1 件、全件 fatal、
  // 許す追加は期限競合の 1 種だけ、と確かめる。
  const diagnosticsJson = JSON.stringify(artifactDiagnostics);
  const closeDiagnostics = artifactDiagnostics.closeDiagnostics;
  const watchdogDiagnostics = closeDiagnostics.filter(
    (issue) => issue.errorName === "ProductJourneyLaneWatchdogError",
  );
  const closeTimeoutDiagnostics = closeDiagnostics.filter(
    (issue) =>
      issue.errorName === "ProductJourneyOperationTimeoutError" &&
      /after 500ms/u.test(issue.message),
  );
  assert.equal(watchdogDiagnostics.length, 1, diagnosticsJson);
  assert.equal(closeTimeoutDiagnostics.length, 1, diagnosticsJson);
  assert.ok(
    closeDiagnostics.every((issue) => issue.fatal === true),
    diagnosticsJson,
  );
  const deadlineRaceDiagnostics = closeDiagnostics.filter(
    (issue) =>
      issue.errorName === "ElectronChildProcessCaptureError" &&
      /Late Electron cleanup did not settle/u.test(issue.message),
  );
  assert.ok(deadlineRaceDiagnostics.length <= 1, diagnosticsJson);
  assert.equal(
    closeDiagnostics.length,
    2 + deadlineRaceDiagnostics.length,
    diagnosticsJson,
  );
  const closeDiagnostic = closeTimeoutDiagnostics[0];
  assert.match(closeDiagnostic.message, /timed out/u);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
});

test("late Electron child kill false or throw is fatal and preserves tracking", async (t) => {
  for (const [label, kill] of [
    ["false", () => false],
    [
      "throw",
      () => {
        throw new Error("late kill threw");
      },
    ],
  ]) {
    const artifactRoot = await mkdtemp(
      path.join(os.tmpdir(), `grimodex-product-late-kill-${label}-`),
    );
    const child = new EventEmitter();
    child.pid = label === "false" ? 0x7ffffff1 : 0x7ffffff2;
    child.exitCode = null;
    child.signalCode = null;
    child.killSignals = [];
    child.kill = (signal) => {
      child.killSignals.push(signal);
      return kill();
    };
    let resolveLaunch;
    const launchResult = new Promise((resolve) => {
      resolveLaunch = resolve;
    });
    const electronLaunchStarted = createPromiseBarrier();
    const lateApp = { process: () => child };
    const phase = `observability/late-kill-${label}`;
    const artifactName = `observability-late-kill-${label}`;
    const laneTimeoutMs = LOADED_ELECTRON_LANE_TIMEOUT_MS;
    const harness = createProductJourneyHarness({
      mainCjs: "/tmp/fake-main.cjs",
      electronBin: "/tmp/fake-electron",
      artifactRoot,
      operationTimeoutMs: 100,
      launchTimeoutMs: 10_000,
      electronLauncher: {
        launch: async () => {
          electronLaunchStarted.resolve();
          setTimeout(() => resolveLaunch(lateApp), laneTimeoutMs + 50);
          return launchResult;
        },
      },
      closeApp: async () => undefined,
    });
    t.after(async () => {
      resolveLaunch?.(lateApp);
      await harness.dispose({ success: false, name: artifactName });
      await rm(harness.tmpRoot, { recursive: true, force: true });
      await rm(artifactRoot, { recursive: true, force: true });
    });

    const startedAt = Date.now();
    const running = harness.withLaneWatchdog(() => harness.launch(phase), {
      phase,
      timeoutMs: laneTimeoutMs,
    });
    await awaitPromiseBarrierBeforeOperationSettles(
      electronLaunchStarted,
      running,
      phase,
    );
    await assert.rejects(running, new RegExp(`watchdog.*late-kill-${label}`));
    assert.ok(Date.now() - startedAt < 3_000);
    await harness.dispose({ success: false, name: artifactName });

    assert.deepEqual(await readdir(artifactRoot), [artifactName]);
    const artifactDiagnostics = JSON.parse(
      await readFile(
        path.join(
          artifactRoot,
          artifactName,
          "runtime",
          "diagnostics",
          "renderer-diagnostics.json",
        ),
        "utf8",
      ),
    );
    assert.equal(artifactDiagnostics.cleanPass, false);
    assert.equal(artifactDiagnostics.closeDiagnostics.length, 2);
    const terminationDiagnostic = artifactDiagnostics.closeDiagnostics.find(
      (issue) => issue.phase.endsWith("/termination"),
    );
    assert.ok(terminationDiagnostic, JSON.stringify(artifactDiagnostics));
    assert.equal(terminationDiagnostic.fatal, true);
    assert.equal(
      terminationDiagnostic.errorName,
      "ElectronChildProcessTerminationError",
    );
    assert.ok(
      artifactDiagnostics.closeDiagnostics.some(
        (issue) => issue.errorName === "ProductJourneyLaneWatchdogError",
      ),
      JSON.stringify(artifactDiagnostics),
    );
    assert.match(
      terminationDiagnostic.phase,
      new RegExp(`late-kill-${label}/termination`),
    );
    assert.equal(child.exitCode, null);
    assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  }
});

test("failure evidence is published before a bounded optional screenshot", async (t) => {
  const artifactRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-hung-screenshot-"),
  );
  const runtime = path.join(artifactRoot, "hung-screenshot", "runtime");
  const runtimeOperationsPath = path.join(runtime, "operations.jsonl");
  let resolveScreenshotStarted;
  const screenshotStarted = new Promise((resolve) => {
    resolveScreenshotStarted = resolve;
  });
  let screenshotEvidence;
  let screenshotEvidenceError;
  const page = {
    isClosed: () => false,
    on: () => undefined,
    evaluate: async () => [],
    waitForFunction: async () => undefined,
    screenshot: async () => {
      try {
        screenshotEvidence = {
          operations: await readFile(runtimeOperationsPath, "utf8"),
          mainLog: await readFile(
            path.join(runtime, "diagnostics", "main.log"),
            "utf8",
          ),
          rendererLog: await readFile(
            path.join(runtime, "diagnostics", "renderer.log"),
            "utf8",
          ),
          authorityTimeline: await readFile(
            path.join(runtime, "diagnostics", "authority-timeline.json"),
            "utf8",
          ),
          rendererDiagnostics: await readFile(
            path.join(runtime, "diagnostics", "renderer-diagnostics.json"),
            "utf8",
          ),
          mainDiagnostics: await readFile(
            path.join(runtime, "diagnostics", "main-diagnostics.json"),
            "utf8",
          ),
          database: await readFile(
            path.join(
              runtime,
              "diagnostics",
              "databases",
              "snapshot-workspace.db",
            ),
          ),
          receiptSnapshot: await readdir(
            path.join(runtime, "diagnostics", "receipt-snapshot"),
          ),
        };
      } catch (error) {
        screenshotEvidenceError = error;
      }
      resolveScreenshotStarted();
      return new Promise(() => {});
    },
  };
  const app = {
    context: () => null,
    firstWindow: async () => page,
    process: () => childProcessStub(),
  };
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    artifactRoot,
    operationTimeoutMs: LOADED_ELECTRON_OPERATION_TIMEOUT_MS,
    electronLauncher: { launch: async () => app },
    closeApp: async () => undefined,
  });
  t.after(async () => {
    await harness.dispose({ success: false, name: "hung-screenshot" });
    await rm(harness.tmpRoot, { recursive: true, force: true });
    await rm(artifactRoot, { recursive: true, force: true });
  });

  const launched = await harness.launch("observability/hung-screenshot");
  const snapshotWorkspace = harness.workspacePath("snapshot-workspace");
  await mkdir(snapshotWorkspace, { recursive: true });
  await execFile("sqlite3", [
    path.join(snapshotWorkspace, "grimodex.db"),
    "CREATE TABLE evidence (value TEXT);",
  ]);
  let captureSettled = false;
  const capture = harness.captureFailureArtifact("hung-screenshot");
  void capture.then(
    () => {
      captureSettled = true;
    },
    () => {
      captureSettled = true;
    },
  );

  let screenshotAttemptTimer;
  try {
    await Promise.race([
      screenshotStarted,
      new Promise((_, reject) => {
        screenshotAttemptTimer = setTimeout(
          () =>
            reject(
              new Error(
                `screenshot was not attempted within ${HUNG_SCREENSHOT_ATTEMPT_TIMEOUT_MS}ms`,
              ),
            ),
          HUNG_SCREENSHOT_ATTEMPT_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (screenshotAttemptTimer) clearTimeout(screenshotAttemptTimer);
  }
  if (screenshotEvidenceError) {
    throw new Error("durable failure evidence was not published", {
      cause: screenshotEvidenceError,
    });
  }
  assert.ok(screenshotEvidence);
  assert.match(screenshotEvidence.operations, /electron-launch/);
  assert.equal(screenshotEvidence.mainLog, "");
  assert.ok(screenshotEvidence.rendererLog !== undefined);
  assert.ok(screenshotEvidence.authorityTimeline !== undefined);
  assert.ok(screenshotEvidence.rendererDiagnostics !== undefined);
  assert.ok(screenshotEvidence.mainDiagnostics !== undefined);
  assert.ok(screenshotEvidence.database.byteLength > 0);
  assert.ok(Array.isArray(screenshotEvidence.receiptSnapshot));
  assert.equal(
    captureSettled,
    false,
    "capture must still be pending on the bounded screenshot",
  );
  let captureCompletionTimer;
  try {
    await Promise.race([
      capture,
      new Promise((_, reject) => {
        captureCompletionTimer = setTimeout(
          () => reject(new Error("hung screenshot was not bounded")),
          HUNG_SCREENSHOT_CAPTURE_COMPLETION_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (captureCompletionTimer) clearTimeout(captureCompletionTimer);
  }
  assert.equal(captureSettled, true);
  await harness
    .close(launched.app, launched.page, "observability/hung-screenshot")
    .catch(() => undefined);
});

test("a failed journal record keeps the short error code and drops the free-form message", async (t) => {
  const journalRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-journal-error-code-"),
  );
  const journalPath = path.join(journalRoot, "operations.jsonl");
  const journal = createProductJourneyJournal(journalPath);
  t.after(() => rm(journalRoot, { recursive: true, force: true }));

  await assert.rejects(
    withOperationTimeout(
      "ipc:db_execute",
      async () => {
        throw new Error(
          "db_execute rejected: D2A_EGRESS_DENIED: dispatch binding was revoked",
        );
      },
      {
        phase: "journal/error-code",
        requestId: "request-journal-error-code",
        journal,
        timeoutMs: 5_000,
      },
    ),
    /D2A_EGRESS_DENIED/u,
  );
  await journal.close();
  const text = await readFile(journalPath, "utf8");
  const failed = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((entry) => entry.status === "failed");
  assert.equal(failed?.errorCode, "D2A_EGRESS_DENIED");
  assert.equal(text.includes("dispatch binding was revoked"), false);
});

test("journal close rejects appends before waiting for accepted writes", async (t) => {
  const journalRoot = await mkdtemp(
    path.join(os.tmpdir(), "grimodex-product-journal-close-"),
  );
  const journalPath = path.join(journalRoot, "operations.jsonl");
  const journal = createProductJourneyJournal(journalPath);
  t.after(() => rm(journalRoot, { recursive: true, force: true }));

  const entry = {
    phase: "observability/journal-close",
    operation: "test",
    requestId: "request-journal-close",
    argsDigest:
      "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    status: "started",
  };
  const accepted = journal.append(entry);
  const closing = journal.close();
  await assert.rejects(
    journal.append({ ...entry, status: "completed" }),
    /closed|closing/i,
  );
  await Promise.all([accepted, closing]);
  await assert.rejects(journal.append(entry), /closed|closing/i);
  assert.equal(
    (await readFile(journalPath, "utf8")).trim().split("\n").length,
    1,
  );
});

test("lane watchdog kills children registered while cleanup is draining", async () => {
  const firstChild = { pid: 424246 };
  const lateChild = { pid: 424247 };
  let registerChild;
  const killed = [];
  const killChildren = async (child) => {
    killed.push(child);
    if (child === firstChild) registerChild(lateChild);
  };
  const running = runWithLaneWatchdog(
    async (context) => {
      registerChild = context.registerChild;
      await new Promise(() => {});
    },
    {
      phase: "observability/late-child",
      timeoutMs: 20,
      children: [firstChild],
      killChildren,
    },
  );
  await assert.rejects(running, /watchdog.*observability\/late-child/i);
  assert.equal(killed.includes(firstChild), true);
  assert.equal(killed.includes(lateChild), true);
});

test("killProcessTree addresses descendants after an exited direct child", async () => {
  const originalKill = process.kill;
  const groupSignals = [];
  process.kill = (pid, signal) => {
    if (pid === -424248) {
      groupSignals.push(signal);
      return true;
    }
    return originalKill(pid, signal);
  };
  try {
    await killProcessTree(
      {
        pid: 424248,
        exitCode: 0,
        signalCode: null,
        kill: () => {
          throw new Error("direct child is already exited");
        },
      },
      { graceMs: 0 },
    );
  } finally {
    process.kill = originalKill;
  }
  assert.deepEqual(groupSignals, ["SIGTERM", "SIGKILL"]);
});

test("late launch resolution after an AbortSignal invokes the cleanup hook", async () => {
  const controller = new AbortController();
  let resolveLaunch;
  const launchResult = new Promise((resolve) => {
    resolveLaunch = resolve;
  });
  let observedLateApp;
  let resolveLateApp;
  const lateAppObserved = new Promise((resolve) => {
    resolveLateApp = resolve;
  });
  const lateApp = { id: "late-after-abort" };

  const pending = withOperationTimeout("electron-launch", () => launchResult, {
    phase: "observability/aborted-launch",
    command: "electron-launch",
    requestId: "request-aborted-launch",
    timeoutMs: 1_000,
    signal: controller.signal,
    onLateResolve: (app) => {
      observedLateApp = app;
      resolveLateApp(app);
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort("lane-watchdog");
  await assert.rejects(pending, (error) => {
    assert.match(error.message, /aborted/);
    assert.match(error.message, /observability\/aborted-launch/);
    assert.match(error.message, /request-aborted-launch/);
    return true;
  });

  resolveLaunch(lateApp);
  await Promise.race([
    lateAppObserved,
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("late resolve hook was not called")),
        250,
      ),
    ),
  ]);
  assert.equal(observedLateApp, lateApp);
});

test("late old launch cleanup does not touch an active replacement app", async (t) => {
  const makeChild = (pid) => {
    const child = new EventEmitter();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    child.killSignals = [];
    child.kill = (signal) => {
      child.killSignals.push(signal);
      child.exitCode = 0;
      return true;
    };
    return child;
  };
  const page = {
    isClosed: () => false,
    on: () => undefined,
    evaluate: async () => undefined,
    waitForFunction: async () => undefined,
    screenshot: async () => undefined,
  };
  const replacementChild = makeChild(424249);
  const oldChild = makeChild(424250);
  const oldChildKillStarted = createPromiseBarrier();
  const oldChildKill = oldChild.kill;
  oldChild.kill = (signal) => {
    oldChildKillStarted.resolve();
    return oldChildKill(signal);
  };
  const replacementApp = {
    context: () => null,
    firstWindow: async () => page,
    process: () => replacementChild,
  };
  const oldApp = {
    context: () => null,
    firstWindow: async () => {
      throw new Error("old launch must not reach firstWindow");
    },
    process: () => oldChild,
  };
  let resolveOldLaunch;
  const oldLaunch = new Promise((resolve) => {
    resolveOldLaunch = resolve;
  });
  const oldLaunchStarted = createPromiseBarrier();
  let launchCount = 0;
  const closeCalls = [];
  const oldClosed = new Promise((resolve) => {
    oldApp.resolveClosed = resolve;
  });
  const harness = createProductJourneyHarness({
    mainCjs: "/tmp/fake-main.cjs",
    electronBin: "/tmp/fake-electron",
    operationTimeoutMs: 20,
    launchTimeoutMs: 30,
    electronLauncher: {
      launch: async () => {
        if (launchCount++ === 0) return replacementApp;
        oldLaunchStarted.resolve();
        return oldLaunch;
      },
    },
    closeApp: async (app) => {
      closeCalls.push(app);
      app.closed = true;
      if (app === oldApp) app.resolveClosed();
    },
  });
  t.after(async () => {
    resolveOldLaunch?.(oldApp);
    await harness.dispose({ success: false, name: "replacement-active" });
    await rm(harness.tmpRoot, { recursive: true, force: true });
  });

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const replacement = await harness.launch("observability/replacement-active");
  const oldLaunchAttempt = harness.launch("observability/old-launch");
  await oldLaunchStarted.promise;
  try {
    t.mock.timers.tick(30);
  } finally {
    t.mock.timers.reset();
  }
  await assert.rejects(
    oldLaunchAttempt,
    /timed out.*observability\/old-launch/i,
  );
  assert.equal(replacementApp.closed, undefined);
  assert.deepEqual(replacementChild.killSignals, []);

  resolveOldLaunch(oldApp);
  await Promise.race([
    oldClosed,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("old app was not closed")), 500),
    ),
  ]);
  await awaitPromiseBarrier(
    oldChildKillStarted,
    "late old Electron child cleanup",
    LOADED_ELECTRON_BARRIER_TIMEOUT_MS,
  );
  assert.equal(oldApp.closed, true);
  assert.deepEqual(oldChild.killSignals, ["SIGTERM"]);
  assert.deepEqual(replacementChild.killSignals, []);
  assert.equal(closeCalls.filter((app) => app === replacementApp).length, 0);
  assert.equal(closeCalls.filter((app) => app === oldApp).length, 1);

  await harness
    .close(
      replacement.app,
      replacement.page,
      "observability/replacement-active",
    )
    .catch(() => undefined);
});
