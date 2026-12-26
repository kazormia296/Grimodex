import { describe, expect, it } from "vitest";
import {
  judgeAgentEntry,
  type AgentEntry,
  type AgentEntryInput,
  type EntryState,
  type EntryVerdict,
  type RefusalKey,
} from "./agentRunEntryVerdict";

const W: EntryVerdict = { kind: "pass", tools: "all", confirmDiscard: false };
const R: EntryVerdict = {
  kind: "pass",
  tools: "readUi",
  confirmDiscard: false,
};
const D: EntryVerdict = { kind: "pass", tools: "all", confirmDiscard: true };
const RELOAD: EntryVerdict = { kind: "reload" };
const no = (reason: RefusalKey): EntryVerdict => ({ kind: "refuse", reason });
const LIVE = no("savingStoppedTurn");
const INT = no("rewriteUnavailable");
const UNR = no("stateUnavailable");
const CUT = no("historyCutUnverified");
const PREV = no("previousRunUnverified");

type Row = [
  label: string,
  entry: AgentEntry,
  state: EntryState,
  provider: AgentEntryInput["provider"],
  expected: EntryVerdict,
];

// 表 (a-1)：6 入口 × 7 列（関門。接続先は未定）
const GATE_CELLS: Row[] = [
  ["a1 送信 / none", "send", "none", "undecided", W],
  ["a1 送信 / running残り", "send", "live", "undecided", LIVE],
  ["a1 送信 / finalizing残り", "send", "live", "undecided", LIVE],
  ["a1 送信 / 前起動30分前", "send", "mastraRemnant", "undecided", R],
  ["a1 送信 / 前起動30分以後", "send", "mastraRemnant", "undecided", R],
  ["a1 送信 / unknown", "send", "unreadable", "undecided", R],
  ["a1 送信 / Mastra interrupted", "send", "mastraInterrupted", "undecided", R],
  ["a1 続ける / none", "continue", "none", "undecided", W],
  ["a1 続ける / running残り", "continue", "live", "undecided", LIVE],
  ["a1 続ける / finalizing残り", "continue", "live", "undecided", LIVE],
  ["a1 続ける / 前起動30分前", "continue", "mastraRemnant", "undecided", R],
  ["a1 続ける / 前起動30分以後", "continue", "mastraRemnant", "undecided", R],
  ["a1 続ける / unknown", "continue", "unreadable", "undecided", R],
  [
    "a1 続ける / Mastra interrupted",
    "continue",
    "mastraInterrupted",
    "undecided",
    R,
  ],
  ["a1 再生成 / none", "regenerate", "none", "undecided", W],
  ["a1 再生成 / running残り", "regenerate", "live", "undecided", LIVE],
  ["a1 再生成 / finalizing残り", "regenerate", "live", "undecided", LIVE],
  ["a1 再生成 / 前起動30分前", "regenerate", "mastraRemnant", "undecided", R],
  ["a1 再生成 / 前起動30分以後", "regenerate", "mastraRemnant", "undecided", R],
  ["a1 再生成 / unknown", "regenerate", "unreadable", "undecided", R],
  [
    "a1 再生成 / Mastra interrupted",
    "regenerate",
    "mastraInterrupted",
    "undecided",
    D,
  ],
  ["a1 再送 / none", "resend", "none", "undecided", W],
  ["a1 再送 / running残り", "resend", "live", "undecided", LIVE],
  ["a1 再送 / finalizing残り", "resend", "live", "undecided", LIVE],
  ["a1 再送 / 前起動30分前", "resend", "mastraRemnant", "undecided", R],
  ["a1 再送 / 前起動30分以後", "resend", "mastraRemnant", "undecided", R],
  ["a1 再送 / unknown", "resend", "unreadable", "undecided", R],
  [
    "a1 再送 / Mastra interrupted",
    "resend",
    "mastraInterrupted",
    "undecided",
    R,
  ],
  ["a1 編集して送る / none", "historyCut", "none", "undecided", W],
  ["a1 編集して送る / running残り", "historyCut", "live", "undecided", LIVE],
  ["a1 編集して送る / finalizing残り", "historyCut", "live", "undecided", LIVE],
  [
    "a1 編集して送る / 前起動30分前",
    "historyCut",
    "mastraRemnant",
    "undecided",
    CUT,
  ],
  [
    "a1 編集して送る / 前起動30分以後",
    "historyCut",
    "mastraRemnant",
    "undecided",
    CUT,
  ],
  ["a1 編集して送る / unknown", "historyCut", "unreadable", "undecided", CUT],
  [
    "a1 編集して送る / Mastra interrupted",
    "historyCut",
    "mastraInterrupted",
    "undecided",
    D,
  ],
  ["a1 別の窓 / none", "otherWindow", "none", "undecided", W],
  ["a1 別の窓 / running残り", "otherWindow", "live", "undecided", LIVE],
  ["a1 別の窓 / finalizing残り", "otherWindow", "live", "undecided", LIVE],
  ["a1 別の窓 / 前起動30分前", "otherWindow", "mastraRemnant", "undecided", R],
  [
    "a1 別の窓 / 前起動30分以後",
    "otherWindow",
    "mastraRemnant",
    "undecided",
    R,
  ],
  ["a1 別の窓 / unknown", "otherWindow", "unreadable", "undecided", R],
  [
    "a1 別の窓 / Mastra interrupted",
    "otherWindow",
    "mastraInterrupted",
    "undecided",
    R,
  ],
];

