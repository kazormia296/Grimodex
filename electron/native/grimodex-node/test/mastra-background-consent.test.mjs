// Main-only Native consent. All HTTP observations use the test process's loopback server.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activateThroughGrant } from "./profile-activation-helper.mjs";

const { Backend } = createRequire(import.meta.url)("../grimodex-node.node");
const observer = "memory_observer";
const reflector = "memory_reflector";

test("Native binds each background role to the confirmed policy, provider and actual destination", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "grimodex-background-consent-"));
  const backend = new Backend(join(root, "app-data"));
  const hits = [];
  const server = createServer((req, res) => {
    hits.push({ method: req.method, url: req.url });
    // Any follow of this redirect is separately observable at the same test server.
    res.writeHead(307, { location: "/second" });
    res.end();
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  t.after(async () => {
    try {
      const closed = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      assert.equal(closed.status, "closed");
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(root, { recursive: true, force: true });
    }
  });

  const appData = join(root, "app-data");
  const base = `http://127.0.0.1:${server.address().port}`;
  const projectId = "consent-project";
  const model = "synthetic";
  const selection = { provider: "ollama", model };
  await backend.openWorkspace(join(root, "workspace"));
  const workspace = realpathSync(join(root, "workspace"));
  await backend.projectCreate({
    projectId,
    title: "Consent fixture",
    requestId: "create",
    sessionId: "fixture",
    eventUid: "create-event",
    origin: "human",
    createdAt: "2026-11-30T00:00:00.000Z",
    updatedAt: "2026-11-30T00:00:00.000Z",
  });
  const settings = {
    ...JSON.parse(await backend.getAiSettings()),
    ...selection,
    ollamaEndpoint: base,
  };
  await backend.saveAiSettings(settings);
  const status = async (role) =>
    JSON.parse(await backend.mastraMemoryConsentStatus(role, selection));
  const initial = await status(observer);
  assert.deepEqual(initial, {
    accepted: false,
    identity: {
      policyVersion: "mastra-memory/1",
      route: observer,
      provider: "ollama",
      destination: base + "/v1/chat/completions",
    },
  });
  const context = (role, id) => ({
    expectedWorkspacePath: workspace,
    projectId,
    operationId: id,
    executionId: id,
    parentExecutionId: null,
    pathId: role,
  });
  const event = (
    { expectedWorkspacePath: _workspace, projectId: _project, ...ctx },
    kind,
    n,
    payload = {},
  ) => ({
    ...ctx,
    eventId: ctx.executionId + "-" + kind,
    eventType: kind,
    timestamp: n,
    payload: { captureState: "complete", ...payload },
  });
  const begin = (ctx, requestModel = model) => [
    event(ctx, "execution.started", 1),
    event(ctx, "request.prepared", 2, {
      credentialsExcluded: true,
      request: { provider: "ollama", model: requestModel },
    }),
    event(ctx, "request.dispatched", 3),
  ];
  const append = (events) =>
    backend.mastraMemoryAppendAuditBatch(
      workspace,
      projectId,
      events,
      selection,
    );
  const snapshot = async () =>
    JSON.parse(
      await backend.aiAuditReadSnapshot(workspace, projectId, 0, null, 100),
    ).events;
  const observed = context(observer, "observed");
  const send = (ctx, snapshotSettings = settings) =>
    backend.sendChatMessage(
      {
        ...selection,
        messages: [{ role: "user", content: "synthetic" }],
        auditContext: ctx,
      },
      snapshotSettings,
      "",
    );

  await assert.rejects(append(begin(observed)), /CONSENT_REQUIRED/);
  await assert.rejects(
    backend.aiAuditAppendBatch(workspace, projectId, begin(observed)),
    /MASTRA_MEMORY/,
  );
  await assert.rejects(
    backend.mastraMemoryAuthorizeSend(observer, selection),
    /CONSENT_REQUIRED/,
  );
  for (const patch of [
    { policyVersion: "previous" },
    { route: reflector },
    { provider: "anthropic" },
    { destination: base + "/old" },
  ]) {
    await assert.rejects(
      backend.mastraMemoryConsentAccept(observer, selection, {
        ...initial.identity,
        ...patch,
      }),
      /CONSENT_REQUIRED/,
    );
  }
  assert.deepEqual(await snapshot(), []);
  assert.deepEqual(hits, []);

  await backend.mastraMemoryConsentAccept(
    observer,
    selection,
    initial.identity,
  );
  const consentPath = join(appData, "mastra-observer-consent.json");
  assert.deepEqual(
    JSON.parse(readFileSync(consentPath, "utf8")),
    initial.identity,
  );
  const restarted = new Backend(appData);
  assert.equal(
    JSON.parse(await restarted.mastraMemoryConsentStatus(observer, selection))
      .accepted,
    true,
  );
  await assert.rejects(
    append(begin(context(reflector, "reflection"))),
    /CONSENT_REQUIRED/,
  );
  await assert.rejects(
    append(begin(observed, "different-model")),
    /SELECTION_CHANGED/,
  );
  assert.deepEqual(await snapshot(), []);
  // Exercise the same project-policy write as the regular settings screen.
  let previousUpdate = "2026-11-30T00:00:00.000Z";
  let sequence = 0;
  const setChatPolicy = async (allowed) => {
    const updatedAt = new Date(Date.parse(previousUpdate) + 1000).toISOString();
    const requestId = `policy-${++sequence}`;
    await backend.projectPatch({
      projectId,
      requestId,
      sessionId: "fixture",
      eventUid: requestId,
      origin: "human",
      baseUpdatedAt: previousUpdate,
      updatedAt,
      patch: {
        aiPolicy: JSON.stringify({
          preset: allowed ? "full" : "off",
          toggles: {
            chat: allowed,
            bodyWrite: allowed,
            analysis: allowed,
            structureWrite: allowed,
            knowledgeWrite: allowed,
          },
        }),
      },
    });
    previousUpdate = updatedAt;
  };
  await setChatPolicy(false);
  await assert.rejects(append(begin(observed)), /PROJECT_POLICY_DENIED/);
  assert.deepEqual(await snapshot(), []);
  await setChatPolicy(true);
  await append(begin(observed));
  await setChatPolicy(false);
  await assert.rejects(send(observed), /PROJECT_POLICY_DENIED/);
  await setChatPolicy(true);
  await assert.rejects(
    send(observed, { ...settings, ollamaEndpoint: base + "/changed" }),
    /CONSENT_REQUIRED/,
  );
  await backend.mastraMemoryConsentRevoke(observer);
  await assert.rejects(send(observed), /CONSENT_REQUIRED/);
  assert.deepEqual(hits, []);
  assert.deepEqual(
    (await snapshot()).map((e) => e.eventType),
    ["execution.started", "request.prepared", "request.dispatched"],
  );
  await append([
    event(observed, "execution.failed", 4, {
      error: { message: "consent revoked" },
    }),
  ]);

  await backend.mastraMemoryConsentAccept(
    observer,
    selection,
    initial.identity,
  );
  await backend.saveAiSettings({ ...settings, model: "another-model" });
  assert.equal((await status(observer)).accepted, true);
  await backend.saveAiSettings({
    ...settings,
    ollamaEndpoint: base + "/changed",
  });
  await backend.saveAiSettings(settings);
  assert.equal((await status(observer)).accepted, false);
  writeFileSync(
    consentPath,
    JSON.stringify({ ...initial.identity, policyVersion: "previous" }),
  );
  await assert.rejects(
    backend.mastraMemoryAuthorizeSend(observer, selection),
    /CONSENT_REQUIRED/,
  );

  await backend.mastraMemoryConsentAccept(
    observer,
    selection,
    initial.identity,
  );
  const permitted = context(observer, "permitted");
  await append(begin(permitted));
  await assert.rejects(send(permitted));
  assert.deepEqual(hits, [{ method: "POST", url: "/v1/chat/completions" }]);
  assert.equal(
    (await snapshot()).filter(
      (e) => e.eventType === "transport.attempt.started",
    ).length,
    1,
  );
  const beforeRestriction = (await snapshot()).length;
  await backend.initializeProfileEgress();
  await activateThroughGrant(backend);
  await assert.rejects(
    append(begin(context(observer, "restricted"))),
    /D2A_EGRESS_DENIED/,
  );
  await assert.rejects(send(permitted), /D2A_EGRESS_DENIED/);
  assert.equal(hits.length, 1);
  assert.equal((await snapshot()).length, beforeRestriction);
});

