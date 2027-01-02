import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  assessStorage,
  nextLineage,
  prunableNames,
  type StoredCopy,
  type SyncBase,
} from "./syncDecision.js";
import {
  sealSyncHeader,
  syncKeyFromMaster,
  type SyncHeader,
} from "./syncFormat.js";

const key = syncKeyFromMaster(Buffer.alloc(32, 7), "0".repeat(32));
const sha = createHash("sha256").update("x").digest("hex");

function copy(parents: readonly SyncBase[] = [], name?: string) {
  const sealed = sealSyncHeader(
    {
      workspaceId: "workspace",
      snapshotId: randomUUID(),
      ...nextLineage(parents),
      deviceId: randomUUID(),
      deviceName: "端末",
      createdAt: "2027-01-02T03:04:05.678Z",
      schemaVersion: 62,
      appVersion: "2.0.10",
      plainSha256: sha,
      plainSize: 1,
    },
    key,
  );
  const header: SyncHeader = sealed.header;
  const stored: StoredCopy = {
    name: name ?? header.snapshotId,
    result: { status: "readable", sealed },
  };
  return { header, stored };
}

function assess(
  copies: { stored: StoredCopy }[],
  base: SyncBase | null,
  written = false,
  extra: Partial<Parameters<typeof assessStorage>[0]> = {},
) {
  return assessStorage({
    stored: copies.map(({ stored }) => stored),
    base,
    written,
    ...extra,
  });
}

const other = (
  name: string,
  status: "newer" | "rejected" | "other-workspace",
) => ({
  stored: { name, result: { status } } as StoredCopy,
});
const locked = (name: string) => ({
  stored: {
    name,
    result: { status: "other-passphrase", keyId: "k", salt: "s" },
  } as StoredCopy,
});

