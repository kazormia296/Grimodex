import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useCodexStore } from "../codexStore";
import { isEntryExclusionPending } from "../entryExclusion";
import * as phaseApi from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { codexSettingsStamp } from "./codexExclusionCheck";
import { shouldBlockCodexSend } from "./codexExclusionCheck";

const entry = {
  id: "entry",
  name: "項目",
  type: "character",
  aliases: null,
  excludedAliases: null,
  contextMode: "mentioned",
};
const type = {
  id: "type",
  projectId: "project",
  slug: entry.type,
  label: "人物",
  color: "#888888",
  paletteIndex: null,
  icon: null,
  isBuiltin: 1,
  sortOrder: 0,
  createdAt: "2026-01-01",
};
const phase = {
  id: "phase",
  entryId: entry.id,
  label: "時期",
  anchorNodeId: "scene",
  contextModeOverride: null,
  summaryOverride: null,
  contentOverride: null,
  version: 0,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};
const stamp = () => codexSettingsStamp([entry.id]);

beforeEach(() => {
  useCodexStore.setState({ completionTargets: [entry], types: [type] });
});

afterEach(() => {
  vi.restoreAllMocks();
  useGlobalHistoryStore.getState().clear();
  usePhaseStore.setState({ phasesByEntry: {} });
  useCodexStore.setState({ completionTargets: [], types: [] });
});

it.each([null, "always", "hidden"])(
  "時期の作成中は対象項目と全体が未確認になり、保存後に解除される（%s）",
  async (contextModeOverride) => {
    let save!: () => void;
    const pending = new Promise<void>((resolve) => {
      save = resolve;
    });
    vi.spyOn(phaseApi, "createPhase").mockImplementationOnce(async () => {
      await pending;
      return { ...phase, contextModeOverride };
    });
    const creation = usePhaseStore.getState().createPhase({
      entryId: entry.id,
      label: phase.label,
      contextModeOverride,
    });
    const during = [stamp(), codexSettingsStamp()];
    const other = codexSettingsStamp(["other"]);
    save();
    await creation;
    expect(during).toEqual([null, null]);
    expect(other).not.toBeNull();
    expect(isEntryExclusionPending(entry.id)).toBe(false);
    expect(stamp()).not.toBeNull();
  },
);

it("時期の作成失敗後に項目の印を残さない", async () => {
  const failure = new Error("保存失敗");
  vi.spyOn(phaseApi, "createPhase").mockRejectedValueOnce(failure);
  const creation = usePhaseStore.getState().createPhase(phase);
  const during = isEntryExclusionPending(entry.id);
  await expect(creation).rejects.toBe(failure);
  expect(during).toBe(true);
  expect(isEntryExclusionPending(entry.id)).toBe(false);
  expect(stamp()).not.toBeNull();
});

it("項目の名前と色ではなく、契機ごとの渡し方の変化を検出する", () => {
  const before = stamp();
  expect(before).not.toBeNull();
  useCodexStore.setState({
    completionTargets: [{ ...entry, name: "別名" }],
    types: [{ ...type, color: "#123456" }],
  });
  expect(stamp()).toBe(before);
  useCodexStore.setState({
    completionTargets: [{ ...entry, contextMode: "suppress" }],
  });
  expect(stamp()).not.toBe(before);
});

it("時期の上書きは渡し方と起点を比べ、同じ区分の値は区別しない", () => {
  function setOverride(contextModeOverride: string, anchorNodeId = "scene") {
    usePhaseStore.setState({
      phasesByEntry: {
        entry: [{ ...phase, contextModeOverride, anchorNodeId }],
      },
    });
    return stamp();
  }
  expect(setOverride("mentioned")).not.toBe(setOverride("suppress"));
  const hidden = setOverride("hidden");
  expect(hidden).not.toBeNull();
  expect(setOverride("unknown")).toBe(hidden);
  expect(setOverride("hidden", "elsewhere")).not.toBe(hidden);
});

it.each([
  ["content", "identity-only"],
  ["content", "excluded"],
  ["identity-only", "excluded"],
])("子の契機だけが %s → %s なら止め、逆向きは通す", (from, to) => {
  const child = (value: string) => {
    const exposures = Array<string>(9).fill("content");
    exposures[5] = value;
    return JSON.stringify([0, "reading", [[entry.id, exposures, []]]]);
  };
  expect(shouldBlockCodexSend(child(from), child(to))).toBe(true);
  expect(shouldBlockCodexSend(child(to), child(from))).toBe(false);
});

it("時期も狭まる時だけ止めるが、秘匿の解除と起点・上書きの有無の変更は止める", () => {
  const base = stamp();
  function override(contextModeOverride: string, anchorNodeId = "scene") {
    usePhaseStore.setState({
      phasesByEntry: {
        entry: [{ ...phase, contextModeOverride, anchorNodeId }],
      },
    });
    return stamp();
  }
  const mentioned = override("mentioned");
  const always = override("always");
  expect(shouldBlockCodexSend(mentioned, always)).toBe(false);
  expect(shouldBlockCodexSend(always, mentioned)).toBe(true);
  expect(shouldBlockCodexSend(override("hidden"), always)).toBe(true);
  expect(shouldBlockCodexSend(mentioned, override("always", "other"))).toBe(
    true,
  );
  expect(shouldBlockCodexSend(base, always)).toBe(true);
  expect(shouldBlockCodexSend(always, base)).toBe(true);
});

it("項目の秘匿を解除した時も従来どおり止める", () => {
  const before = stamp();
  useCodexStore.setState({
    completionTargets: [{ ...entry, contextMode: "hidden" }],
  });
  expect(shouldBlockCodexSend(stamp(), before)).toBe(true);
  expect(shouldBlockCodexSend(before, stamp())).toBe(true);
});

it("未確認・壊れた印は両方が同じでも止める", () => {
  const valid = stamp()!;
  expect(shouldBlockCodexSend(valid, valid)).toBe(false);
  for (const invalid of [
    null,
    "{",
    "[]",
    valid.replace("content", "unknown"),
    valid.replace('"content",', ""),
    JSON.stringify([0, "reading", [[entry.id, null, [[]]]]]),
  ]) {
    expect(shouldBlockCodexSend(invalid, valid)).toBe(true);
    expect(shouldBlockCodexSend(valid, invalid)).toBe(true);
    expect(shouldBlockCodexSend(invalid, invalid)).toBe(true);
  }
});