test("an explicit compatible endpoint binds the selected path without revoking on edits to another endpoint", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "grimodex-consent-routing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const backend = new Backend(root);
  const provider = "openai-compatible";
  const selection = { provider, endpointId: "selected", model: "synthetic" };
  const entries = [
    { id: "default", baseUrl: "http://localhost:9001/v1" },
    {
      id: "selected",
      baseUrl: "http://localhost:9002/v1",
      apiVariant: "responses",
    },
  ];
  const settings = {
    ...JSON.parse(await backend.getAiSettings()),
    provider,
    activeOpenaiCompatibleEndpointId: "default",
    openaiCompatibleEndpoints: entries,
  };
  await backend.saveAiSettings(settings);
  const status = async (sel = selection) =>
    JSON.parse(await backend.mastraMemoryConsentStatus(reflector, sel));
  const { identity } = await status();
  assert.equal(identity.destination, "http://localhost:9002/v1/responses");
  await backend.mastraMemoryConsentAccept(reflector, selection, identity);
  assert.equal(
    (await status({ ...selection, apiVariant: "v1" })).accepted,
    false,
  );
  await backend.saveAiSettings({
    ...settings,
    openaiCompatibleEndpoints: [
      entries[1],
      { ...entries[0], baseUrl: "http://localhost:9010/v1" },
    ],
  });
  assert.equal((await status()).accepted, true);
  await backend.saveAiSettings({
    ...settings,
    openaiCompatibleEndpoints: [
      entries[0],
      { ...entries[1], apiVariant: null },
    ],
  });
  await backend.saveAiSettings(settings);
  assert.equal((await status()).accepted, false);
});