describe("受け取るかの判定", () => {
  const a = copy();
  const b = copy([a.header]);
  const c = copy([b.header]);

  it("続きの写しは、書いていない時だけ受け取るかを尋ねる", () => {
    for (const base of [a.header, b.header]) {
      expect(assess([a, b, c], base).verdict).toMatchObject({
        kind: "incoming",
        head: { header: c.header },
      });
      expect(assess([a, b, c], base, true).verdict).toMatchObject({
        kind: "choose",
        reason: "both-written",
      });
    }
    // 間の写しが片付けられていても、祖先の一覧で続きだと分かる。
    expect(assess([c], a.header).verdict.kind).toBe("incoming");
  });

  it("同じ写しなら何もせず、古い写しへは戻らない", () => {
    for (const written of [false, true]) {
      expect(assess([a, b], b.header, written).verdict.kind).toBe("up-to-date");
      expect(assess([a], c.header, written).verdict.kind).toBe("rolled-back");
    }
  });

  it("空の置き場は、初回と、消えた時を区別する", () => {
    expect(assess([], null).verdict).toEqual({ kind: "empty", lost: false });
    expect(assess([], a.header).verdict).toEqual({ kind: "empty", lost: true });
  });

  it("続きと確かめられない写しは選んでもらう", () => {
    const stranger = copy();
    expect(assess([stranger], null).verdict).toMatchObject({
      kind: "choose",
      reason: "unrelated",
    });
    expect(assess([stranger], a.header).verdict).toMatchObject({
      kind: "choose",
      reason: "unrelated",
    });
    const branch = copy([a.header]);
    expect(assess([a, b, branch], b.header).verdict).toMatchObject({
      kind: "choose",
      reason: "branched",
      heads: [{ header: branch.header }],
    });
  });

  it("選び終えた先端は、次に送るまで尋ね直さない", () => {
    const branch = copy([a.header]);
    const settled = [branch.header];
    expect(
      assess([a, b, branch], b.header, true, { settled }).verdict.kind,
    ).toBe("up-to-date");
    const merged = copy([b.header, branch.header]);
    expect(assess([a, b, branch, merged], b.header).verdict.kind).toBe(
      "incoming",
    );
    expect(assess([merged], b.header, false, { settled }).verdict.kind).toBe(
      "incoming",
    );
    // 片方だけの続きは、もう片方を含まない。
    const half = copy([b.header]);
    expect(
      assess([half, branch], b.header, false, { settled }).verdict.kind,
    ).toBe("choose");
    expect(assess([half], b.header, false, { settled }).verdict.kind).toBe(
      "choose",
    );
  });

  it("新しい版、別の合言葉、壊れた写しの順に扱う", () => {
    const newer = other("newer", "newer");
    const broken = other("broken", "rejected");
    const foreign = other("foreign", "other-workspace");
    expect(assess([b, newer, locked("x"), broken], a.header)).toMatchObject({
      verdict: { kind: "update-required" },
      blocksSending: true,
      rejectedNames: ["broken"],
    });
    expect(assess([b, locked("x"), locked("y")], a.header)).toMatchObject({
      verdict: { kind: "passphrase-required", names: ["x", "y"] },
      blocksSending: true,
    });
    const ignoredNames = new Set(["x"]);
    expect(
      assess([b, locked("x"), locked("y")], a.header, false, { ignoredNames })
        .verdict,
    ).toEqual({ kind: "passphrase-required", names: ["y"] });
    expect(
      assess([b, locked("x"), broken, foreign], a.header, false, {
        ignoredNames,
      }),
    ).toMatchObject({
      verdict: { kind: "incoming" },
      blocksSending: false,
      rejectedNames: ["broken"],
    });
  });

  it("前に見た最新の写しが隠されたら知らせる", () => {
    const seenHeadIds = [c.header.snapshotId];
    expect(
      assess([b], a.header, false, { seenHeadIds }).missingSeenIds,
    ).toEqual(seenHeadIds);
    const next = copy([c.header]);
    expect(
      assess([next], a.header, false, { seenHeadIds }).missingSeenIds,
    ).toEqual([]);
  });

  it("同期アプリが複製した同じ写しは 1 つと数え、食い違う写しは選んでもらう", () => {
    const duplicate = { stored: { ...b.stored, name: "b (1)" } };
    expect(assess([b, duplicate], a.header).verdict).toMatchObject({
      kind: "incoming",
      head: { names: [b.stored.name, "b (1)"] },
    });
    const conflicting = {
      stored: {
        name: "clash",
        result: {
          status: "readable",
          sealed: { header: b.header, prefix: Buffer.from("different") },
        },
      } as StoredCopy,
    };
    expect(assess([b, conflicting], a.header).verdict.kind).toBe("choose");
    expect(prunableNames(c.header, [b.stored, conflicting.stored])).toEqual([]);
  });

  it("互いを祖先と言う写しでも止まらず、選んでもらう", () => {
    const [x, y] = [copy(), copy()];
    x.header.ancestorIds = [y.header.snapshotId];
    y.header.ancestorIds = [x.header.snapshotId];
    expect(assess([x, y], null).verdict).toMatchObject({
      kind: "choose",
      heads: [{}, {}],
    });
  });
});

describe("祖先と片付け", () => {
  it("祖先は新しい順に 512 件まで、親は両方とも残す", () => {
    let long: SyncBase = copy().header;
    for (let index = 0; index < 600; index += 1)
      long = { ...nextLineage([long]), snapshotId: randomUUID() };
    const branch = copy([copy().header]).header;
    const next = nextLineage([long, branch]);
    expect(next.ancestorIds).toHaveLength(512);
    expect(new Set(next.ancestorIds).size).toBe(512);
    expect(next.parentIds).toEqual([long.snapshotId, branch.snapshotId]);
    expect(next.ancestorIds).toEqual(
      expect.arrayContaining([...next.parentIds, ...branch.ancestorIds]),
    );
    expect(next.sequence).toBe(602);
  });

  it("続きの新しい 2 つと枝分かれを残し、それより古い物だけを消す", () => {
    const chain = [copy()];
    for (let index = 0; index < 4; index += 1)
      chain.push(copy([chain.at(-1)!.header]));
    const branch = copy([chain[1]!.header]);
    const all = [...chain, branch, other("broken", "rejected"), locked("x")];
    expect(
      prunableNames(
        chain[4]!.header,
        all.map(({ stored }) => stored),
      ),
    ).toEqual([chain[1]!.stored.name, chain[0]!.stored.name]);
  });
});

