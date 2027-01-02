// license共有Rust runtimeのnapi境界（Electron移行 Phase 3e）。
// 無償版・開発版はlicensing feature無効であり、4 commandは常時export
// される。認証記録はお礼の表示専用で、license.json への書き込みは行わない。

import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Backend } = require(join(here, "..", "grimodex-node.node"));

const root = mkdtempSync(join(tmpdir(), "grimodex-node-license-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const appDataDir = join(root, "app-data");
const licensePath = join(appDataDir, "license.json");
const backend = new Backend(appDataDir);

const DISABLED_DTO = {
  licensingEnabled: false,
  status: "disabled",
  trialDaysRemaining: null,
  graceDaysRemaining: null,
  keyTail: null,
  activatedAt: null,
  lastValidatedAt: null,
};

test("getLicenseStateはfeature無効でも常時存在し、exact disabled DTOを返してfileを作らない", async () => {
  assert.equal(typeof backend.getLicenseState, "function");
  assert.deepEqual(JSON.parse(await backend.getLicenseState()), DISABLED_DTO);
  assert.equal(existsSync(licensePath), false);
});

test("feature無効buildのwrite 3 commandは同じ明示errorでrejectし副作用を残さない", async () => {
  for (const invoke of [
    () => backend.activateLicense("GRIM-KEY-1234"),
    () => backend.revalidateLicense(),
    () => backend.deactivateLicense(),
  ]) {
    await assert.rejects(invoke(), (error) => {
      assert.match(
        String(error.message),
        /このビルドではライセンス機構が無効です/,
      );
      return true;
    });
  }
  assert.equal(existsSync(licensePath), false);
});

test("background validate cycleはfeature無効buildでnullを返しfileを作らない", async () => {
  assert.equal(typeof backend.runLicenseValidateCycle, "function");
  assert.equal(await backend.runLicenseValidateCycle(), null);
  assert.equal(existsSync(licensePath), false);
});

test("無償版では旧版の試用期限や認証情報を無視し、保存内容を維持する", async () => {
  const profile = mkdtempSync(join(root, "existing-"));
  const file = join(profile, "license.json");
  const saved = JSON.stringify({
    trial_used_dates: Array.from(
      { length: 30 },
      (_, i) => `2025-01-${String(i + 1).padStart(2, "0")}`,
    ),
    license: {
      key: "GRIM-TEST",
      activation_id: "test-activation",
      revoked_at: "2025-03-01T00:00:00Z",
    },
  });
  writeFileSync(file, saved);
  const existing = new Backend(profile);
  assert.deepEqual(JSON.parse(await existing.getLicenseState()), DISABLED_DTO);
  assert.equal(await existing.runLicenseValidateCycle(), null);
  assert.equal(readFileSync(file, "utf8"), saved);
});

test("既存の認証は古くてもお礼用のフラグだけを返し、解除後は残さない", async () => {
  const profile = mkdtempSync(join(root, "activated-"));
  const file = join(profile, "license.json");
  const saved = JSON.stringify({
    license: {
      key: "GRIM-TEST",
      activation_id: "test-activation",
      activated_at: "2025-01-01T00:00:00Z",
      last_validated_at: "2025-01-01T00:00:00Z",
    },
  });
  writeFileSync(file, saved);
  const existing = new Backend(profile);
  assert.deepEqual(JSON.parse(await existing.getLicenseState()), {
    ...DISABLED_DTO,
    hasPriorActivation: true,
  });
  assert.equal(await existing.runLicenseValidateCycle(), null);
  assert.equal(readFileSync(file, "utf8"), saved);

  writeFileSync(file, '{"license":null}');
  assert.deepEqual(JSON.parse(await existing.getLicenseState()), DISABLED_DTO);
});
