import assert from "node:assert/strict";
import { setupChronicleFixtureApplyPolicy } from "./chronicle-extraction-product-journey.mjs";

function assertSealed(row) {
  assert.equal(row.originKind, "enveloped");
  assert.equal(row.reconciliationEnvelopeSchemaVersion, 2);
  assert.match(row.reconciliationEnvelopeDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.ok(row.currentRevisionId);
  assert.equal(row.application, null);
}

export function assertInitialProposals(proposals, expectedCount) {
  assert.equal(proposals.length, expectedCount);
  assert.equal(
    new Set(proposals.map((row) => row.proposalId)).size,
    expectedCount,
  );
  for (const row of proposals) {
    assertSealed(row);
    assert.equal(row.payloadJson.disclosure.secret, true);
    assert.equal(row.status, "unreviewed");
    assert.equal(row.latestDecision, null);
  }
}

export function assertExplicitChildApproval(parent, child, projectId) {
  assertSealed(child);
  assert.equal(child.proposalId, parent.proposalId);
  assert.equal(child.proposalSetId, parent.proposalSetId);
  assert.notEqual(child.currentRevisionId, parent.currentRevisionId);
  assert.notEqual(
    child.reconciliationEnvelopeDigest,
    parent.reconciliationEnvelopeDigest,
  );
  const expectedPayload = globalThis.structuredClone(parent.payloadJson);
  expectedPayload.disclosure.secret = false;
  assert.deepEqual(child.payloadJson, expectedPayload);
  assert.equal(parent.latestDecision, null);
  assert.equal(child.status, "approved");
  const decision = child.latestDecision;
  assert.ok(decision?.decisionId);
  assert.equal(decision.proposalId, child.proposalId);
  assert.equal(decision.revisionId, child.currentRevisionId);
  assert.equal(decision.decision, "approved");
  assert.equal(decision.actorKind, "human");
  assert.equal(decision.actorId, "electron:human-review");
  assert.equal(
    decision.authorityScope,
    `project/${projectId}/proposal/${child.proposalId}/revision/${child.currentRevisionId}`,
  );
}

export const APPROVAL_PROCEDURE_CHANGE =
  "Frozen: clear the secret checkbox to create a child, then approve. Observed: approval creates the nonsecret child and its Human Decision in one UI action.";

export async function readChronicleReviewOnlyPolicy(harness, page) {
  // 新しい作業場の初期値は manual-apply なので、この準備では
  // 「承認しても年表には取り込まない」(review-only) を明示してから確かめる。
  const current = await harness.invokeOk(
    page,
    "narrative_runtime_policy_get",
    {},
  );
  // 上書きした時は、その記録を戻り値に足して受領書に残す。
  const setup =
    current.runtimeMode === "review-only"
      ? null
      : await setupChronicleFixtureApplyPolicy(harness, page, "review-only");
  const { runtimeMode, effectiveMode } = await harness.invokeOk(
    page,
    "narrative_runtime_policy_get",
    {},
  );
  assert.equal(runtimeMode, "review-only");
  assert.equal(effectiveMode, "review-only");
  return { runtimeMode, effectiveMode, ...(setup && { setup }) };
}

export async function approveChronicleReviewOnlyChild({
  harness,
  dialog,
  parent,
  readBundle,
  projectId,
}) {
  const card = dialog.getByTestId(
    `chronicle-proposal-card-${parent.proposalId}`,
  );
  await card.getByRole("button", { name: "承認", exact: true }).click();
  const child = await harness.waitUntil(async () => {
    const row = (await readBundle()).proposals.find(
      (entry) => entry.proposalId === parent.proposalId,
    );
    return row?.latestDecision?.decision === "approved" && row;
  }, "the author approves the current child");
  assertExplicitChildApproval(parent, child, projectId);
  await card
    .getByTestId(`chronicle-action-result-${parent.proposalId}`)
    .getByText("承認済み・年表への取り込みは設定で止まっています", {
      exact: true,
    })
    .waitFor();
  return child;
}

export function assertColdReviewBundle(approved, cold) {
  for (const key of [
    "runId",
    "projectId",
    "proposals",
    "stageReceipts",
    "artifacts",
  ]) {
    assert.deepEqual(cold[key], approved[key], `cold reopen preserves ${key}`);
  }
}

export function assertScopeOverrideLineage(root, child) {
  assert.notEqual(child.revisionId, root.revisionId);
  assert.notEqual(child.envelopeDigest, root.envelopeDigest);
  const basis = child.envelope.revisionBasis;
  assert.equal(basis.kind, "human-derived");
  assert.equal(basis.parentRevisionId, root.revisionId);
  assert.equal(basis.expectedParentEnvelopeDigest, root.envelopeDigest);
  assert.equal(basis.rootInterpretationRevisionId, root.revisionId);
  assert.equal(
    basis.parentAssertionDigest,
    root.envelope.assertionDigests.assertionDigest,
  );
  assert.equal(basis.derivation.kind, "scope-override");
  assert.deepEqual(basis.derivation.proposalPayloadChangedPaths, [
    "/disclosure/secret",
  ]);
  assert.equal(basis.revisionActor.kind, "human");
  const rootScope = root.envelope.assertion.scope;
  assert.equal(rootScope.schemaVersion, 2);
  assert.equal(rootScope.registryVersion, "narrative-scope/2");
  assert.equal(rootScope.scene.kind, "exact");
  assert.deepEqual(child.envelope.assertion.scope, {
    ...rootScope,
    audience: { kind: "any" },
    readingOrder: { kind: "any" },
    storyTime: { kind: "any" },
  });
  for (const digest of ["scopeDigest", "assertionDigest"]) {
    assert.match(
      child.envelope.assertionDigests[digest],
      /^sha256:[a-f0-9]{64}$/u,
    );
    assert.notEqual(
      child.envelope.assertionDigests[digest],
      root.envelope.assertionDigests[digest],
    );
  }
  assert.equal(
    child.envelope.assertionDigests.assertionCoreDigest,
    root.envelope.assertionDigests.assertionCoreDigest,
  );
  assert.ok(
    root.envelope.effectiveMaterialBasis.evidenceSet.length > 0,
    "root Evidence must be recorded",
  );
  assert.deepEqual(
    child.envelope.effectiveMaterialBasis.evidenceSet,
    root.envelope.effectiveMaterialBasis.evidenceSet,
  );
}