/** 2〜3 台を乱数で動かし、書いた内容がどこにも残らず消えないことを確かめる。 */
describe("乱数で並べた送受信", () => {
  interface Device {
    db: Set<number>;
    clean: Set<number>;
    base: SyncBase | null;
    settled: SyncBase[];
    backups: Set<number>[];
  }

  function random(seed: number) {
    let state = seed;
    return (limit: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % limit;
    };
  }

  const same = (a: Set<number>, b: Set<number>) =>
    a.size === b.size && [...a].every((edit) => b.has(edit));

  const seen = { incoming: 0, choose: 0, pruned: 0 };

  function simulate(seed: number) {
    const pick = random(seed * 7919);
    const devices: Device[] = Array.from({ length: 2 + (seed % 2) }, () => ({
      db: new Set(),
      clean: new Set(),
      base: null,
      settled: [],
      backups: [],
    }));
    let store: StoredCopy[] = [];
    const contents = new Map<string, Set<number>>();
    /** 作者が選ばなかった側の内容。続きの写しに入っていなくてよい。 */
    const declined = new Set<number>();
    let edits = 0;

    for (let step = 0; step < 120; step += 1) {
      const kept = new Set<number>();
      for (const { name } of store)
        for (const edit of contents.get(name)!) kept.add(edit);
      for (const { db, backups } of devices)
        for (const source of [db, ...backups])
          for (const edit of source) kept.add(edit);
      expect(kept.size).toBe(edits);

      const device = devices[pick(devices.length)]!;
      const action = pick(3);
      const written = !same(device.db, device.clean);
      if (action === 0) {
        device.db.add((edits += 1));
        continue;
      }
      const { verdict } = assessStorage({
        stored: store,
        base: device.base,
        settled: device.settled,
        written,
      });
      const receive = (header: SyncHeader) => {
        device.backups.push(device.db);
        device.db = new Set(contents.get(header.snapshotId));
        device.clean = new Set(device.db);
        device.base = header;
      };
      if (action === 1) {
        if (verdict.kind === "incoming") {
          seen.incoming += 1;
          const next = contents.get(verdict.head.header.snapshotId)!;
          for (const edit of device.db)
            expect(next.has(edit) || declined.has(edit)).toBe(true);
          receive(verdict.head.header);
          device.settled = [];
        } else if (verdict.kind === "choose" && pick(3) > 0) {
          seen.choose += 1;
          const heads = verdict.heads.map(({ header }) => header);
          const before = device.base ? [device.base, ...device.settled] : [];
          const taken = pick(2) === 0 ? heads[pick(heads.length)]! : null;
          for (const edit of device.db) if (taken) declined.add(edit);
          for (const head of heads) {
            if (head === taken) continue;
            const lost = contents.get(head.snapshotId)!;
            device.backups.push(lost);
            for (const edit of lost) declined.add(edit);
          }
          if (taken) receive(taken);
          device.settled = [...before, ...heads].filter(
            ({ snapshotId }) =>
              snapshotId !== device.base?.snapshotId &&
              !device.base?.ancestorIds.includes(snapshotId),
          );
        }
        continue;
      }
      // 送る直前に見つけた別の写しは、枝分かれとして置く。
      if (!written && device.settled.length === 0 && device.base) continue;
      const parents = device.base
        ? [device.base, ...device.settled]
        : device.settled;
      const sent = copy(parents);
      contents.set(sent.header.snapshotId, new Set(device.db));
      store.push(sent.stored);
      device.base = sent.header;
      device.settled = [];
      device.clean = new Set(device.db);
      const pruned = new Set(prunableNames(sent.header, store));
      seen.pruned += pruned.size;
      store = store.filter(({ name }) => !pruned.has(name));
    }
  }

  it("どの並びでも、書いた内容がどこかに残る", () => {
    for (let seed = 1; seed <= 300; seed += 1) simulate(seed);
    expect(Math.min(seen.incoming, seen.choose, seen.pruned)).toBeGreaterThan(
      100,
    );
  });
});