// 表 (a-2)：7 状態 × 6 接続先（entry は send に固定）
const CONNECTION_CELLS: Row[] = [
  ["a2 none / mastra", "send", "none", "mastra", W],
  ["a2 none / legacyWrite", "send", "none", "legacyWrite", W],
  ["a2 none / legacyReadUi", "send", "none", "legacyReadUi", R],
  ["a2 none / noToolModel", "send", "none", "noToolModel", R],
  ["a2 none / fusion", "send", "none", "fusion", R],
  ["a2 none / cli", "send", "none", "cli", W],
  ["a2 live / mastra", "send", "live", "mastra", LIVE],
  ["a2 live / legacyWrite", "send", "live", "legacyWrite", LIVE],
  ["a2 live / legacyReadUi", "send", "live", "legacyReadUi", LIVE],
  ["a2 live / noToolModel", "send", "live", "noToolModel", LIVE],
  ["a2 live / fusion", "send", "live", "fusion", LIVE],
  ["a2 live / cli", "send", "live", "cli", LIVE],
  ["a2 mastraRemnant / mastra", "send", "mastraRemnant", "mastra", R],
  [
    "a2 mastraRemnant / legacyWrite",
    "send",
    "mastraRemnant",
    "legacyWrite",
    PREV,
  ],
  [
    "a2 mastraRemnant / legacyReadUi",
    "send",
    "mastraRemnant",
    "legacyReadUi",
    R,
  ],
  ["a2 mastraRemnant / noToolModel", "send", "mastraRemnant", "noToolModel", R],
  ["a2 mastraRemnant / fusion", "send", "mastraRemnant", "fusion", R],
  ["a2 mastraRemnant / cli", "send", "mastraRemnant", "cli", PREV],
  ["a2 unreadable / mastra", "send", "unreadable", "mastra", R],
  ["a2 unreadable / legacyWrite", "send", "unreadable", "legacyWrite", UNR],
  ["a2 unreadable / legacyReadUi", "send", "unreadable", "legacyReadUi", R],
  ["a2 unreadable / noToolModel", "send", "unreadable", "noToolModel", R],
  ["a2 unreadable / fusion", "send", "unreadable", "fusion", R],
  ["a2 unreadable / cli", "send", "unreadable", "cli", UNR],
  ["a2 mastraInterrupted / mastra", "send", "mastraInterrupted", "mastra", R],
  [
    "a2 mastraInterrupted / legacyWrite",
    "send",
    "mastraInterrupted",
    "legacyWrite",
    INT,
  ],
  [
    "a2 mastraInterrupted / legacyReadUi",
    "send",
    "mastraInterrupted",
    "legacyReadUi",
    R,
  ],
  [
    "a2 mastraInterrupted / noToolModel",
    "send",
    "mastraInterrupted",
    "noToolModel",
    R,
  ],
  ["a2 mastraInterrupted / fusion", "send", "mastraInterrupted", "fusion", R],
  ["a2 mastraInterrupted / cli", "send", "mastraInterrupted", "cli", INT],
  ["a2 legacyWaiting / mastra", "send", "legacyWaiting", "mastra", W],
  ["a2 legacyWaiting / legacyWrite", "send", "legacyWaiting", "legacyWrite", W],
  [
    "a2 legacyWaiting / legacyReadUi",
    "send",
    "legacyWaiting",
    "legacyReadUi",
    R,
  ],
  ["a2 legacyWaiting / noToolModel", "send", "legacyWaiting", "noToolModel", R],
  ["a2 legacyWaiting / fusion", "send", "legacyWaiting", "fusion", R],
  ["a2 legacyWaiting / cli", "send", "legacyWaiting", "cli", W],
  ["a2 legacyInterrupted / mastra", "send", "legacyInterrupted", "mastra", D],
  [
    "a2 legacyInterrupted / legacyWrite",
    "send",
    "legacyInterrupted",
    "legacyWrite",
    D,
  ],
  [
    "a2 legacyInterrupted / legacyReadUi",
    "send",
    "legacyInterrupted",
    "legacyReadUi",
    D,
  ],
  [
    "a2 legacyInterrupted / noToolModel",
    "send",
    "legacyInterrupted",
    "noToolModel",
    D,
  ],
  ["a2 legacyInterrupted / fusion", "send", "legacyInterrupted", "fusion", D],
  ["a2 legacyInterrupted / cli", "send", "legacyInterrupted", "cli", D],
];

