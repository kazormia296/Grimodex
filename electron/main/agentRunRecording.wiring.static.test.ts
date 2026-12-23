// A3 5-4b-2: the product's agent-run recording, held as text in index.ts (the
// pieces are tested one by one elsewhere; this keeps them joined). The flag is
// a constant that stays closed until the author approves opening it together
// with the other flags of the release candidate (DR-A3-23, DR 5-4b-2).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const mainDir = path.dirname(fileURLToPath(import.meta.url));

/** The code without comments (a comment may name what the code must not do). */
const codeOf = (file: string): string =>
  fs
    .readFileSync(path.join(mainDir, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
    .replace(/\s+/g, " ");

const INDEX = codeOf("index.ts");
const IPC = codeOf("ipc.ts");

describe("index.ts: the recording is built once, closed by one constant", () => {
  it("the flag is a closed constant (opening it is a decision for the author, not a side effect)", () => {
    expect(INDEX).toMatch(/const AGENT_RUN_RECORDING_ENABLED = false;/);
    expect(INDEX.match(/AGENT_RUN_RECORDING_ENABLED/g)).toHaveLength(2);
  });

  it("the factory is called only under the flag, with the guarded backend, the product gate and the one shared approval-waits instance", () => {
    expect(INDEX).toMatch(
      /const agentApprovalRuns = createAgentApprovalRuns\(\{ onChanged: \(change\) => agentApprovalChangedSink\.current\?\.\(change\), \}\);/,
    );
    // The flag is decided at the call site: closed, the factory is never called.
    expect(INDEX).toMatch(
      /const agentRunRecording: ProductAgentRunRecording = AGENT_RUN_RECORDING_ENABLED \? createProductAgentRunRecording\(\{ backend, profile: profileEgress, approvalRuns: agentApprovalRuns, \}\) : \{ legacyRunRecording: \{ enabled: false \}, shutdown: async \(\) => undefined, \};/,
    );
    // One instance of each in the whole product (the router and the approval wiring share the variable).
    expect(INDEX.match(/createAgentApprovalRuns\(/g)).toHaveLength(1);
    expect(INDEX.match(/createProductAgentRunRecording\(/g)).toHaveLength(1);
  });

  it("記録の状態を持つ工場の値だけを Mastra の回に渡す", () => {
    expect(INDEX).toContain(
      'const mastraTurnOwner = createMastraTurnOwner({ open: mastraAgentTurnOpen, ...("recordingState" in agentRunRecording && { runRecording: agentRunRecording, }),',
    );
    expect(INDEX.indexOf("const agentRunRecording:")).toBeLessThan(
      INDEX.indexOf("const mastraTurnOwner ="),
    );
    expect(INDEX.match(/runRecording:/g)).toHaveLength(1);
  });

  it("the router gets the factory's value, never a literal (a literal would bypass the closed flag)", () => {
    expect(INDEX).toMatch(
      /mastraTurnOwner, legacyRunRecording, undefined, createPanelWorkspaceFollow\(\{/,
    );
    expect(INDEX).not.toMatch(/\{ enabled: true/);
  });

  it("adds the legacy approval hold only when its flag and recording are open", () => {
    expect(INDEX).toContain("const LEGACY_AGENT_APPROVAL_ENABLED = false;");
    expect(INDEX).toContain(
      "const { legacyRunRecording: recording, approvalRecorder } = agentRunRecording;",
    );
    // 閉じている間は、記録の組み立てが返した値（recording）がそのまま router へ渡る。
    expect(INDEX).toContain(
      "const legacyRunRecording: LegacyRunRecording = LEGACY_AGENT_APPROVAL_ENABLED && backend && recording.enabled && approvalRecorder ? { ...recording, approvalHold: createLegacyAgentApprovalHold({ backend, profile: profileEgress, recorder: approvalRecorder, runs: agentApprovalRuns, waits: agentApprovalWaits, }), ...(recording.lifecycle && { lifecycle: { ...recording.lifecycle, approvalResume: createAgentApprovalResume({ backend, profile: profileEgress, recorder: approvalRecorder, runs: agentApprovalRuns, waits: agentApprovalWaits, }), }, }), } : recording;",
    );
    expect(INDEX.match(/createLegacyAgentApprovalHold\(/g)).toHaveLength(1);
    // 再開の ACK で承認のカードを開く口も、同じ条件の中で 1 回だけ作る。
    expect(INDEX.match(/createAgentApprovalResume\(/g)).toHaveLength(1);
    expect(codeOf("ipc.ts")).toContain(
      'import type { LegacyAgentApprovalHold } from "./agentApprovalLegacyHold.js";',
    );
  });

  it("shares one approval wait table across IPC and changes without new shutdown or egress hooks", () => {
    expect(INDEX.match(/createAgentApprovalWaits\(/g)).toHaveLength(1);
    expect(INDEX).toContain(
      "agentApprovalChangedSink.current = createAgentApprovalChangedHandler({ runs: agentApprovalRuns, waits: agentApprovalWaits, send: sendMainEventToWindow, });",
    );
    expect(INDEX).toContain(
      "const agentApprovalWiring = createAgentApprovalIpcWiring({ runs: agentApprovalRuns, waits: agentApprovalWaits, legacyApprovalEnabled: LEGACY_AGENT_APPROVAL_ENABLED, });",
    );
    expect(INDEX).toContain("}), agentApprovalWiring, );");
    expect(IPC).toContain(
      "const legacyApprovalEnabled = agentApprovalWiring?.legacyApprovalEnabled === true;",
    );
    expect(INDEX).not.toMatch(
      /\bcloseAll\s*(?:\?\.)?\s*\(|registerMainEgressParticipant\(\s*["'`]agent-approval["'`]/,
    );
  });

  it("発行元は index.ts の Mastra の呼び出しだけが指定する", () => {
    expect(INDEX).toContain(
      'issueWriteCapabilities: ( senderId, args, response, writer, identity, deferActivation, ) => issueAgentAuthorityCapabilitiesForSender( senderId, args as unknown as CommandArgs, response, writer, identity as MainIssuedCallerIdentity, deferActivation, { issuer: "mastra" }, ),',
    );
    expect(INDEX.match(/issuer:\s*"mastra"/g)).toHaveLength(1);
    expect(IPC).toMatch(
      /issueAgentAuthorityCapabilities: \(agentArgs, response\) => issueAgentAuthorityCapabilitiesForSender\( event\.sender\.id, agentArgs, response, backend, callerIdentity, undefined, \{ legacyApprovalEnabled, ledger: agentLedgerSettle \? \{ settle: agentLedgerSettle, ownerIsCurrent: approvalOwnerIsCurrent, \} : undefined, \}, \)/,
    );
  });

  it("main 専用の消費入口を参照するのは Mastra の bindWriteCapability だけ", () => {
    expect(IPC).toContain(
      "export async function consumeAndBindAgentAuthorityCapability(",
    );
    expect(INDEX).toMatch(
      /import \{[^{}]*\bconsumeAndBindAgentAuthorityCapability\b[^{}]*\} from "\.\/ipc\.js"/,
    );
    expect(INDEX).toContain(
      "bindWriteCapability: consumeAndBindAgentAuthorityCapability,",
    );

    for (const file of fs.readdirSync(mainDir, {
      recursive: true,
      encoding: "utf8",
    })) {
      if (!file.endsWith(".ts") || /\.(test|spec|testSupport)\./.test(file))
        continue;
      const references =
        codeOf(file).match(/\bconsumeAndBindAgentAuthorityCapability\b/g) ?? [];
      expect(references, file).toHaveLength(
        file === "ipc.ts" ? 1 : file === "index.ts" ? 2 : 0,
      );
    }
  });

  it("only index.ts builds the recording and the approval waits in the product", () => {
    for (const file of fs.readdirSync(mainDir)) {
      if (!/\.ts$/.test(file) || /\.(test|spec|testSupport)\.ts$/.test(file)) {
        continue;
      }
      // index.ts uses them; the two modules define them.
      if (
        [
          "index.ts",
          "agentRunRecordingFactory.ts",
          "agentApprovalRuns.ts",
        ].includes(file)
      ) {
        continue;
      }
      expect(codeOf(file), file).not.toMatch(
        /createProductAgentRunRecording\(|createAgentApprovalRuns\(/,
      );
    }
  });
});

describe("index.ts: the recording ends before Native shuts down, and only there", () => {
  it("dispose ends the recorded runs after the renderer, the maintenance producers and the Mastra turns, right before Native's shutdown", () => {
    expect(INDEX).toMatch(
      /Promise\.all\(\[ rendererTeardown, coordinatorResult, schedulerResult, freshnessResult, mastraResult, \]\)\s*\.then\(\(\) => agentRunRecording\.shutdown\(\)\)\s*\.then\(\(\) => backend\?\.shutdownWorkspaceLifecycle\?\.\(\)\)/,
    );
  });

  it("complete does not end the recording: it starts at once, in parallel, and would end the runs before the renderer's notices", () => {
    const complete =
      /complete: \(\) => runIndependentShutdownCleanups\(\[(.*?)\]\),/.exec(
        INDEX,
      );
    expect(complete?.[1]).toBeDefined();
    expect(complete?.[1]).not.toContain("agentRunRecording");
  });
});
