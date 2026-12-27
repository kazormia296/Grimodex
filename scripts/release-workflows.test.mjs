import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { load } from "js-yaml";

import { RELEASE_BUILD_TARGETS } from "./resolve-release-workflow.mjs";
import {
  GRAPH_WORKER_SEAM_MARKER,
  verifyReleaseGraphWorker,
} from "../electron/scripts/verify-release-graph-worker.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

async function readWorkflow(name) {
  return load(
    await readFile(path.join(repoRoot, ".github", "workflows", name), "utf8"),
  );
}

function collectUses(value, result = []) {
  if (Array.isArray(value)) {
    for (const entry of value) collectUses(entry, result);
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (key === "uses" && typeof entry === "string") result.push(entry);
      collectUses(entry, result);
    }
  }
  return result;
}

describe("release workflow boundary", () => {
  it("uses the user-selected public distribution repository everywhere", async () => {
    const publicRepository = "kazormia296/GrimodexReleases";
    const distributionFiles = [
      ".github/workflows/release.yml",
      ".github/workflows/aur-publish.yml",
      ".github/workflows/migrate-semantic-models.yml",
      ".github/workflows/release-public-smoke.yml",
      "src-tauri/tauri.conf.json",
      "src-tauri/crates/grimodex-semantic/src/spec.rs",
      "packaging/arch/PKGBUILD",
    ];
    for (const relativePath of distributionFiles) {
      const content = await readFile(path.join(repoRoot, relativePath), "utf8");
      assert.match(content, new RegExp(publicRepository.replace("/", "\\/")));
      assert.doesNotMatch(content, /kazormia296\/Grimodex-Releases/);
    }
    const electronBuilder = await readFile(
      path.join(repoRoot, "electron-builder.yml"),
      "utf8",
    );
    assert.match(electronBuilder, /owner:\s*kazormia296/);
    assert.match(electronBuilder, /repo:\s*GrimodexReleases/);
    assert.doesNotMatch(electronBuilder, /repo:\s*Grimodex-Releases/);
  });

  // The next distribution repository is not public yet. Point readers back to
  // it in the same change that prepares its first public release.
  it("keeps reader-facing download links on the repository that is public now", async () => {
    for (const relativePath of [
      "README.md",
      "docs/user-guide/ja/About.md",
      "docs/user-guide/ja/Home.md",
      "docs/user-guide/ja/Install-and-update.md",
    ]) {
      const content = await readFile(path.join(repoRoot, relativePath), "utf8");
      assert.match(
        content,
        /https:\/\/github\.com\/kazormia296\/Grimodex\/releases/,
      );
      assert.doesNotMatch(content, /kazormia296\/GrimodexReleases/);
    }
  });

  it("freezes the existing Tauri v1 artifacts instead of retaining a mutable rebuild workflow", async () => {
    const workflowNames = await readdir(
      path.join(repoRoot, ".github", "workflows"),
    );
    assert.ok(!workflowNames.includes("release-tauri.yml"));
  });

  it("builds v2 Electron assets in matrix jobs and creates one Draft Release", async () => {
    const workflow = await readWorkflow("release.yml");
    assert.equal(workflow.name, "Electron v2 Release");
    assert.match(workflow["run-name"], /inputs\.target/);
    assert.match(workflow["run-name"], /inputs\.candidate_ref/);
    assert.deepEqual(workflow.on.push.tags, ["v2.*"]);
    assert.ok(workflow.on.workflow_dispatch);
    assert.match(workflow.concurrency.group, /inputs\.target/);
    assert.match(workflow.concurrency.group, /inputs\.candidate_ref/);
    assert.match(workflow.concurrency.group, /release-electron-v2-mutation/);
    assert.match(workflow.concurrency.group, /inputs\.recover_draft == true/);
    assert.equal(workflow.concurrency["cancel-in-progress"], false);
    assert.equal(workflow.concurrency.queue, "max");
    assert.equal(workflow.jobs.ci.uses, "./.github/workflows/ci.yml");
    assert.equal(workflow.jobs.ci.with.product_journey_mode, "all");

    const matrix = RELEASE_BUILD_TARGETS;
    assert.deepEqual(
      matrix.map((entry) => entry.os),
      ["ubuntu-24.04", "macos-15", "windows-latest"],
    );
    assert.deepEqual(
      matrix.map((entry) => entry.updaterMetadata),
      ["latest-linux.yml", "latest-mac.yml", "latest.yml"],
    );
    const buildCommands = workflow.jobs.build.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    assert.match(buildCommands, /pnpm electron:native:release/);
    assert.match(buildCommands, /pnpm test:electron --run/);
    assert.match(buildCommands, /pnpm electron:build/);
    assert.match(buildCommands, /electron-builder --publish never/);
    assert.match(buildCommands, /verify-electron-updater-metadata\.mjs/);

    const publishCommands = workflow.jobs.publish.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    assert.match(publishCommands, /generate-tauri-bridge-manifest\.mjs/);
    assert.match(publishCommands, /minisign -Vm/);
    assert.match(publishCommands, /plugins\.updater\.pubkey/);
    assert.match(
      publishCommands,
      /packaging\/tauri-v1\/updater-public-key\.pub/,
    );
    assert.match(publishCommands, /cmp -s/);
    assert.match(publishCommands, /base64 --decode/);
    assert.match(
      publishCommands,
      /PUB_DATE=\$\(git show -s --format=%cI "\$SOURCE_SHA"\)/,
    );
    assert.doesNotMatch(
      publishCommands,
      /PUB_DATE=\$\(git show -s --format=%cI "\$TAG"\)/,
    );
    assert.match(publishCommands, /gh release create/);
    assert.match(publishCommands, /latest\.json/);
    assert.match(workflow.jobs.publish.name, /draft/i);
    assert.match(
      publishCommands,
      /public\/RELEASE_NOTES\/v\$\{VERSION\}\.ja\.md/,
    );
    assert.match(
      publishCommands,
      /public\/RELEASE_NOTES\/v\$\{VERSION\}\.en\.md/,
    );
    assert.match(publishCommands, /--notes-file/);
    assert.match(publishCommands, /--method PATCH/);
    assert.doesNotMatch(publishCommands, /gh release edit/);
    assert.match(publishCommands, /--draft/);
    assert.match(publishCommands, /compose-github-release-notes\.mjs/);
    const createOrUpdateRelease = workflow.jobs.publish.steps.find(
      (step) =>
        step.name === "Create or update the single draft GitHub release",
    )?.run;
    assert.ok(createOrUpdateRelease);
    assert.match(
      createOrUpdateRelease,
      /else[\s\S]*?CREATE_ARGS=\(--repo "\$PUBLICATION_REPOSITORY"[\s\S]*?gh release create "\$TAG" "\$\{CREATE_ARGS\[@\]\}"\s+fi/,
    );
    const publishDraftVerificationStep = workflow.jobs.publish.steps.at(-1);
    assert.equal(
      publishDraftVerificationStep?.name,
      "Verify Draft identity and exact body through the GitHub API",
    );
    const publishDraftVerification = publishDraftVerificationStep?.run ?? "";
    assert.match(publishDraftVerification, /gh api --paginate --slurp/);
    assert.match(publishDraftVerification, /releases\?per_page=100/);
    assert.match(publishDraftVerification, /release\.draft!==true/);
    assert.match(publishDraftVerification, /release\.body!==expectedBody/);
    assert.equal(workflow.jobs["verify-draft-release"], undefined);
    assert.equal(workflow.jobs.publish.outputs, undefined);
    const workflowDefinition = JSON.stringify(workflow);
    assert.doesNotMatch(workflowDefinition, /--draft=false/);
    assert.doesNotMatch(workflowDefinition, /["']?draft["']?\s*[:=]\s*false/);
    assert.equal(workflow.jobs.publish.permissions.contents, "read");
    assert.equal(workflow.jobs.publish.permissions.actions, "read");
    assert.notEqual(workflow.jobs.build.permissions?.contents, "write");
    assert.deepEqual(
      Object.entries(workflow.jobs)
        .filter(([, job]) => job.permissions?.contents === "write")
        .map(([name]) => name),
      [],
    );
    assert.equal(
      workflow.env.PUBLICATION_REPOSITORY,
      "kazormia296/GrimodexReleases",
    );
    assert.equal(workflow.jobs["release-state"].environment, "release");
    assert.equal(workflow.jobs.publish.environment, "release");
    assert.equal(
      workflow.jobs["build-arch"].if,
      [
        "always() &&",
        "!cancelled() &&",
        "github.event_name == 'push' &&",
        "github.ref_type == 'tag' &&",
        "needs.release-gate.outputs.should_publish == 'true' &&",
        "needs.release-gate.outputs.prerelease == 'false' &&",
        "needs.build.result == 'success'",
      ].join(" "),
    );
    assert.match(workflow.jobs.publish.if, /^always\(\) && !cancelled\(\)/);
    assert.match(workflow.jobs.publish.if, /build-arch\.result == 'success'/);
    assert.match(workflow.jobs.publish.if, /prerelease == 'true'/);
    assert.match(workflow.jobs.publish.if, /build-arch\.result == 'skipped'/);
  });

  it("supports targeted branch debugging without creating a release", async () => {
    const workflow = await readWorkflow("release.yml");
    const inputs = workflow.on.workflow_dispatch.inputs;

    assert.deepEqual(inputs.target.options, [
      "windows",
      "mac",
      "linux",
      "publish",
      "all",
    ]);
    assert.equal(inputs.target.default, "windows");
    assert.equal(inputs.publish.type, "boolean");
    assert.equal(inputs.publish.default, false);
    assert.equal(inputs.recover_draft.type, "boolean");
    assert.equal(inputs.recover_draft.default, false);
    assert.equal(inputs.source_run_id.type, "string");
    assert.equal(inputs.candidate_ref.type, "string");
    assert.equal(inputs.candidate_ref.default, "master");

    const gate = workflow.jobs["release-gate"];
    const gateCommands = gate.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    const workflowSource = gate.steps.find(
      (step) => step.id === "workflow-source",
    );
    const candidate = gate.steps.find((step) => step.id === "candidate");
    assert.equal(workflowSource?.with?.path, "workflow-source");
    assert.equal(candidate?.with?.path, "candidate");
    assert.equal(candidate?.with?.ref, "${{ inputs.candidate_ref }}");
    assert.match(gateCommands, /resolve-release-workflow\.mjs/);
    assert.match(gateCommands, /--base-package/);
    assert.match(gateCommands, /--candidate-ref/);
    assert.match(gateCommands, /--candidate-sha/);
    assert.match(gateCommands, /--recover-draft/);
    assert.deepEqual(workflow.jobs.ci.needs, [
      "release-gate",
      "bridge-signing-preflight",
    ]);
    assert.match(workflow.jobs.ci.if, /github\.event_name == 'push'/);
    assert.match(workflow.jobs.ci.if, /github\.ref_type == 'tag'/);
    assert.match(workflow.jobs.ci.if, /should_publish == 'true'/);
    assert.match(workflow.jobs.ci.if, /bridge-signing-preflight/);
    assert.equal(
      workflow.jobs.build.strategy.matrix,
      "${{ fromJSON(needs.release-gate.outputs.matrix) }}",
    );
    const buildCheckout = workflow.jobs.build.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(
      buildCheckout?.with?.ref,
      "${{ needs.release-gate.outputs.checkout_ref }}",
    );
    assert.match(workflow.jobs.build.if, /run_build == 'true'/);
    assert.match(workflow.jobs.build.if, /needs\.ci\.result == 'skipped'/);
    assert.match(
      workflow.jobs.build.if,
      /bridge-signing-preflight\.result == 'skipped'/,
    );
    assert.match(workflow.jobs["build-arch"].if, /should_publish == 'true'/);
    assert.match(workflow.jobs.publish.if, /should_publish == 'true'/);

    const preflight = workflow.jobs["bridge-signing-preflight"];
    const releaseState = workflow.jobs["release-state"];
    const releaseStateCommands = releaseState.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    assert.match(releaseStateCommands, /gh api --paginate --slurp/);
    assert.match(releaseStateCommands, /releases\/assets/);
    assert.match(releaseStateCommands, /validateBridgeManifestSchema/);
    assert.match(releaseStateCommands, /compose-github-release-notes\.mjs/);
    assert.match(releaseStateCommands, /release\.draft!==true/);
    assert.match(
      releaseStateCommands,
      /release\.prerelease!==expectedPrerelease/,
    );
    assert.match(releaseStateCommands, /release\.body!==expectedBody/);
    assert.match(releaseStateCommands, /Number\.isSafeInteger\(release\.id\)/);
    assert.match(
      releaseStateCommands,
      /release\.body!==expectedBody[\s\S]*echo "complete=true"/,
    );
    assert.deepEqual(preflight.needs, ["release-gate", "release-state"]);
    assert.match(preflight.if, /release-state\.outputs\.complete != 'true'/);
    const preflightCommands = preflight.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    assert.match(preflight.if, /target == 'publish'/);
    assert.match(preflight.if, /github\.ref_name/);
    assert.match(preflight.if, /github\.event\.repository\.default_branch/);
    assert.match(preflightCommands, /pnpm tauri signer sign/);
    assert.match(preflightCommands, /minisign -Vm/);
    assert.doesNotMatch(
      preflightCommands,
      /TAURI_SIGNING_PRIVATE_KEY_PASSWORD is required/,
    );

    const publishDebug = workflow.jobs["publish-debug"];
    const publishDebugDefinition = JSON.stringify(publishDebug);
    const publishDebugCommands = publishDebug.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    assert.equal(publishDebug.permissions.contents, "read");
    assert.match(publishDebugDefinition, /source_run_id/);
    assert.match(publishDebugDefinition, /github-token/);
    for (const artifact of [
      "electron-linux",
      "electron-mac",
      "electron-windows",
    ]) {
      assert.match(publishDebugDefinition, new RegExp(artifact));
    }
    assert.doesNotMatch(publishDebugDefinition, /pattern.*electron-\*/);
    assert.match(publishDebugCommands, /pnpm tauri signer sign/);
    assert.match(publishDebugCommands, /generate-tauri-bridge-manifest\.mjs/);
    assert.match(publishDebugCommands, /workflow_dispatch/);
    assert.match(publishDebugCommands, /DEFAULT_BRANCH/);
    assert.match(publishDebugCommands, /WORKFLOW_PATH/);
    assert.match(publishDebugCommands, /git\/ref\/tags/);
    assert.match(publishDebugCommands, /SOURCE_SHA/);
    assert.doesNotMatch(publishDebugCommands, /gh release (?:create|upload)/);

    const unsignedPackage = workflow.jobs.build.steps.find(
      (step) =>
        step.name === "Build non-macOS host packages without publishing",
    );
    const signedMacPackage = workflow.jobs.build.steps.find(
      (step) => step.name === "Build signed macOS packages without publishing",
    );
    assert.equal(unsignedPackage?.if, "matrix.id != 'mac'");
    assert.equal(unsignedPackage?.env, undefined);
    assert.match(signedMacPackage?.if ?? "", /matrix\.id == 'mac'/);
    assert.match(signedMacPackage?.if ?? "", /github\.ref_name/);
    assert.match(JSON.stringify(signedMacPackage?.env), /APPLE_API_KEY/);
    assert.match(workflow.jobs.publish.if, /github\.event_name == 'push'/);
    assert.match(publishDebug.if, /inputs\.target == 'publish'/);
    assert.match(publishDebug.if, /inputs\.recover_draft == false/);
    assert.match(publishDebug.if, /github\.ref_name/);
  });

  it("recovers only a Draft from one failed immutable tag run", async () => {
    const workflow = await readWorkflow("release.yml");
    const publish = workflow.jobs.publish;
    const publishDefinition = JSON.stringify(publish);
    const publishCommands = publish.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    const recoverySource = publish.steps.find(
      (step) => step.id === "recovery-source",
    );
    const currentRunDownload = publish.steps.find(
      (step) => step.name === "Download all host artifacts into one directory",
    );
    const releaseStateCommands =
      workflow.jobs["release-state"].steps.find((step) => step.id === "state")
        ?.run ?? "";
    const publishReleaseStateCommands =
      publish.steps.find((step) => step.id === "release-state")?.run ?? "";
    const releaseMutationCommands =
      publish.steps.find(
        (step) =>
          step.name === "Create or update the single draft GitHub release",
      )?.run ?? "";
    const publishDraftVerificationCommands =
      publish.steps.find(
        (step) =>
          step.name ===
          "Verify Draft identity and exact body through the GitHub API",
      )?.run ?? "";

    assert.deepEqual(publish.needs, [
      "release-gate",
      "release-state",
      "ci",
      "bridge-signing-preflight",
      "build",
      "build-arch",
    ]);
    assert.equal(publish.permissions.actions, "read");
    assert.equal(publish.permissions.contents, "read");
    assert.equal(currentRunDownload?.if, "github.event_name == 'push'");
    assert.equal(
      publish.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
        ?.with?.["fetch-depth"],
      0,
    );
    assert.equal(
      publish.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
        ?.with?.["persist-credentials"],
      false,
    );

    assert.ok(recoverySource);
    assert.match(recoverySource.if, /workflow_dispatch/);
    assert.match(recoverySource.if, /inputs\.recover_draft == true/);
    assert.match(recoverySource.run, /CONCLUSION.*failure/s);
    assert.match(recoverySource.run, /EVENT.*push/s);
    assert.match(recoverySource.run, /WORKFLOW_PATH/);
    assert.doesNotMatch(recoverySource.run, /WORKFLOW_NAME/);
    assert.match(
      publishReleaseStateCommands,
      /GRIMODEX_RELEASES_TOKEN|PUBLICATION_REPOSITORY/,
    );
    assert.match(
      releaseMutationCommands,
      /GRIMODEX_RELEASES_TOKEN|PUBLICATION_REPOSITORY/,
    );
    assert.match(releaseMutationCommands, /--target "\$PUBLICATION_TARGET"/);
    assert.match(
      releaseMutationCommands,
      /publication-tag\.json[\s\S]*already exists without a matching release/,
    );
    assert.doesNotMatch(
      releaseMutationCommands,
      /gh release create[^\n]*--verify-tag/,
    );
    assert.match(publishDraftVerificationCommands, /LICENSE/);
    assert.match(publishDraftVerificationCommands, /provenance\.json/);
    assert.match(
      publish.steps.find(
        (step) =>
          step.name ===
          "Stage legal and provenance assets for the public release",
      )?.env?.SOURCE_RUN_ID ?? "",
      /github\.event_name == 'push' && github\.run_id \|\| needs\.release-gate\.outputs\.source_run_id/,
    );
    assert.match(recoverySource.run, /git\/ref\/tags/);
    assert.match(recoverySource.run, /requires an annotated release tag/);
    assert.match(recoverySource.run, /SOURCE_SHA/);
    assert.match(recoverySource.run, /git merge-base --is-ancestor/);
    assert.match(recoverySource.run, /SOURCE_BLOB/);
    assert.match(recoverySource.run, /TRUSTED_BLOB/);
    assert.match(recoverySource.run, /package\.json/);
    assert.match(recoverySource.run, /RELEASE_NOTES/);
    assert.match(recoverySource.run, /updater-public-key\.pub/);
    assert.match(recoverySource.run, /src-tauri\/tauri\.conf\.json/);
    assert.match(recoverySource.run, /JOBS_TOTAL/);
    assert.match(recoverySource.run, /ARTIFACTS_TOTAL/);
    assert.match(recoverySource.run, /-gt 100/);
    assert.match(recoverySource.run, /ARTIFACT_ID/);
    for (const job of [
      "Build Electron (windows)",
      "Build Electron (linux)",
      "Build Electron (mac)",
      "Build Electron (arch pacman package)",
    ]) {
      assert.ok(recoverySource.run.includes(job));
    }
    assert.match(recoverySource.run, /Assemble one Draft Release/);
    assert.match(recoverySource.run, /\.expired == false/);

    for (const artifact of [
      "electron-linux",
      "electron-mac",
      "electron-windows",
      "electron-arch",
    ]) {
      assert.match(publishDefinition, new RegExp(artifact));
    }
    assert.match(publishDefinition, /source_run_id/);
    assert.match(publishDefinition, /github-token/);
    assert.match(publishDefinition, /artifact-ids/);
    for (const artifactIdOutput of [
      "linux_artifact_id",
      "mac_artifact_id",
      "windows_artifact_id",
      "arch_artifact_id",
    ]) {
      assert.match(publishDefinition, new RegExp(artifactIdOutput));
    }
    assert.match(publish.if, /workflow_dispatch/);
    assert.match(publish.if, /inputs\.target == 'publish'/);
    assert.match(publish.if, /inputs\.publish == false/);
    assert.match(publish.if, /inputs\.recover_draft == true/);
    assert.match(publish.if, /inputs\.candidate_ref/);
    assert.match(publish.if, /release-state\.outputs\.complete != 'true'/);
    assert.match(publishCommands, /gh release create/);
    assert.match(publishCommands, /--draft/);
    assert.doesNotMatch(publishCommands, /--draft=false/);
    assert.match(
      recoverySource.run,
      /Source run SHA does not match immutable tag/,
    );
    for (const commands of [
      releaseStateCommands,
      publishReleaseStateCommands,
      releaseMutationCommands,
      publishDraftVerificationCommands,
    ]) {
      assert.match(commands, /gh api --paginate --slurp/);
      assert.match(commands, /releases\?per_page=100/);
      assert.doesNotMatch(commands, /gh release view/);
    }
    for (const commands of [
      releaseStateCommands,
      publishReleaseStateCommands,
    ]) {
      assert.match(commands, /releases\/assets/);
      assert.match(commands, /latest\.json/);
      assert.match(commands, /LATEST_ASSET_COUNT/);
      assert.match(commands, /LATEST_ASSET_COUNT" -gt 1/);
    }
    assert.match(releaseMutationCommands, /--method PATCH/);
    assert.match(releaseMutationCommands, /releases\/\$\{RELEASE_ID\}/);
    assert.doesNotMatch(releaseMutationCommands, /gh release edit/);
    assert.match(
      releaseMutationCommands,
      /RELEASE_MATCH_COUNT" -eq 1[\s\S]*--method PATCH[\s\S]*else[\s\S]*gh release create/,
    );
    assert.match(
      publishDraftVerificationCommands,
      /RELEASE_MATCH_COUNT" -ne 1/,
    );
    assert.match(publishDraftVerificationCommands, /tag_name/);
    assert.match(publishDraftVerificationCommands, /release\.draft/);
    assert.match(publishDraftVerificationCommands, /release\.html_url/);
    assert.equal(workflow.jobs["verify-draft-release"], undefined);
    assert.equal(publish.outputs, undefined);
  });

  it("freezes the public key configured by the Tauri v1.0.0 bridge draft", async () => {
    const config = JSON.parse(
      await readFile(path.join(repoRoot, "src-tauri/tauri.conf.json"), "utf8"),
    );
    const frozenPublicKey = await readFile(
      path.join(repoRoot, "packaging/tauri-v1/updater-public-key.pub"),
    );

    assert.deepEqual(
      Buffer.from(config.plugins.updater.pubkey, "base64"),
      frozenPublicKey,
    );
  });

  it("passes electron-builder a certificate name without the identity prefix", async () => {
    const workflow = await readWorkflow("release.yml");
    const importCertificate = workflow.jobs.build.steps.find(
      (step) => step.name === "Import Apple Developer ID certificate",
    );
    const commands = importCertificate?.run ?? "";

    assert.match(
      commands,
      /CERT_NAME="\$\{CERT_ID#Developer ID Application: \}"/,
    );
    assert.match(commands, /echo "CSC_NAME=\$CERT_NAME"/);
    assert.doesNotMatch(commands, /CSC_NAME=\$CERT_ID/);
  });

  it("allows the frozen Tauri updater key to be passwordless", async () => {
    const workflow = await readWorkflow("release.yml");
    const signBridge = workflow.jobs.publish.steps.find(
      (step) =>
        step.name === "Sign Electron installers for the final Tauri v1 bridge",
    );
    const commands = signBridge?.run ?? "";

    assert.equal(
      signBridge?.env?.TAURI_SIGNING_PRIVATE_KEY_PASSWORD,
      "${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}",
    );
    assert.match(commands, /TAURI_SIGNING_PRIVATE_KEY is required/);
    assert.doesNotMatch(
      commands,
      /TAURI_SIGNING_PRIVATE_KEY_PASSWORD is required/,
    );
  });

  it("resolves updater metadata without shell-specific environment variable syntax", async () => {
    const workflow = await readWorkflow("release.yml");
    const verifyMetadata = workflow.jobs.build.steps.find(
      (step) => step.name === "Require electron-updater metadata for this host",
    );
    const commands = verifyMetadata?.run ?? "";

    assert.match(
      commands,
      /--metadata "release\/electron\/\$\{\{ matrix\.updaterMetadata \}\}"/,
    );
    assert.doesNotMatch(commands, /\$UPDATE_METADATA/);
  });

  it("builds Windows release artifacts explicitly unsigned", async () => {
    const workflow = await readWorkflow("release.yml");
    const buildSteps = workflow.jobs.build.steps;
    const configureUnsigned = buildSteps.find(
      (step) => step.name === "Configure unsigned Windows packages",
    );
    const verifyUnsigned = buildSteps.find(
      (step) => step.name === "Verify unsigned Windows artifacts",
    );
    const buildDefinition = JSON.stringify(buildSteps);

    assert.equal(configureUnsigned?.if, "matrix.id == 'windows'");
    assert.match(
      configureUnsigned?.run ?? "",
      /CSC_IDENTITY_AUTO_DISCOVERY=false/,
    );
    assert.equal(verifyUnsigned?.if, "matrix.id == 'windows'");
    assert.match(verifyUnsigned?.run ?? "", /Get-AuthenticodeSignature/);
    assert.match(verifyUnsigned?.run ?? "", /NotSigned/);
    assert.doesNotMatch(
      buildDefinition,
      /WINDOWS_CERTIFICATE|CSC_LINK|CSC_KEY_PASSWORD/,
    );
  });

  it("pins every third-party action to an immutable commit", async () => {
    for (const name of [
      "release.yml",
      "ci.yml",
      "aur-publish.yml",
      "migrate-semantic-models.yml",
      "release-public-smoke.yml",
      "packaged-smoke.yml",
      "update-route-watch.yml",
      "update-model-capabilities.yml",
    ]) {
      const workflow = await readWorkflow(name);
      for (const uses of collectUses(workflow)) {
        if (uses.startsWith("./")) continue;
        assert.match(uses, /^[^@]+@[0-9a-f]{40}$/, `${name}: ${uses}`);
      }
    }
  });

  it("publishes exact-version public releases to AUR with the protected SSH key", async () => {
    const workflow = await readWorkflow("aur-publish.yml");
    const publish = workflow.jobs.publish;
    const checkout = publish.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    const commands = publish.steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    const definition = JSON.stringify(publish);

    assert.equal(publish.environment, "aur");
    assert.deepEqual(workflow.on.release, undefined);
    assert.match(
      JSON.stringify(workflow.env),
      /kazormia296\/GrimodexReleases/,
    );
    assert.match(publish.if, /github\.repository == 'kazormia296\/Grimodex'/);
    assert.equal(
      checkout?.with?.ref,
      "${{ github.event.repository.default_branch }}",
    );
    assert.equal(checkout?.with?.["persist-credentials"], false);
    assert.match(commands, /gh api .*releases\/tags/);
    assert.match(commands, /PUBLICATION_REPOSITORY/);
    assert.match(commands, /releases\/assets/);
    assert.match(commands, /published_at/);
    assert.match(commands, /makepkg --printsrcinfo/);
    assert.match(commands, /AUR_SSH_PRIVATE_KEY is required/);
    assert.match(
      commands,
      /SHA256:RFzBCUItH9LZS0cKB5UE6ceAYhBD5C8GeOBip8Z11\+4/,
    );
    assert.match(
      commands,
      /ssh:\/\/aur@aur\.archlinux\.org\/grimodex-bin\.git/,
    );
    assert.match(commands, /git -C "\$aur_repository" push origin HEAD:master/);
    assert.doesNotMatch(definition, /event\.release\.prerelease/);
    assert.doesNotMatch(definition, /AUR_USERNAME|AUR_EMAIL/);
    assert.doesNotMatch(definition, /KSXGitHub\/github-actions-deploy-aur/);
  });

  it("runs hosted and local audits through the same scoped advisory check", async () => {
    const workflow = await readWorkflow("ci.yml");
    const securitySteps = workflow.jobs.security.steps;
    const setupNode = securitySteps.find((step) =>
      step.uses?.startsWith("actions/setup-node@"),
    );
    const auditStep = securitySteps.find((step) => step.name === "pnpm audit");
    const registry = JSON.parse(
      await readFile(
        path.join(repoRoot, "scripts/local-ci-registry.json"),
        "utf8",
      ),
    );
    const localAudit = registry.stages.security.commands.find(
      (command) => command.id === "security.pnpm-audit",
    );
    const wrapper = await readFile(
      path.join(repoRoot, "scripts/pnpm-audit.mjs"),
      "utf8",
    );

    assert.equal(setupNode?.with?.["node-version"], 22);
    assert.equal(auditStep?.run, "node scripts/pnpm-audit.mjs");
    assert.equal(localAudit?.command, "node");
    assert.deepEqual(localAudit?.args, ["scripts/pnpm-audit.mjs"]);
    assert.match(wrapper, /pnpm@11\.13\.0/);
    assert.match(wrapper, /--pm-on-fail=ignore/);
    assert.match(wrapper, /--audit-level/);
    // http-cache-semantics 4.3.0 resolved GHSA-ch52-4w7c-c8xp. The only ignored advisories are the
    // temporary GHSA-fc5q-39xc-vjpf (picomatch, no published fix; user decision 2026-11-18) and
    // GHSA-rwwr-mcmf-whxp (plist, the fixed release is ESM-only and the packaging tools still use plist 3.1.0;
    // user decision 2026-12-22). Both must expire no later than 2027-01-18 00:00 JST and are never passed
    // as `--ignore`.
    assert.doesNotMatch(wrapper, /--ignore\b/);
    assert.doesNotMatch(wrapper, /GHSA-ch52-4w7c-c8xp"/);
    const ignored = [...wrapper.matchAll(/\{ id: "(GHSA-[a-z0-9-]+)", expiresAt: "([^"]+)" \}/g)];
    assert.deepEqual(
      ignored.map((match) => match[1]),
      ["GHSA-fc5q-39xc-vjpf", "GHSA-rwwr-mcmf-whxp"],
    );
    for (const match of ignored) {
      assert.ok(
        Date.parse(match[2]) <= Date.parse("2027-01-18T00:00:00+09:00"),
        `${match[1]} expires too late: ${match[2]}`,
      );
    }
    const lockfile = await readFile(
      path.join(repoRoot, "pnpm-lock.yaml"),
      "utf8",
    );
    assert.doesNotMatch(lockfile, /^ {2}http-cache-semantics@4\.[0-2]\./m);
  });

  it("scopes the Rust audit exception to zbus in the legacy shell, keeps libsqlite3-sys on the fixed bundled SQLite, and zip out of both Cargo.lock files", async () => {
    const config = await readFile(
      path.join(repoRoot, ".cargo/audit.toml"),
      "utf8",
    );
    // Read every advisory ID in the settings, however it is quoted or placed.
    const settings = config.replace(/#.*$/gm, "");
    const ignored = [...settings.matchAll(/RUSTSEC-\d{4}-\d{4}/g)].map(
      (match) => match[0],
    );
    const packagesOf = async (lockfile) =>
      (await readFile(path.join(repoRoot, lockfile), "utf8"))
        .split("[[package]]")
        .slice(1)
        .map((block) => ({
          name: block.match(/^name = "([^"]+)"/m)?.[1],
          version: block.match(/^version = "([^"]+)"/m)?.[1],
          dependencies: [...block.matchAll(/^ "([^" ]+)(?: [^"]*)?",$/gm)].map(
            (match) => match[1],
          ),
        }));
    const shared = await packagesOf("src-tauri/Cargo.lock");
    const native = await packagesOf("electron/native/grimodex-node/Cargo.lock");

    // The only exception: RUSTSEC-2026-0724 (zbus < 6.9.0), locked only for the
    // frozen legacy Tauri shell and absent from the shipped Electron native
    // graph. Earlier exceptions (libsqlite3-sys RUSTSEC-2026-0459, zip
    // RUSTSEC-2026-0367..0369) were removed by updating or dropping the
    // dependency. A further exception needs its own scope, reason and expiry
    // assertions here.
    assert.deepEqual(ignored, ["RUSTSEC-2026-0724"]);
    const expiresAt = config.match(/^# expires-at: (\S+)$/m)?.[1];
    assert.equal(expiresAt, "2027-01-18T00:00:00+09:00");
    assert.ok(
      Date.now() < Date.parse(expiresAt),
      "the zbus audit exception has expired",
    );
    assert.deepEqual(
      shared.filter((pkg) => pkg.name === "zbus").map((pkg) => pkg.version),
      ["5.14.0"],
    );
    // Only the legacy shell reaches zbus, so the sidecars built from the same
    // lock cannot pull it in without failing here.
    for (const [name, parents] of [
      ["zbus", ["notify-rust", "tauri-plugin-opener"]],
      ["notify-rust", ["tauri-plugin-notification"]],
      ["tauri-plugin-notification", ["grimodex"]],
      ["tauri-plugin-opener", ["grimodex"]],
    ]) {
      assert.deepEqual(
        shared
          .filter((pkg) => pkg.dependencies.includes(name))
          .map((pkg) => pkg.name)
          .sort(),
        parents,
        `unexpected dependents of ${name}`,
      );
    }
    assert.equal(
      native.some((pkg) => pkg.name === "zbus"),
      false,
    );
    for (const lock of [shared, native]) {
      assert.deepEqual(
        lock
          .filter((pkg) => pkg.name === "libsqlite3-sys")
          .map((pkg) => pkg.version),
        ["0.39.1"],
      );
      assert.deepEqual(
        lock.filter((pkg) => pkg.name === "rusqlite").map((pkg) => pkg.version),
        ["0.41.1"],
      );
      assert.equal(
        lock.some((pkg) => pkg.name === "zip"),
        false,
      );
      assert.equal(
        lock.some((pkg) => pkg.dependencies.includes("zip")),
        false,
      );
    }
    // The two rmcp advisories (RUSTSEC-2026-0457, -0462) are fixed by locking
    // rmcp >= 3.9, not excepted.
    assert.deepEqual(
      shared.filter((pkg) => pkg.name === "rmcp").map((pkg) => pkg.version),
      ["3.17.0"],
    );
    assert.equal(
      native.some((pkg) => pkg.name === "rmcp"),
      false,
    );
  });

  it("gives every root TypeScript build explicit Node heap headroom", async () => {
    const ci = await readWorkflow("ci.yml");
    const release = await readWorkflow("release.yml");
    const expectedNodeOptions = "--max-old-space-size=6144";
    const expectedGuardedSteps = [
      ["ci.yml", "frontend-static", "型チェック"],
      ["ci.yml", "frontend-static", "Web Editor-only production artifact"],
      ["ci.yml", "electron", "Electron production build"],
      [
        "ci.yml",
        "electron-product-journeys-build",
        "Build native module and production Electron app",
      ],
      [
        "ci.yml",
        "electron-windows-installer-contract",
        "Build Electron JavaScript",
      ],
      ["release.yml", "build", "Build Electron main, preload, and renderer"],
    ];
    const workflows = new Map([
      ["ci.yml", ci],
      ["release.yml", release],
    ]);
    const rootBuildPattern =
      /pnpm exec tsc --noEmit|pnpm build:web-editor|pnpm electron:build/;

    for (const [workflowName, jobName, stepName] of expectedGuardedSteps) {
      const workflow = workflows.get(workflowName);
      const job = workflow?.jobs?.[jobName];
      const step = job?.steps?.find((candidate) => candidate.name === stepName);
      assert.ok(step, `${stepName} must remain a named workflow step`);
      assert.equal(
        step.env?.NODE_OPTIONS,
        expectedNodeOptions,
        `${stepName} must not rely on Node's approximately 2 GiB default heap`,
      );
      assert.match(
        step.run ?? "",
        rootBuildPattern,
        `${stepName} must remain a root TypeScript build seam`,
      );
    }

    const actualGuardedSteps = [];
    const actualRootBuildSteps = [];
    for (const [workflowName, workflow] of workflows) {
      assert.equal(
        workflow.env?.NODE_OPTIONS,
        undefined,
        `${workflowName} must not widen the heap for every job`,
      );
      for (const [jobName, job] of Object.entries(workflow.jobs)) {
        assert.equal(
          job.env?.NODE_OPTIONS,
          undefined,
          `${workflowName}:${jobName} must not widen the heap for every step`,
        );
        for (const step of job.steps ?? []) {
          if (rootBuildPattern.test(step.run ?? "")) {
            actualRootBuildSteps.push([workflowName, jobName, step.name]);
          }
          if (step.env?.NODE_OPTIONS !== undefined) {
            actualGuardedSteps.push([workflowName, jobName, step.name]);
          }
        }
      }
    }

    assert.deepEqual(actualRootBuildSteps, expectedGuardedSteps);
    assert.deepEqual(actualGuardedSteps, expectedGuardedSteps);
  });

  it("pins Electron to the patched version required by the audit gate", async () => {
    const manifest = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    );
    const lockfile = await readFile(
      path.join(repoRoot, "pnpm-lock.yaml"),
      "utf8",
    );

    assert.equal(manifest.devDependencies.electron, "43.8.3");
    assert.match(
      lockfile,
      /^      electron:\n        specifier: 43\.8\.3\n        version: 43\.8\.3$/m,
    );
    assert.match(lockfile, /^  electron@43\.8\.3:$/m);
    assert.doesNotMatch(lockfile, /^  electron@43\.1\.0:$/m);
    assert.doesNotMatch(lockfile, /^  electron@43\.5\.0:$/m);
  });

  it("pins brace-expansion to the patched version required by the audit gate", async () => {
    const workspace = await readFile(
      path.join(repoRoot, "pnpm-workspace.yaml"),
      "utf8",
    );
    const lockfile = await readFile(
      path.join(repoRoot, "pnpm-lock.yaml"),
      "utf8",
    );

    assert.match(workspace, /^  "brace-expansion@5\.0\.6": 5\.0\.12$/m);
    assert.match(workspace, /^  "brace-expansion@2\.1\.2": 5\.0\.12$/m);
    assert.match(workspace, /^  "brace-expansion@1\.1\.14": 5\.0\.12$/m);
    assert.match(lockfile, /^  brace-expansion@5\.0\.6: 5\.0\.12$/m);
    assert.match(lockfile, /^  brace-expansion@2\.1\.2: 5\.0\.12$/m);
    assert.match(lockfile, /^  brace-expansion@1\.1\.14: 5\.0\.12$/m);
    assert.match(lockfile, /^  brace-expansion@5\.0\.12:$/m);
    assert.doesNotMatch(lockfile, /^  brace-expansion@5\.0\.8:/m);
    assert.doesNotMatch(lockfile, /^  brace-expansion@5\.0\.7:/m);
    assert.doesNotMatch(lockfile, /^      brace-expansion: 2\.1\.2$/m);
    assert.doesNotMatch(lockfile, /^      brace-expansion: 1\.1\.16$/m);
  });

  it("runs Electron shell and native backend gates in reusable CI", async () => {
    const workflow = await readWorkflow("ci.yml");
    assert.ok(workflow.jobs.electron);
    assert.ok(workflow.jobs["electron-windows-installer-contract"]);
    assert.ok(workflow.jobs["electron-native"]);
    const commands = [
      ...workflow.jobs.electron.steps,
      ...workflow.jobs["electron-native"].steps,
    ]
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    assert.match(commands, /release-workflows\.test\.mjs/);
    assert.match(commands, /verify-electron-updater-metadata\.test\.mjs/);
    assert.match(commands, /pnpm test:electron --run/);
    assert.match(commands, /legacy-keyring-migration/);
    assert.match(commands, /grimodex-mcp/);

    const windowsCommands = workflow.jobs[
      "electron-windows-installer-contract"
    ].steps
      .map((step) => step.run)
      .filter(Boolean)
      .join("\n");
    assert.match(windowsCommands, /pnpm test:electron --run/);
    assert.match(windowsCommands, /Language\.Parser.*ParseFile/s);
    assert.match(windowsCommands, /electron-builder --win nsis --x64/);
    assert.match(windowsCommands, /electron-contract/);
  });
});

// CP-2b P1（docs/plans/nir1-lane-decisions/cp2b-decisions.md の DR-CP2B-P1-4、5）:
// C-query の worker を seam なしで build し、MCP と同じ `bin` に同梱する。
// 署名・公証・publish・app.asar の中身は変えない。
describe("C-query worker packaging (CP-2b P1)", () => {
  async function readBuilder() {
    return load(
      await readFile(path.join(repoRoot, "electron-builder.yml"), "utf8"),
    );
  }

  it("bundles the worker beside the MCP sidecar from the release target", async () => {
    const builder = await readBuilder();
    const bin = builder.extraResources.filter((entry) => entry.to === "bin");
    assert.equal(bin.length, 1);
    assert.equal(bin[0].from, "src-tauri/target/release");
    assert.deepEqual(bin[0].filter, [
      "grimodex-mcp",
      "grimodex-mcp.exe",
      "nir1-c-query-worker",
      "nir1-c-query-worker.exe",
    ]);
    // Nothing else ships the worker, and app.asar never holds a target dir
    // (the full `files`, `mac`, `win` and `publish` are pinned by
    // electron/main/packagingConfig.test.ts).
    const others = builder.extraResources.filter((entry) => entry.to !== "bin");
    assert.doesNotMatch(JSON.stringify(others), /nir1-c-query-worker/);
    for (const entry of builder.files) {
      assert.doesNotMatch(entry, /src-tauri|target|scripts/);
    }
  });

  it("adds no packaging hook around signing", async () => {
    const builder = await readBuilder();
    for (const hook of [
      "afterPack",
      "afterSign",
      "afterAllArtifactBuild",
      "artifactBuildCompleted",
      "beforePack",
    ]) {
      assert.equal(builder[hook], undefined, hook);
    }
    assert.equal(builder.beforeBuild, "./electron/scripts/beforeBuild.mjs");
    assert.equal(builder.mac.hardenedRuntime, true);
  });

  it("builds the worker without the test seam and verifies it in the native release step", async () => {
    const { scripts } = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    );
    assert.deepEqual(
      scripts["electron:native:release"].split("&&").map((part) => part.trim()),
      [
        "pnpm napi:build:release",
        "pnpm napi:verify:release",
        "pnpm mcp:build:release",
        "pnpm worker:build:release",
        "pnpm worker:verify:release",
      ],
    );
    assert.equal(
      scripts["worker:build:release"],
      "cargo build --locked --release --manifest-path src-tauri/Cargo.toml -p grimodex-db --bin nir1-c-query-worker",
    );
    assert.doesNotMatch(
      scripts["worker:build:release"],
      /--features|--all-features|-F\b|test-seam/,
    );
    assert.equal(
      scripts["worker:verify:release"],
      "node electron/scripts/verify-release-graph-worker.mjs",
    );
    // Both packaging entries go through the native release step.
    for (const name of ["electron:package", "electron:package:dir"]) {
      assert.match(scripts[name], /^pnpm electron:native:release && /);
    }

    // The seam is never a default feature, and the worker bin has no
    // required feature that could pull one in.
    const cargo = await readFile(
      path.join(repoRoot, "src-tauri/crates/grimodex-db/Cargo.toml"),
      "utf8",
    );
    assert.match(cargo, /^default = \[\]$/m);
    assert.match(cargo, /^nir1-c-query-test-seam = \[\]$/m);
    const workerBin = cargo
      .split("[[bin]]")
      .filter((block) => /^name = "nir1-c-query-worker"$/m.test(block));
    assert.equal(workerBin.length, 1);
    assert.match(workerBin[0], /^path = "src\/bin\/nir1-c-query-worker\.rs"$/m);
    assert.doesNotMatch(workerBin[0].split("\n[")[0], /required-features/);
  });

  it("refuses a worker that is missing, misnamed, not a file, not executable or carries the seam", async () => {
    const { mkdtemp, writeFile, chmod, mkdir, rm } = await import(
      "node:fs/promises"
    );
    const os = await import("node:os");
    const dir = await mkdtemp(path.join(os.tmpdir(), "grimodex-worker-verify-"));
    const place = async (name, body, mode = 0o755) => {
      const directory = path.join(dir, name);
      await mkdir(directory);
      const file = path.join(directory, "nir1-c-query-worker");
      await writeFile(file, body);
      await chmod(file, mode);
      return file;
    };
    try {
      const clean = await place("clean", Buffer.from("\x7fELF clean worker body"));
      assert.deepEqual(await verifyReleaseGraphWorker(clean, "linux"), {
        path: clean,
      });

      await assert.rejects(
        verifyReleaseGraphWorker(path.join(dir, "missing", "nir1-c-query-worker"), "linux"),
        /not found/,
      );
      const asDirectory = path.join(dir, "as-directory", "nir1-c-query-worker");
      await mkdir(asDirectory, { recursive: true });
      await assert.rejects(
        verifyReleaseGraphWorker(asDirectory, "linux"),
        /regular file/,
      );
      await assert.rejects(
        verifyReleaseGraphWorker("nir1-c-query-worker", "linux"),
        /absolute/,
      );
      // Windows ships `.exe`; the POSIX name is refused there and vice versa.
      await assert.rejects(verifyReleaseGraphWorker(clean, "win32"), /name/);
      const misnamed = path.join(path.dirname(clean), "grimodex-mcp");
      await writeFile(misnamed, "body");
      await assert.rejects(verifyReleaseGraphWorker(misnamed, "linux"), /name/);
      if (process.platform !== "win32") {
        const plain = await place("not-executable", "body", 0o644);
        await assert.rejects(
          verifyReleaseGraphWorker(plain, "linux"),
          /executable/,
        );
      }
      // The marker split across the read chunk boundary is still found.
      const filler = Buffer.alloc(1024 * 1024 - 5, 0x41);
      const seam = await place(
        "seam",
        Buffer.concat([filler, Buffer.from(`${GRAPH_WORKER_SEAM_MARKER}HOLD`)]),
      );
      await assert.rejects(
        verifyReleaseGraphWorker(seam, "linux"),
        /test seam/,
      );
      assert.equal(GRAPH_WORKER_SEAM_MARKER, "NIR1_C_QUERY_TEST_");

      // The CLI the release step runs fails the step on a refused worker and
      // passes a clean one (its direct-invocation guard must not skip the check).
      const { spawnSync } = await import("node:child_process");
      const cli = path.join(
        repoRoot,
        "electron",
        "scripts",
        "verify-release-graph-worker.mjs",
      );
      if (process.platform !== "win32") {
        const refused = spawnSync(process.execPath, [cli, seam], {
          encoding: "utf8",
        });
        assert.equal(refused.status, 1, refused.stderr);
        assert.match(refused.stderr, /test seam/);
        const passed = spawnSync(process.execPath, [cli, clean], {
          encoding: "utf8",
        });
        assert.equal(passed.status, 0, passed.stderr);
        assert.match(passed.stdout, /seam-free worker verified/);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// CP-2b P2: 3 OS の packaged smoke（K3/3 の Negative (34)。G-pub の道具）。cp2b-decisions DR-CP2B-P2-7。
describe("packaged smoke workflow (CP-2b P2)", () => {
  const workflowFile = path.join(repoRoot, ".github", "workflows", "packaged-smoke.yml");
  // 説明の comment は禁止の語に触れうるので、YAML の本体（comment の行を除いた text）だけを走査する
  const workflowBody = async () => (await readFile(workflowFile, "utf8"))
    .split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");

  it("runs only on harness, dependency and packaging pull requests and explicit dispatch, never with pull_request_target", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    assert.deepEqual(Object.keys(workflow.on).sort(), ["pull_request", "workflow_dispatch"]);
    // harness の変更に加え、Mastra の ee の検査（app.asar に ee が無いこと。MP-1）のために、依存・配布の設定・検査の識別子の変更でも走る。
    assert.deepEqual(workflow.on.pull_request.paths, [
      ".github/workflows/packaged-smoke.yml",
      "electron/scripts/packaged-smoke/**",
      "package.json",
      "pnpm-lock.yaml",
      "electron-builder.yml",
      "electron/scripts/mastra-ee-*.mjs",
      "electron/scripts/build.mjs",
      "electron/main/mastra/**",
      "electron/main/sessionWork/**",
    ]);
    assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs).sort(), ["candidate_ref", "os"]);
    assert.deepEqual(workflow.on.workflow_dispatch.inputs.os.options, ["all", "linux", "windows", "mac"]);
    const text = await workflowBody();
    assert.doesNotMatch(text, /pull_request_target|schedule:|workflow_run/);
  });

  it("keeps read-only permissions, no secrets, and no persisted checkout credentials", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    assert.deepEqual(workflow.permissions, { contents: "read" });
    for (const [name, job] of Object.entries(workflow.jobs)) {
      assert.equal(job.permissions, undefined, `${name} must not widen permissions`);
      for (const step of job.steps ?? []) {
        if (String(step.uses ?? "").startsWith("actions/checkout@")) {
          assert.equal(step.with?.["persist-credentials"], false, `${name}: checkout`);
        }
      }
    }
    const text = await workflowBody();
    assert.doesNotMatch(text, /secrets\.|GITHUB_TOKEN|CSC_LINK|CSC_KEY_PASSWORD|APPLE_|WINDOWS_CERTIFICATE/);
  });

  it("validates a 40-character candidate SHA and checks out exactly that commit", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    const plan = workflow.jobs.plan.steps.find((step) => step.id === "plan");
    assert.match(plan.run, /\^\[0-9a-f\]\{40\}\$/);
    assert.equal(plan.env.CANDIDATE_REF, "${{ inputs.candidate_ref }}");
    assert.equal(plan.env.PR_HEAD_SHA, "${{ github.event.pull_request.head.sha }}");
    for (const jobName of ["unit", "smoke"]) {
      const checkout = workflow.jobs[jobName].steps.find((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
      assert.equal(checkout.with.ref, "${{ needs.plan.outputs.ref }}", jobName);
    }
  });

  it("builds the unpacked app through the release scripts on the release runners without signing or publishing", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    const text = await workflowBody();
    for (const target of RELEASE_BUILD_TARGETS) {
      assert.match(text, new RegExp(`"id":"${target.id}","os":"${target.os}"`), target.id);
    }
    const runs = workflow.jobs.smoke.steps.map((step) => String(step.run ?? "")).join("\n");
    assert.match(runs, /pnpm electron:native:release/);
    assert.match(runs, /pnpm electron:build/);
    assert.match(runs, /pnpm exec electron-builder --dir --publish never/);
    assert.match(runs, /CSC_IDENTITY_AUTO_DISCOVERY=false/);
    assert.match(runs, /node electron\/scripts\/packaged-smoke\/run\.mjs --out-dir packaged-smoke-out/);
    assert.doesNotMatch(text, /--publish always|--publish onTag|publish=true|release\.yml|--no-sandbox|ELECTRON_DISABLE_SANDBOX/);
    assert.ok(workflow.jobs.smoke.needs.includes("unit"));
    assert.ok(workflow.jobs.smoke["timeout-minutes"] <= 90);
    assert.equal(workflow.jobs.smoke.strategy["fail-fast"], false);
  });

  it("uploads only the harness records, never packaged binaries or raw net logs", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    const uploads = Object.values(workflow.jobs).flatMap((job) => job.steps ?? [])
      .filter((step) => String(step.uses ?? "").startsWith("actions/upload-artifact@"));
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].with.path, "packaged-smoke-out/");
    assert.equal(uploads[0].with["retention-days"], 7);
    // harness は packaged-smoke-out に記録の JSON と判定の出力だけを書く（net log と userData は一時 dir に置いて消す）
    const harness = await readFile(path.join(repoRoot, "electron", "scripts", "packaged-smoke", "run.mjs"), "utf8");
    assert.match(harness, /const netLog = path\.join\(work, "netlog\.json"\)/);
    assert.doesNotMatch(harness, /copyFileSync|cpSync/);
  });

  it("runs the harness unit tests before any packaged build", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    const unit = workflow.jobs.unit.steps.map((step) => String(step.run ?? "")).join("\n");
    for (const file of ["netlog", "verdict", "package-check", "process-tree", "run", "trial-record", "cdp", "observers", "port-owner"]) {
      assert.match(unit, new RegExp(`electron/scripts/packaged-smoke/${file}\\.test\\.mjs`), file);
    }
    assert.match(unit, /scripts\/release-workflows\.test\.mjs/);
  });

  it("installs the pinned Electron binary after pnpm install and before the smoke runs (probe main needs it)", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    const steps = workflow.jobs.smoke.steps;
    const indexOf = (predicate) => steps.findIndex(predicate);
    const install = indexOf((step) => String(step.run ?? "").trim() === "pnpm install --frozen-lockfile");
    const electron = indexOf((step) => String(step.run ?? "").trim() === "node scripts/ensure-electron-binary.mjs");
    const smoke = indexOf((step) => /electron\/scripts\/packaged-smoke\/run\.mjs/.test(String(step.run ?? "")));
    assert.ok(install >= 0 && electron > install && smoke > electron, JSON.stringify({ install, electron, smoke }));
  });

  it("uses no build cache, keys concurrency by OS, and never interpolates expressions into run scripts", async () => {
    const workflow = await readWorkflow("packaged-smoke.yml");
    assert.match(workflow.concurrency.group, /inputs\.os/);
    assert.equal(workflow.concurrency["cancel-in-progress"], true);
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        const uses = String(step.uses ?? "");
        assert.doesNotMatch(uses, /rust-cache|actions\/cache@/, `${name}: ${uses}`);
        if (uses.startsWith("actions/setup-node@")) assert.equal(step.with?.cache, undefined, `${name}: setup-node cache`);
        if (uses.startsWith("pnpm/action-setup@")) assert.equal(step.with?.cache, undefined, `${name}: pnpm cache`);
        assert.doesNotMatch(String(step.run ?? ""), /\$\{\{/, `${name}: ${step.name ?? step.run}`);
      }
    }
  });

  it("keeps the harness outside the packaged app.asar file set", async () => {
    const builder = load(await readFile(path.join(repoRoot, "electron-builder.yml"), "utf8"));
    for (const entry of builder.files) {
      assert.doesNotMatch(String(entry), /^electron\/scripts|^electron\/\*\*|^\*\*/, String(entry));
    }
  });
});

// ── CP-2b P3（H1）: 更新経路の定期 CI ───────────────────────────────────────
// 判断の記録: docs/plans/nir1-lane-decisions/cp2b-decisions.md の DR-CP2B-P3-1〜4。
describe("update route watch (CP-2b P3, H1)", () => {
  const loadCheck = () => import("./update-route-redirect-check.mjs");
  const RS1 = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
  ];
  const START =
    "https://github.com/electron/electron/releases/download/v43.8.3/SHASUMS256.txt";

  /** hop ごとの合成の応答を返し、要求された URL を記録する fetch。 */
  function syntheticFetch(responses) {
    const requested = [];
    const fetchImpl = async (url, init) => {
      requested.push({ url, redirect: init.redirect });
      const next = responses.shift();
      if (!next) throw new Error("unexpected request");
      if (next instanceof Error) throw next;
      return new Response(null, {
        status: next.status,
        headers: next.location ? { location: next.location } : {},
      });
    };
    return { fetchImpl, requested };
  }

  async function refusal(promise) {
    const { UpdateRouteError } = await loadCheck();
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof UpdateRouteError, String(error));
      return error;
    }
    assert.fail("the route check passed");
  }

  it("runs weekly and on demand with read-only, secret-free, bounded permissions", async () => {
    const text = await readFile(
      path.join(repoRoot, ".github", "workflows", "update-route-watch.yml"),
      "utf8",
    );
    const workflow = load(text);
    assert.deepEqual(Object.keys(workflow.on).sort(), [
      "schedule",
      "workflow_dispatch",
    ]);
    assert.deepEqual(workflow.on.schedule, [{ cron: "17 3 * * 1" }]);
    assert.equal(workflow.on.workflow_dispatch, null);
    assert.deepEqual(workflow.permissions, { contents: "read" });
    assert.doesNotMatch(text, /secrets\.|pull_request|GITHUB_TOKEN|github\.token/);
    assert.deepEqual(Object.keys(workflow.jobs), ["watch"]);
    const job = workflow.jobs.watch;
    assert.equal(job.permissions, undefined);
    assert.equal(job["runs-on"], "ubuntu-24.04");
    assert.equal(job["timeout-minutes"], 10);
    const checkout = job.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    assert.equal(checkout.with["persist-credentials"], false);
    assert.deepEqual(
      job.steps.filter((step) => step.run).map((step) => step.run.trim()),
      [
        "pnpm install --frozen-lockfile --ignore-scripts",
        "node scripts/update-route-redirect-check.mjs",
      ],
    );
    for (const uses of collectUses(workflow)) {
      assert.match(uses, /^[^@]+@[0-9a-f]{40}$/, uses);
    }
  });

  it("uses only the release workflow's pinned tools in a fixed step list", async () => {
    const workflow = await readWorkflow("update-route-watch.yml");
    const release = await readWorkflow("release.yml");
    const manifest = JSON.parse(
      await readFile(path.join(repoRoot, "package.json"), "utf8"),
    );
    assert.deepEqual(workflow.concurrency, {
      group: "update-route-watch",
      "cancel-in-progress": false,
    });
    const steps = workflow.jobs.watch.steps;
    // 許可した 3 つの action と 2 つの run だけ。順序も固定する。
    assert.deepEqual(
      steps.map((step) => step.uses?.split("@")[0] ?? `run:${step.run.trim()}`),
      [
        "actions/checkout",
        "pnpm/action-setup",
        "actions/setup-node",
        "run:pnpm install --frozen-lockfile --ignore-scripts",
        "run:node scripts/update-route-redirect-check.mjs",
      ],
    );
    for (const step of steps) {
      assert.deepEqual(
        Object.keys(step).filter((key) => !["name", "uses", "run", "with"].includes(key)),
        [],
        JSON.stringify(step),
      );
    }
    // action の pin は release.yml と同じ値。
    const releasePins = new Map();
    for (const uses of collectUses(release)) {
      const [name, ref] = uses.split("@");
      releasePins.set(name, new Set([...(releasePins.get(name) ?? []), ref]));
    }
    for (const uses of collectUses(workflow)) {
      const [name, ref] = uses.split("@");
      assert.deepEqual([...(releasePins.get(name) ?? [])], [ref], uses);
    }
    const pnpm = steps.find((step) => step.uses?.startsWith("pnpm/action-setup@"));
    assert.equal(`pnpm@${pnpm.with.version}`, manifest.packageManager);
    // Node は release.yml の pnpm を使う job と同じ版。
    const releaseNodeVersions = new Set(
      Object.values(release.jobs)
        .filter((job) =>
          (job.steps ?? []).some((step) => step.uses?.startsWith("pnpm/action-setup@")),
        )
        .flatMap((job) =>
          job.steps
            .filter((step) => step.uses?.startsWith("actions/setup-node@"))
            .map((step) => step.with["node-version"]),
        ),
    );
    const node = steps.find((step) => step.uses?.startsWith("actions/setup-node@"));
    assert.deepEqual([...releaseNodeVersions], [node.with["node-version"]]);
  });

  it("reads RS-1 from the product constant and starts from the current Electron asset", async () => {
    const {
      electronShasumsUrl,
      loadRs1GithubHosts,
      readElectronVersion,
      validateHostList,
    } = await loadCheck();
    assert.deepEqual([...(await loadRs1GithubHosts())], RS1);
    const version = await readElectronVersion();
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.equal(
      electronShasumsUrl(version),
      `https://github.com/electron/electron/releases/download/v${version}/SHASUMS256.txt`,
    );
    assert.throws(() => electronShasumsUrl("^43.8.3"), /electron-version-not-exact/);
    for (const invalid of [
      RS1.slice(0, 2),
      [...RS1, "github-releases.githubusercontent.com"],
      ["*.github.com", RS1[1], RS1[2]],
      ["GitHub.com", RS1[1], RS1[2]],
      ["github.com.", RS1[1], RS1[2]],
      [RS1[0], RS1[0], RS1[2]],
    ]) {
      assert.throws(() => validateHostList(invalid), /rs1-hosts-invalid/);
    }
  });

  it("follows only RS-1 hosts hop by hop with manual redirects", async () => {
    const { checkUpdateRoute } = await loadCheck();
    const { fetchImpl, requested } = syntheticFetch([
      { status: 302, location: "https://RELEASE-ASSETS.GitHubUserContent.com/a?sig=1" },
      { status: 307, location: "/b" },
      { status: 200 },
    ]);
    const lines = [];
    const result = await checkUpdateRoute({
      startUrl: START,
      allowedHosts: RS1,
      fetchImpl,
      log: (line) => lines.push(line),
    });
    assert.deepEqual(result.hops, [
      { host: "github.com", status: 302 },
      { host: "release-assets.githubusercontent.com", status: 307 },
      { host: "release-assets.githubusercontent.com", status: 200 },
    ]);
    assert.deepEqual(
      requested.map(({ url }) => new URL(url).hostname),
      ["github.com", "release-assets.githubusercontent.com", "release-assets.githubusercontent.com"],
    );
    assert.ok(requested.every(({ redirect }) => redirect === "manual"));
    // log は host と status だけで、署名付きの query を出さない。
    assert.ok(lines.every((line) => !line.includes("sig=")), lines.join("\n"));
  });

  it("fails before contacting a redirect host outside RS-1", async () => {
    const { checkUpdateRoute } = await loadCheck();
    for (const [location, reason] of [
      ["https://github-releases.githubusercontent.com/a?sig=secret", "host-outside-rs1"],
      // RS-1 の host の subdomain は通さない（suffix 一致にしない。DR-CP2B-P3-3）。
      ["https://evil.github.com/a", "host-outside-rs1"],
      ["https://x.objects.githubusercontent.com/a", "host-outside-rs1"],
      ["https://a.release-assets.githubusercontent.com/a", "host-outside-rs1"],
      // 末尾の `.`（全角の句点を含む）は外さずに拒否する（DR-CP2B-P3-7）。
      ["https://release-assets.githubusercontent.com./a", "trailing-dot"],
      ["https://objects.githubusercontent.com.example/a", "host-outside-rs1"],
      ["https://evil.example/github.com", "host-outside-rs1"],
      ["https://github.com@evil.example/a", "userinfo-present"],
      ["http://release-assets.githubusercontent.com/a", "not-https"],
      ["https://release-assets.githubusercontent.com:8443/a", "non-default-port"],
      ["https://[", "location-unparsable"],
    ]) {
      const { fetchImpl, requested } = syntheticFetch([
        { status: 302, location },
      ]);
      const error = await refusal(
        checkUpdateRoute({ startUrl: START, allowedHosts: RS1, fetchImpl }),
      );
      assert.equal(error.reason, reason, location);
      assert.equal(requested.length, 1, location);
      // error 文は reason と host（と status）だけで、Location の path・query を出さない。
      assert.doesNotMatch(error.message, /sig=|\/a\b/, location);
    }
    // 全角の句点は header に載らないので、要求の前の検査を直接確かめる（URL が `.` へ写す）。
    const { UpdateRouteError, admitUrl } = await loadCheck();
    assert.throws(
      () => admitUrl("https://release-assets.githubusercontent.com\u3002/a", undefined, RS1),
      (error) => error instanceof UpdateRouteError && error.reason === "trailing-dot",
    );
    const { fetchImpl, requested } = syntheticFetch([]);
    const error = await refusal(
      checkUpdateRoute({
        startUrl: "https://github-releases.githubusercontent.com/a",
        allowedHosts: RS1,
        fetchImpl,
      }),
    );
    assert.equal(error.reason, "host-outside-rs1");
    assert.equal(error.host, "github-releases.githubusercontent.com");
    assert.equal(requested.length, 0);
  });

  it("fails on a missing Location, a redirect loop, a non-200 end or a network failure", async () => {
    const { MAX_REDIRECTS, checkUpdateRoute } = await loadCheck();
    const cases = [
      [[{ status: 302 }], "location-missing"],
      [
        Array.from({ length: MAX_REDIRECTS + 1 }, () => ({
          status: 302,
          location: "/again",
        })),
        "too-many-redirects",
      ],
      [
        [
          { status: 302, location: "https://release-assets.githubusercontent.com/a" },
          { status: 403 },
        ],
        "unexpected-status",
      ],
      [[{ status: 404 }], "unexpected-status"],
      [[new TypeError("fetch failed")], "request-failed"],
    ];
    for (const [responses, reason] of cases) {
      const { fetchImpl } = syntheticFetch(responses);
      const error = await refusal(
        checkUpdateRoute({ startUrl: START, allowedHosts: RS1, fetchImpl }),
      );
      assert.equal(error.reason, reason);
    }
    // 上限ちょうどの redirect は通る（electron-updater の maxRedirects と同じ）。
    const { fetchImpl } = syntheticFetch([
      ...Array.from({ length: MAX_REDIRECTS }, () => ({
        status: 302,
        location: "/again",
      })),
      { status: 200 },
    ]);
    const { hops } = await checkUpdateRoute({
      startUrl: START,
      allowedHosts: RS1,
      fetchImpl,
    });
    assert.equal(hops.length, MAX_REDIRECTS + 1);
  });
});

