import { createHash, createHmac, hkdfSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  decryptSyncBody,
  deriveSyncKey,
  encryptSyncBody,
  MAX_SYNC_PREFIX_BYTES,
  readSyncHeader,
  sealSyncHeader,
  syncFileName,
  syncKeyFromMaster,
  type SyncHeader,
  type SyncHeaderInput,
} from "./syncFormat.js";

const MIB = 1024 * 1024;
const WORKSPACE = "5b0f7a1e-3c55-4c0e-9a55-0a3c1f1d2e4b";
const SALT = "00112233445566778899aabbccddeeff";
const key = syncKeyFromMaster(Buffer.alloc(32, 7), SALT);
const otherKey = syncKeyFromMaster(Buffer.alloc(32, 8), SALT);

async function* pieces(data: Uint8Array, size = 300_001) {
  for (let offset = 0; offset < data.length; offset += size)
    yield data.subarray(offset, offset + size);
}

async function collect(source: AsyncIterable<Buffer>) {
  const parts: Buffer[] = [];
  for await (const part of source) parts.push(part);
  return Buffer.concat(parts);
}

function input(
  plain: Uint8Array,
  change: Partial<SyncHeaderInput> = {},
): SyncHeaderInput {
  return {
    workspaceId: WORKSPACE,
    snapshotId: randomUUID(),
    parentIds: [],
    ancestorIds: [],
    sequence: 1,
    deviceId: "11111111-2222-4333-8444-555555555555",
    deviceName: "書斎の端末",
    createdAt: "2027-01-02T03:04:05.678Z",
    schemaVersion: 62,
    appVersion: "2.0.10",
    plainSha256: createHash("sha256").update(plain).digest("hex"),
    plainSize: plain.length,
    ...change,
  };
}

async function seal(plain: Uint8Array, change?: Partial<SyncHeaderInput>) {
  const sealed = sealSyncHeader(input(plain, change), key);
  const body = await collect(encryptSyncBody(pieces(plain), sealed, key));
  return { sealed, body, file: Buffer.concat([sealed.prefix, body]) };
}

function read(
  file: Buffer,
  change: Partial<Parameters<typeof readSyncHeader>[2]> = {},
) {
  return readSyncHeader(file.subarray(0, MAX_SYNC_PREFIX_BYTES), file.length, {
    workspaceId: WORKSPACE,
    schemaVersion: 62,
    keys: [key],
    ...change,
  });
}

/** 鍵を持つ側が作った、形式の違う見出し。 */
function forge(header: unknown, bodyBytes = 0) {
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const signed = Buffer.concat([Buffer.from("GDXSYNC\n"), length, json]);
  const macKey = Buffer.from(
    hkdfSync("sha256", key.master, "", "grimodex-sync:v1:header-auth", 32),
  );
  const mac = createHmac("sha256", macKey).update(signed).digest();
  return Buffer.concat([signed, mac, Buffer.alloc(bodyBytes)]);
}

describe("合言葉の鍵", () => {
  it("同じ合言葉と塩からは同じ鍵を作り、表記の違いを吸収する", async () => {
    const first = await deriveSyncKey("ｶﾞﾗｽの靴と十二時の鐘の音", SALT);
    const second = await deriveSyncKey("ガラスの靴と十二時の鐘の音", SALT);
    expect(second).toEqual(first);
    expect(syncKeyFromMaster(first.master, SALT)).toEqual(first);
    const fresh = await deriveSyncKey("ガラスの靴と十二時の鐘の音");
    expect(fresh.salt).not.toBe(SALT);
    expect(fresh.keyId).not.toBe(first.keyId);
  });

  it("短い合言葉、長すぎる合言葉、不正な塩を断る", async () => {
    await expect(deriveSyncKey("十一文字の合言葉です。")).rejects.toMatchObject(
      {
        code: "SYNC_PASSPHRASE_TOO_SHORT",
      },
    );
    await expect(deriveSyncKey("あ".repeat(1025))).rejects.toMatchObject({
      code: "SYNC_PASSPHRASE_TOO_LONG",
    });
    await expect(deriveSyncKey("a".repeat(12), "00")).rejects.toMatchObject({
      code: "SYNC_SALT_INVALID",
    });
  });
});

