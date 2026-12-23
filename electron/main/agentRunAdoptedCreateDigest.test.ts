import { describe, expect, it } from "vitest";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import {
  bindAdoptedCreateDigest,
  fixedCreateCallIds,
  isAlreadyExecuted,
} from "./agentRunAdoptedCreateDigest.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

type Checkpoint = Parameters<typeof fixedCreateCallIds>[0];
type Ledger = Parameters<typeof fixedCreateCallIds>[1];

const ja = AGENT_RUN_FIXED_TEXT_LOCALES.ja.alreadyExecuted;
const en = AGENT_RUN_FIXED_TEXT_LOCALES.en.alreadyExecuted;

describe("bindAdoptedCreateDigest", () => {
  const digest = sha256Hex("checkpoint");

  it("採用した call がなければ既存の digest をそのまま使う", () => {
    expect(bindAdoptedCreateDigest(digest, "run")).toBe(digest);
    expect(bindAdoptedCreateDigest(digest, "run", [])).toBe(digest);
  });

  it("checkpoint・run・採用した call 群のどれが変わっても別の digest になる", () => {
    const bound = bindAdoptedCreateDigest(digest, "run", ["a", "b"]);
    expect(bound).toBe(sha256Hex(canonicalJson([digest, "run", ["a", "b"]])));
    expect(bound).not.toBe(digest);
    expect(bindAdoptedCreateDigest(digest, "run", ["a", "b"])).toBe(bound);
    expect(
      bindAdoptedCreateDigest(sha256Hex("other"), "run", ["a", "b"]),
    ).not.toBe(bound);
    expect(bindAdoptedCreateDigest(digest, "other-run", ["a", "b"])).not.toBe(
      bound,
    );
    expect(bindAdoptedCreateDigest(digest, "run", ["a"])).not.toBe(bound);
    expect(bindAdoptedCreateDigest(digest, "run", ["a", "b", "c"])).not.toBe(
      bound,
    );
    expect(bindAdoptedCreateDigest(digest, "run", ["b", "a"])).not.toBe(bound);
  });
});

describe("fixedCreateCallIds", () => {
  const ledger = [
    { executionId: "e1", toolCallId: "create", name: "create_codex_entry" },
    { executionId: "e1", toolCallId: "read", name: "get_codex_entry" },
    { executionId: "e2", toolCallId: "create2", name: "create_codex_entry" },
  ].map((row) => ({
    ...row,
    capabilityState: "consumed",
    executionState: "committed",
  })) as unknown as Ledger;
  const result = (
    toolUseId: string,
    content: unknown,
    exposure: unknown = [],
  ) => ({ toolUseId, content, exposure });
  const checkpoint = (
    ...conversation: { executionId: string; results: unknown[] }[]
  ) => ({ conversation }) as unknown as Checkpoint;

  it("isAlreadyExecuted は同梱の日英の固定文だけを受け付ける", () => {
    expect(isAlreadyExecuted(ja)).toBe(true);
    expect(isAlreadyExecuted(en)).toBe(true);
    expect(isAlreadyExecuted(`${ja} `)).toBe(false);
    expect(isAlreadyExecuted(undefined)).toBe(false);
  });

  it("台帳が作成の call で、空の露出と同梱の固定文を持つ行だけを選ぶ", () => {
    expect(
      fixedCreateCallIds(
        checkpoint(
          {
            executionId: "e1",
            results: [result("create", ja), result("read", ja)],
          },
          { executionId: "e2", results: [result("create2", en)] },
        ),
        ledger,
      ),
    ).toEqual(["create", "create2"]);
  });

  it.each([
    ["非空の露出", result("create", ja, [{ entryId: "x" }])],
    ["露出欄なし", { toolUseId: "create", content: ja }],
    ["固定文でない本文", result("create", "created")],
    ["別 execution の同じ call", result("create2", ja)],
  ])("%s の行は採用した call に数えない", (_label, row) => {
    expect(
      fixedCreateCallIds(
        checkpoint({ executionId: "e1", results: [row] }),
        ledger,
      ),
    ).toEqual([]);
  });

  it.each([
    { capabilityState: "issued" },
    { executionState: "failed" },
  ] as const)("台帳が %o なら実行済みの文でも受領に数えない", (patch) => {
    expect(
      fixedCreateCallIds(
        checkpoint({ executionId: "e1", results: [result("create", ja)] }),
        [{ ...ledger[0], ...patch }],
      ),
    ).toEqual([]);
  });

  it("作成の call が台帳になければ何も選ばない", () => {
    expect(
      fixedCreateCallIds(
        checkpoint({ executionId: "e1", results: [result("read", ja)] }),
        ledger.filter(({ name }) => name !== "create_codex_entry"),
      ),
    ).toEqual([]);
  });
});
