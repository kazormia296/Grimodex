import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import process from "node:process";
import { fixtureReference, referenceHash } from "./fixture-reference.mjs";

export const stateDirectory = () =>
  path.join(
    userInfo().homedir,
    ".local",
    "state",
    "grimodex",
    "mastra-mp10-u14",
  );

function filename(role, index, arm) {
  if (
    !["observer", "reflector"].includes(role) ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !["japanese", "sdk"].includes(arm)
  )
    throw new Error("INVALID_COMPARISON_SAMPLE");
  return role + "-" + index + "-" + arm + ".json";
}

// Both samples use an already reserved slot. No comparison can demand a second generation.
export function comparisonCapture(directory) {
  return {
    prepare(sample, model) {
      const index = Math.floor(sample.index / 2);
      const comparisonArm = sample.index % 2 === 0 ? "japanese" : "sdk";
      if (readSample(directory, sample.role, index, comparisonArm))
        return { stop: "output-already-saved" };
      if (comparisonArm === "japanese")
        return { ...sample, index, comparisonArm };
      const earlier = readSample(directory, sample.role, index, "japanese");
      if (
        !earlier ||
        earlier.model !== model ||
        earlier.referenceHash !== referenceHash(fixtureReference(index))
      )
        return { stop: "pair-unavailable" };
      return {
        ...sample,
        index,
        comparisonArm,
        expectedInputHash: earlier.inputHash,
      };
    },
    record(result) {
      saveSyntheticOutput(directory, result.comparison);
    },
  };
}

export function saveSyntheticOutput(directory, sample) {
  const target = filename(sample.role, sample.index, sample.arm);
  if (!validSample(sample)) throw new Error("INVALID_COMPARISON_SAMPLE");
  const outputs = path.join(directory, "synthetic-outputs");
  mkdirSync(outputs, { recursive: true, mode: 0o700 });
  // Publish the complete file once. A later run cannot overwrite an earlier sample.
  const staging = mkdtempSync(path.join(outputs, ".pending-"));
  try {
    const staged = path.join(staging, "output");
    writeFileSync(staged, JSON.stringify(sample), { mode: 0o600, flag: "wx" });
    linkSync(staged, path.join(outputs, target));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function validSample(sample) {
  return (
    sample &&
    Object.keys(sample).every((k) =>
      [
        "model",
        "role",
        "index",
        "arm",
        "inputHash",
        "referenceHash",
        "output",
        "matches",
      ].includes(k),
    ) &&
    typeof sample.model === "string" &&
    /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(sample.model) &&
    [sample.inputHash, sample.referenceHash].every(
      (v) => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v),
    ) &&
    typeof sample.output === "string" &&
    sample.output.trim().length > 0 &&
    sample.matches &&
    Object.keys(sample.matches).length === 3 &&
    ["names", "chronology", "setting"].every(
      (k) => typeof sample.matches[k] === "boolean",
    )
  );
}

function readSample(directory, role, index, arm) {
  const name = filename(role, index, arm);
  let raw;
  try {
    raw = readFileSync(path.join(directory, "synthetic-outputs", name), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  const sample = JSON.parse(raw);
  if (
    !validSample(sample) ||
    sample.role !== role ||
    sample.index !== index ||
    sample.arm !== arm
  )
    throw new Error("INVALID_COMPARISON_SAMPLE");
  return sample;
}

export function compareSyntheticOutputs(directory, role, index) {
  const outputs = {
    japanese: readSample(directory, role, index, "japanese"),
    sdk: readSample(directory, role, index, "sdk"),
  };
  const { japanese, sdk } = outputs;
  if (!japanese || !sdk)
    return {
      status: "incomplete",
      role,
      index,
      missing: ["japanese", "sdk"].filter((arm) => !outputs[arm]),
      available: japanese ?? sdk,
    };
  const expected = fixtureReference(index);
  if (
    japanese.model !== sdk.model ||
    japanese.inputHash !== sdk.inputHash ||
    japanese.referenceHash !== referenceHash(expected) ||
    sdk.referenceHash !== japanese.referenceHash
  )
    throw new Error("COMPARISON_INPUT_MISMATCH");
  return {
    status: "paired",
    model: japanese.model,
    role,
    index,
    inputHash: japanese.inputHash,
    expected,
    japanese: { output: japanese.output, matches: japanese.matches },
    sdk: { output: sdk.output, matches: sdk.matches },
  };
}

function formatForReading(comparison) {
  const names = { japanese: "日本語の追記あり", sdk: "追記なし" };
  const describe = (arm, sample) => {
    const { matches, output } = sample;
    // Preserve line breaks for reading while escaping control characters in model output.
    const visible = output
      .replaceAll("\r\n", "\n")
      .replace(/\p{Cc}/gu, (char) => {
        if (char === "\n" || char === "\t") return char;
        return "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0");
      });
    const mark = (hit) => (hit ? "○" : "×");
    return [
      names[arm],
      `簡易照合 固有名 ${mark(matches.names)}／時系列 ${mark(matches.chronology)}／舞台 ${mark(matches.setting)}`,
      visible,
    ];
  };
  const heading =
    (comparison.role === "observer" ? "要約" : "整理") +
    " 試料 " +
    comparison.index;
  if (comparison.status === "incomplete") {
    const lines = [
      heading,
      "未採取 " + comparison.missing.map((arm) => names[arm]).join("／"),
    ];
    if (comparison.available)
      lines.push(
        comparison.available.model,
        "",
        ...describe(comparison.available.arm, comparison.available),
      );
    return lines.join("\n");
  }
  return [
    heading + " " + comparison.model,
    "",
    "合成試料の出来事",
    ...comparison.expected.events,
    "",
    ...describe("japanese", comparison.japanese),
    "",
    ...describe("sdk", comparison.sdk),
  ].join("\n");
}

if (import.meta.main) {
  try {
    const [role, ordinal, ...extra] = process.argv.slice(2);
    if (
      extra.length ||
      !/^(0|[1-9][0-9]*)$/u.test(ordinal) ||
      !process.stdin.isTTY ||
      !process.stdout.isTTY ||
      process.env.CI ||
      process.env.GITHUB_ACTIONS
    )
      throw new Error("LOCAL_COMPARISON_REQUIRED");
    const comparison = compareSyntheticOutputs(
      stateDirectory(),
      role,
      Number(ordinal),
    );
    process.stdout.write(formatForReading(comparison) + "\n");
    if (comparison.status === "incomplete") process.exitCode = 1;
  } catch (error) {
    process.stderr.write(
      error?.message === "COMPARISON_INPUT_MISMATCH"
        ? "COMPARISON_INPUT_MISMATCH\n"
        : "LOCAL_COMPARISON_UNAVAILABLE\n",
    );
    process.exitCode = 1;
  }
}