describe("写しの往復", () => {
  it.each([1, MIB - 1, MIB, MIB + 1, 2 * MIB])(
    "%i バイトを元に戻す",
    async (size) => {
      const plain = Buffer.alloc(size, "雨が降る");
      const { file, sealed } = await seal(plain);
      const result = read(file);
      if (result.status !== "readable") throw new Error(result.status);
      expect(result.sealed).toEqual(sealed);
      const body = file.subarray(sealed.prefix.length);
      expect(body).toHaveLength(sealed.header.bodySize);
      const opened = await collect(
        decryptSyncBody(pieces(body), result.sealed, key),
      );
      expect(opened.equals(plain)).toBe(true);
    },
  );

  it("本文は暗号文に現れず、同じ内容でも写しごとに違う", async () => {
    const plain = Buffer.from("秘密の結末".repeat(100));
    const [first, second] = [await seal(plain), await seal(plain)];
    expect(first.file.includes(Buffer.from("秘密の結末"))).toBe(false);
    expect(first.body.equals(second.body)).toBe(false);
  });

  it("書いている間に元が変わった写しは完成しない", async () => {
    const plain = Buffer.alloc(MIB + 5, 1);
    const sealed = sealSyncHeader(input(plain), key);
    const changed = Buffer.from(plain);
    changed[3] = 2;
    for (const source of [
      changed,
      plain.subarray(1),
      Buffer.concat([plain, Buffer.alloc(2 * MIB)]),
    ])
      await expect(
        collect(encryptSyncBody(pieces(source), sealed, key)),
      ).rejects.toMatchObject({ code: "SYNC_SOURCE_CHANGED" });
  });

  it("ファイル名に ID の先頭以外を入れない", () => {
    const snapshotId = "abcdef01-0000-4000-8000-000000000000";
    expect(syncFileName({ workspaceId: WORKSPACE, snapshotId })).toBe(
      "grimodex-sync-5b0f7a1e-abcdef01.gdxsync",
    );
    expect(syncFileName({ workspaceId: "../作品", snapshotId })).toBe(
      "grimodex-sync-workspace-abcdef01.gdxsync",
    );
  });
});

describe("偽物と壊れた物", () => {
  const plain = Buffer.alloc(3 * MIB + 10, "x");
  const chunk = MIB + 16;

  it("見出しのどの 1 バイトを変えても読めると答えない", async () => {
    const { file, sealed } = await seal(Buffer.from("短い本文"));
    for (let index = 0; index < sealed.prefix.length; index += 1) {
      const broken = Buffer.from(file);
      broken[index] ^= 1;
      expect(read(broken).status, `byte ${index}`).not.toBe("readable");
    }
  });

  it("途中で切れた物と余分が付いた物を、見出しだけで断る", async () => {
    const { file, sealed } = await seal(plain);
    for (const broken of [
      Buffer.alloc(0),
      file.subarray(0, 11),
      file.subarray(0, sealed.prefix.length - 1),
      file.subarray(0, file.length - 1),
      Buffer.concat([file, Buffer.alloc(1)]),
    ])
      expect(read(broken)).toEqual({ status: "rejected" });
  });

  it("本体の変更、切り詰め、入れ替え、別の写しの本体を拒否する", async () => {
    const { sealed, body } = await seal(plain);
    const other = await seal(plain);
    const part = (index: number) =>
      body.subarray(index * chunk, (index + 1) * chunk);
    const flipped = Buffer.from(body);
    flipped[2 * chunk + 9] ^= 1;
    const cases: Record<string, Buffer> = {
      flipped,
      empty: Buffer.alloc(0),
      cutAtChunk: body.subarray(0, 3 * chunk),
      cutInside: body.subarray(0, body.length - 1),
      swapped: Buffer.concat([part(1), part(0), part(2), part(3)]),
      repeated: Buffer.concat([body, part(3)]),
      otherCopy: other.body,
    };
    for (const [name, broken] of Object.entries(cases))
      await expect(
        collect(decryptSyncBody(pieces(broken), sealed, key)),
        name,
      ).rejects.toMatchObject({ code: "SYNC_BODY_INVALID" });
  });

  it("別の合言葉と別のワークスペースを、読まずに見分ける", async () => {
    const { file, sealed } = await seal(Buffer.from("本文"));
    expect(read(file, { keys: [otherKey] })).toEqual({
      status: "other-passphrase",
      keyId: key.keyId,
      salt: SALT,
    });
    expect(read(file, { keys: [otherKey, key] }).status).toBe("readable");
    expect(read(file, { workspaceId: "another" })).toEqual({
      status: "other-workspace",
    });
    await expect(
      collect(decryptSyncBody(pieces(Buffer.alloc(20)), sealed, otherKey)),
    ).rejects.toMatchObject({ code: "SYNC_HEADER_KEY_MISMATCH" });
  });

  it("新しい schema と新しい形式は、認証が合う時だけ更新を求める", async () => {
    const { file, sealed } = await seal(Buffer.from("本文"), {
      schemaVersion: 63,
    });
    expect(read(file)).toEqual({ status: "newer" });
    expect(read(file, { schemaVersion: 63 }).status).toBe("readable");

    const future = forge({ ...sealed.header, formatVersion: 2, added: true });
    expect(read(future)).toEqual({ status: "newer" });
    future[future.length - 1] ^= 1;
    expect(read(future)).toEqual({ status: "rejected" });
  });

  it("鍵の作り方の値を、ファイルの言うとおりには使わない", async () => {
    const { sealed } = await seal(Buffer.from("本文"));
    for (const change of [
      { N: 2 ** 30 },
      { r: 1024 },
      { p: 2 },
      { salt: "00" },
      { name: "none" },
      { extra: 1 },
    ])
      expect(
        read(
          forge({ ...sealed.header, kdf: { ...sealed.header.kdf, ...change } }),
          { keys: [] },
        ),
        JSON.stringify(change),
      ).toEqual({ status: "rejected" });
  });

  it("認証が合っても、決まりに合わない見出しを断る", async () => {
    const { sealed } = await seal(Buffer.from("本文"));
    const { header } = sealed;
    expect(read(forge(header, header.bodySize)).status).toBe("readable");
    const ids = Array.from({ length: 513 }, () => randomUUID());
    const changes: Record<string, unknown>[] = [
      { extra: 1 },
      { formatVersion: 0 },
      { formatVersion: "2" },
      { snapshotId: "../x" },
      { parentIds: [ids[0]] },
      { ancestorIds: [ids[0]] },
      { parentIds: [ids[0]], ancestorIds: ids },
      { parentIds: [ids[0]], ancestorIds: [ids[0], ids[0]] },
      { parentIds: [ids[0]], ancestorIds: [ids[0], header.snapshotId] },
      { sequence: 0 },
      { deviceName: "端末\n偽の行" },
      { deviceName: "\u202egnp" },
      { deviceName: "" },
      { createdAt: "2027-99-02T03:04:05.678Z" },
      { plainSize: 0 },
      { plainSize: 2 ** 50 },
      { bodySize: header.bodySize + 1 },
    ];
    for (const change of changes)
      expect(
        read(forge({ ...header, ...change }, header.bodySize)),
        JSON.stringify(change).slice(0, 80),
      ).toEqual({ status: "rejected" });
    expect(read(forge([]))).toEqual({ status: "rejected" });
    expect(() =>
      sealSyncHeader(input(Buffer.from("x"), { deviceName: "a\nb" }), key),
    ).toThrow("SYNC_HEADER_INVALID");
  });

  it("長さの欄を信じて大きく読まない", () => {
    const huge = Buffer.alloc(MAX_SYNC_PREFIX_BYTES + 10);
    huge.write("GDXSYNC\n");
    huge.writeUInt32BE(0xffffffff, 8);
    expect(read(huge)).toEqual({ status: "rejected" });
  });

  it("祖先が上限まであっても見出しに収まる", () => {
    const ancestorIds = Array.from({ length: 512 }, () => randomUUID());
    const { prefix } = sealSyncHeader(
      input(Buffer.from("x"), {
        ancestorIds,
        parentIds: ancestorIds.slice(0, 2),
      }),
      key,
    );
    expect(prefix.length).toBeLessThan(MAX_SYNC_PREFIX_BYTES);
  });
});