// Mastra 移行 MP-3a（docs/plans/mastra-mp3-decisions.md の DR-MP3-20）:
// release の 3 OS の build job が、packaging の後に app.asar の ee・harness の検査を走らせる。
describe("release app.asar check (Mastra MP-3a)", () => {
  it("runs the asar check on every host after packaging and before the upload, without the worker check", async () => {
    const workflow = await readWorkflow("release.yml");
    const steps = workflow.jobs.build.steps;
    const index = steps.findIndex(
      (step) =>
        typeof step.run === "string" &&
        step.run.includes("electron/scripts/mastra-ee-asar-check.mjs"),
    );
    assert.ok(index >= 0, "release.yml に asar の検査の step");
    assert.equal(steps[index].run.trim(), "node electron/scripts/mastra-ee-asar-check.mjs release/electron");
    // 3 OS 全部で走る（matrix の絞り込みや skip の条件を付けない）
    assert.equal(steps[index].if, undefined);
    assert.equal(steps[index]["continue-on-error"], undefined);
    const upload = steps.findIndex((step) => String(step.uses ?? "").startsWith("actions/upload-artifact@"));
    assert.ok(upload > index, "upload の前");
    for (const needle of ["electron-builder --publish never", "electron:build"]) {
      const built = steps.findIndex((step) => typeof step.run === "string" && step.run.includes(needle));
      assert.ok(built >= 0 && built < index, `${needle} の後`);
    }
    // worker の検証は electron:native:release の中にある。asar の検査は worker を呼ばない（重複させない）。
    const asarCheck = await readFile(
      path.join(repoRoot, "electron", "scripts", "mastra-ee-asar-check.mjs"),
      "utf8",
    );
    assert.doesNotMatch(asarCheck, /verifyReleaseGraphWorker|verify-release-graph-worker/);
    assert.match(
      steps.find((step) => String(step.run ?? "").includes("electron:native:release")).run,
      /electron:native:release/,
    );
  });
});