// 表の外：未読、(a-1) に列の無い状態、2 表の重なり
const EXTRA_CELLS: Row[] = [
  ["unread / send", "send", "unread", "undecided", RELOAD],
  ["unread / continue", "continue", "unread", "undecided", RELOAD],
  ["unread / regenerate", "regenerate", "unread", "undecided", RELOAD],
  ["unread / resend", "resend", "unread", "undecided", RELOAD],
  ["unread / historyCut", "historyCut", "unread", "undecided", RELOAD],
  ["unread / otherWindow", "otherWindow", "unread", "undecided", RELOAD],
  ["legacyInterrupted / send", "send", "legacyInterrupted", "undecided", D],
  [
    "legacyInterrupted / continue",
    "continue",
    "legacyInterrupted",
    "undecided",
    D,
  ],
  [
    "legacyInterrupted / regenerate",
    "regenerate",
    "legacyInterrupted",
    "undecided",
    D,
  ],
  ["legacyInterrupted / resend", "resend", "legacyInterrupted", "undecided", D],
  [
    "legacyInterrupted / historyCut",
    "historyCut",
    "legacyInterrupted",
    "undecided",
    D,
  ],
  [
    "legacyInterrupted / otherWindow",
    "otherWindow",
    "legacyInterrupted",
    "undecided",
    D,
  ],
  ["legacyWaiting / send", "send", "legacyWaiting", "undecided", W],
  ["legacyWaiting / historyCut", "historyCut", "legacyWaiting", "undecided", W],
  ["legacyWaiting / regenerate", "regenerate", "legacyWaiting", "undecided", W],
  [
    "重なり 再生成×Mastra interrupted×書換え",
    "regenerate",
    "mastraInterrupted",
    "legacyWrite",
    D,
  ],
  [
    "重なり 編集×Mastra interrupted×cli",
    "historyCut",
    "mastraInterrupted",
    "cli",
    D,
  ],
  ["重なり 編集×残り×mastra", "historyCut", "mastraRemnant", "mastra", CUT],
  [
    "重なり 編集×unreadable×readUi",
    "historyCut",
    "unreadable",
    "legacyReadUi",
    CUT,
  ],
];

// legacyReadUi と渡された道具が食い違う場合
const TOOLS_CELLS: [string, EntryState, string[], EntryVerdict][] = [
  [
    "残り / 書換えの道具が混じる",
    "mastraRemnant",
    ["search_codex", "update_codex_entry"],
    PREV,
  ],
  ["none / 書換えの道具が混じる", "none", ["update_codex_entry"], W],
  [
    "残り / read と ui だけ",
    "mastraRemnant",
    ["search_codex", "run_app_command"],
    R,
  ],
  ["unreadable / 知らない道具", "unreadable", ["no_such_tool"], UNR],
];

describe("judgeAgentEntry", () => {
  it.each([...GATE_CELLS, ...CONNECTION_CELLS, ...EXTRA_CELLS])(
    "%s",
    (_label, entry, state, provider, expected) => {
      expect(judgeAgentEntry({ entry, state, provider, tools: null })).toEqual(
        expected,
      );
    },
  );

  it.each(TOOLS_CELLS)("%s", (_label, state, names, expected) => {
    expect(
      judgeAgentEntry({
        entry: "send",
        state,
        provider: "legacyReadUi",
        tools: names.map((name) => ({ name })),
      }),
    ).toEqual(expected);
  });
});