it("固定の見本を、以後の版でも読める", async () => {
  const sample = Buffer.from(GOLDEN, "base64");
  const goldenKey = await deriveSyncKey("ガラスの靴と十二時の鐘の音", SALT);
  const result = read(sample, { keys: [goldenKey] });
  if (result.status !== "readable") throw new Error(result.status);
  const header: SyncHeader = result.sealed.header;
  expect(header.snapshotId).toBe("0a0b0c0d-0000-4000-8000-000000000001");
  const body = sample.subarray(result.sealed.prefix.length);
  const plain = await collect(
    decryptSyncBody(pieces(body), result.sealed, goldenKey),
  );
  expect(plain.toString("utf8")).toBe("雨が降る。");
});

const GOLDEN =
  "R0RYU1lOQwoAAAKIeyJmb3JtYXRWZXJzaW9uIjoxLCJ3b3Jrc3BhY2VJZCI6IjViMGY3YTFlLTNjNTUtNGMwZS05YTU1LTBhM2MxZjFkMmU0YiIsInNuYXBzaG90SWQiOiIwYTBiMGMwZC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJwYXJlbnRJZHMiOlsiMGEwYjBjMGQtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAwIl0sImFuY2VzdG9ySWRzIjpbIjBhMGIwYzBkLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAwMCJdLCJzZXF1ZW5jZSI6MiwiZGV2aWNlSWQiOiIxMTExMTExMS0yMjIyLTQzMzMtODQ0NC01NTU1NTU1NTU1NTUiLCJkZXZpY2VOYW1lIjoi5pu45paO44Gu56uv5pyrIiwiY3JlYXRlZEF0IjoiMjAyNy0wMS0wMlQwMzowNDowNS42NzhaIiwic2NoZW1hVmVyc2lvbiI6NjIsImFwcFZlcnNpb24iOiIyLjAuMTAiLCJrZGYiOnsibmFtZSI6InNjcnlwdCIsIk4iOjEzMTA3MiwiciI6OCwicCI6MSwic2FsdCI6IjAwMTEyMjMzNDQ1NTY2Nzc4ODk5YWFiYmNjZGRlZWZmIn0sImtleUlkIjoiNDU5OGQzM2NjZmZmOTZjMzJhZmYzY2VhYTY2YWQ2ODgiLCJwbGFpblNoYTI1NiI6ImQxOGVlZDZlYjA2N2M4YzU3NmM5N2M1MTFkZWVjNGZkOWNhZGJlODFmMDBmMzEzNzBjZDM1OTg4NDhjNjVjNDkiLCJwbGFpblNpemUiOjE1LCJib2R5U2l6ZSI6MzF9g7YpozixVBZ1sdpdUkoH+jQmmKO69csH7jCh1x22o0Yel+9Sg6EP1wk8QLpkGwPI/wXFnCsY1rP0wcNHgr9+";
