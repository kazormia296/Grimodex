// Computes the renderer's title-comparison digests for the parity check.
//
// Run it under Electron's own Node (ELECTRON_RUN_AS_NODE=1), so the stages
// execute on the same V8 and ICU as the product's renderer. Nothing here opens
// a window or the network. electron/shared/chronicleTitleParity.test.ts spawns
// it and compares the output with the shared fixture.
//
// Usage: ELECTRON_RUN_AS_NODE=1 electron chronicle-title-parity-child.mjs <fixture.json>
// Prints one JSON object on stdout: { versions, assignedRanges, stages: { <stage>: [digest, ...] } }.
//
// Usage: ELECTRON_RUN_AS_NODE=1 electron chronicle-title-parity-child.mjs --print-assigned
// Prints the scalar values this runtime's Unicode data assigns, as the fixture's
// `scalarSet.assignedRanges` (used when the fixture is recorded again).
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";

const SCALAR_LIMIT = 0x110000;
const PLACEHOLDER = "{c}";
const ASSIGNED = /\p{Assigned}/u;

function isSurrogate(value) {
  return value >= 0xd800 && value <= 0xdfff;
}

function hex(value) {
  return value.toString(16).toUpperCase().padStart(4, "0");
}

// The scalar values (no surrogates) this runtime assigns, as ascending
// "LOW-HIGH" hex ranges joined by commas.
function assignedRanges() {
  const ranges = [];
  let low = -1;
  for (let value = 0; value <= SCALAR_LIMIT; value += 1) {
    const inSet =
      value < SCALAR_LIMIT &&
      !isSurrogate(value) &&
      ASSIGNED.test(String.fromCodePoint(value));
    if (inSet && low < 0) low = value;
    if (!inSet && low >= 0) {
      ranges.push(`${hex(low)}-${hex(value - 1)}`);
      low = -1;
    }
  }
  return ranges.join(",");
}

// The fixture's scalar set as a lookup table; a malformed set is an error, so
// that an emptied set cannot make the check compare nothing.
function scalarTable(text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("the fixture needs scalarSet.assignedRanges");
  }
  const table = new Uint8Array(SCALAR_LIMIT);
  let previousHigh = -1;
  for (const part of text.split(",")) {
    const match = /^([0-9A-F]{4,6})-([0-9A-F]{4,6})$/.exec(part);
    if (!match) throw new Error(`bad scalar range ${JSON.stringify(part)}`);
    const low = Number.parseInt(match[1], 16);
    const high = Number.parseInt(match[2], 16);
    if (
      low > high ||
      low <= previousHigh ||
      high >= SCALAR_LIMIT ||
      (low <= 0xdfff && high >= 0xd800)
    ) {
      throw new Error(`scalar range ${part} is not ascending, valid scalars`);
    }
    table.fill(1, low, high + 1);
    previousHigh = high;
  }
  return table;
}

if (process.argv[2] === "--print-assigned") {
  process.stdout.write(`${assignedRanges()}\n`);
  process.exit(0);
}

const fixturePath = process.argv[2];
if (!fixturePath) throw new Error("usage: <fixture.json> | --print-assigned");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
const rangeSize = fixture.rangeSize;
const rangeCount = Math.ceil(SCALAR_LIMIT / rangeSize);
const inScalarSet = scalarTable(fixture.scalarSet?.assignedRanges);

// Node strips the types, so the product module is loaded as it ships.
const matcher = await import(
  new URL(
    "../../src/features/chronicle/extraction/existingEventMatcher.ts",
    import.meta.url,
  ).href
);
const stageFunctions = {
  trim: matcher.trimTitleEdges,
  nfc: matcher.nfcTitle,
  lowercase: matcher.lowercaseTitle,
  pipeline: matcher.normalizeTitle,
};

function splitForms(stage, forms) {
  // The bare form is the scalar value alone. Without it a stage could be
  // recorded over no input at all and both sides would pass.
  if (!forms.includes(PLACEHOLDER)) {
    throw new Error(`stage ${stage} needs the bare ${PLACEHOLDER} form`);
  }
  return forms.map((form) => {
    const at = form.indexOf(PLACEHOLDER);
    if (at < 0 || form.indexOf(PLACEHOLDER, at + 1) >= 0) {
      throw new Error(
        `form ${JSON.stringify(form)} needs exactly one ${PLACEHOLDER}`,
      );
    }
    return [form.slice(0, at), form.slice(at + PLACEHOLDER.length)];
  });
}

function rangeDigest(stage, forms, range) {
  const start = range * rangeSize;
  const end = Math.min(start + rangeSize, SCALAR_LIMIT);
  const parts = [];
  for (let value = start; value < end; value += 1) {
    // Only the fixture's scalar set (surrogates are never in it).
    if (inScalarSet[value] === 0) continue;
    const scalar = String.fromCodePoint(value);
    for (const [prefix, suffix] of forms) {
      const output = stage(prefix + scalar + suffix);
      parts.push(Buffer.byteLength(output, "utf8"), ":", output);
    }
  }
  return createHash("sha256")
    .update(parts.join(""), "utf8")
    .digest("hex")
    .slice(0, 16);
}

const stages = {};
for (const [name, stage] of Object.entries(stageFunctions)) {
  const recorded = fixture.stages[name];
  if (!recorded) throw new Error(`stage ${name} is missing from the fixture`);
  const forms = splitForms(name, recorded.forms);
  stages[name] = Array.from({ length: rangeCount }, (_, range) =>
    rangeDigest(stage, forms, range),
  );
}

const { electron, node, v8, chrome, unicode, icu, cldr } = process.versions;
process.stdout.write(
  JSON.stringify({
    versions: { electron, node, v8, chrome, unicode, icu, cldr },
    assignedRanges: assignedRanges(),
    stages,
  }),
);
