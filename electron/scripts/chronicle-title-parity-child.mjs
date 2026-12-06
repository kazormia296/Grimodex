// Computes the renderer's title-comparison digests for the parity check.
//
// Run it under Electron's own Node (ELECTRON_RUN_AS_NODE=1), so the stages
// execute on the same V8 and ICU as the product's renderer. Nothing here opens
// a window or the network. electron/shared/chronicleTitleParity.test.ts spawns
// it and compares the output with the shared fixture.
//
// Usage: ELECTRON_RUN_AS_NODE=1 electron chronicle-title-parity-child.mjs <fixture.json>
// Prints one JSON object on stdout: { versions, stages: { <stage>: [digest, ...] } }.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import { URL } from "node:url";

const SCALAR_LIMIT = 0x110000;
const PLACEHOLDER = "{c}";

const fixturePath = process.argv[2];
if (!fixturePath) throw new Error("usage: <fixture.json>");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
const rangeSize = fixture.rangeSize;
const rangeCount = Math.ceil(SCALAR_LIMIT / rangeSize);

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
    // Surrogates are not scalar values.
    if (value >= 0xd800 && value <= 0xdfff) continue;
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
    stages,
  }),
);
