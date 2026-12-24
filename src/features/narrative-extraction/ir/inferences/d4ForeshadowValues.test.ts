import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, expectTypeOf, it } from "vitest";
import type {
  ForeshadowPayoffSignalKind,
  ForeshadowPayoffSignalPayload,
} from "./foreshadowPayoffSignal";
import type {
  ForeshadowSetupSignalKind,
  ForeshadowSetupSignalPayload,
} from "./foreshadowSetupSignal";
import type { SetupPayoffBridgeKind } from "./setupPayoffSupportEdge";

// 正本は Rust の試験と共有する crate の fixtures にある（authorshipCountParity.test.ts と同じ読み方）。
const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../../src-tauri/crates/grimodex-core/tests/fixtures/d4ForeshadowValues.json",
);
const values = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  setupSignalKind: string[];
  payoffSignalKind: string[];
  bridgeKind: string[];
  materiality: string[];
};

const setupSignalKind = {
  "causal-seed": true,
  "prophetic-hint": true,
  "object-plant": true,
  "character-trait": true,
  "atmospheric-motif": true,
  "dialogue-echo": true,
  other: true,
} satisfies Record<ForeshadowSetupSignalKind, true>;

const payoffSignalKind = {
  "causal-unlock": true,
  "character-reveal": true,
  "object-return": true,
  "motif-resolution": true,
  "thematic-payoff": true,
  "dialogue-echo": true,
  other: true,
} satisfies Record<ForeshadowPayoffSignalKind, true>;

const bridgeKind = {
  "direct-echo": true,
  "causal-unlock": true,
  "character-reveal": true,
  "object-return": true,
  "motif-resolution": true,
  "thematic-payoff": true,
  other: true,
} satisfies Record<SetupPayoffBridgeKind, true>;

const materiality = {
  major: true,
  moderate: true,
  minor: true,
} satisfies Record<ForeshadowSetupSignalPayload["materiality"], true>;

it("D4 の伏線の種類と重要度が共有 JSON と一致する", () => {
  expectTypeOf<keyof typeof materiality>().toEqualTypeOf<
    ForeshadowPayoffSignalPayload["materiality"]
  >();
  expect(Object.keys(setupSignalKind).sort()).toEqual(
    [...values.setupSignalKind].sort(),
  );
  expect(Object.keys(payoffSignalKind).sort()).toEqual(
    [...values.payoffSignalKind].sort(),
  );
  expect(Object.keys(bridgeKind).sort()).toEqual([...values.bridgeKind].sort());
  expect(Object.keys(materiality).sort()).toEqual(
    [...values.materiality].sort(),
  );
});
