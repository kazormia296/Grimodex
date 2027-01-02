/**
 * クラウド同期の写し（`.gdxsync`）の形式と暗号（ADR 017 §3）。
 *
 * 置き場もファイルも知らない。呼び出し側は、復号した内容を作業フォルダへ書き、
 * {@link decryptSyncBody} が最後まで終わるまで SQLite で開かない。
 *
 * エラーには固定の code だけを入れ、鍵・合言葉・見出しの値を入れない。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";

export const SYNC_FORMAT_VERSION = 1;
export const MAX_ANCESTORS = 512;
export const MIN_PASSPHRASE_LENGTH = 12;

const MAX_PARENTS = 32;
const MAX_PASSPHRASE_LENGTH = 1024;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_PLAIN_BYTES = 64 * 1024 ** 3;
const CHUNK_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const MAC_BYTES = 32;
const MAGIC = Buffer.from("GDXSYNC\n", "latin1");
const PREAMBLE_BYTES = MAGIC.length + 4;

/** 見出しを読むのに、先頭からこの長さまで読めば足りる。 */
export const MAX_SYNC_PREFIX_BYTES =
  PREAMBLE_BYTES + MAX_HEADER_BYTES + MAC_BYTES;

const SCRYPT = { name: "scrypt", N: 2 ** 17, r: 8, p: 1 } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX_16 = /^[0-9a-f]{32}$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export type SyncErrorCode =
  | "SYNC_PASSPHRASE_TOO_SHORT"
  | "SYNC_PASSPHRASE_TOO_LONG"
  | "SYNC_SALT_INVALID"
  | "SYNC_KEY_INVALID"
  | "SYNC_HEADER_INVALID"
  | "SYNC_HEADER_KEY_MISMATCH"
  | "SYNC_SOURCE_CHANGED"
  | "SYNC_BODY_INVALID";

export class SyncFormatError extends Error {
  constructor(readonly code: SyncErrorCode) {
    super(code);
    this.name = "SyncFormatError";
  }
}

export interface SyncKdf {
  name: "scrypt";
  N: number;
  r: number;
  p: number;
  /** 16 バイトの 16 進。合言葉を決めた時に 1 回だけ作る。 */
  salt: string;
}

/** 合言葉から作った鍵。端末に覚えさせるのは `salt` と `master` だけでよい。 */
export interface SyncKey {
  /** どの合言葉の鍵かを示す値。見出しにそのまま載る。 */
  readonly keyId: string;
  readonly salt: string;
  readonly master: Buffer;
}

export interface SyncHeader {
  formatVersion: number;
  workspaceId: string;
  snapshotId: string;
  parentIds: string[];
  /** 親を含む祖先。新しい順に最大 {@link MAX_ANCESTORS} 件。 */
  ancestorIds: string[];
  /** 以下 4 つは表示に使い、続きかどうかの判定には使わない。 */
  sequence: number;
  deviceId: string;
  deviceName: string;
  createdAt: string;
  schemaVersion: number;
  appVersion: string;
  kdf: SyncKdf;
  keyId: string;
  plainSha256: string;
  plainSize: number;
  bodySize: number;
}

/** 形式が決める値を除いた、写しを作る側が渡す値。 */
export type SyncHeaderInput = Omit<
  SyncHeader,
  "formatVersion" | "kdf" | "keyId" | "bodySize"
>;

/** 認証が済んだ見出しと、本体の認証に使う元のバイト列。 */
export interface SealedSyncHeader {
  readonly header: SyncHeader;
  /** 目印から認証コードまで。ファイルの先頭にそのまま書く。 */
  readonly prefix: Buffer;
}

export type SyncHeaderResult =
  | { status: "readable"; sealed: SealedSyncHeader }
  /** 認証は合うが、形式か schema がこの端末より新しい。 */
  | { status: "newer" }
  /** 持っている鍵ではない。`salt` と合言葉から鍵を作って読み直す。 */
  | { status: "other-passphrase"; keyId: string; salt: string }
  | { status: "other-workspace" }
  /** 壊れている、途中で切れている、または認証が合わない。 */
  | { status: "rejected" };

function derive(
  master: Buffer,
  info: string,
  length: number,
  salt = "",
): Buffer {
  return Buffer.from(
    hkdfSync("sha256", master, salt, `grimodex-sync:v1:${info}`, length),
  );
}

function sha256(...parts: Uint8Array[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

/** 覚えていた元の鍵を、使える形に戻す。 */
export function syncKeyFromMaster(master: Uint8Array, salt: string): SyncKey {
  if (master.length !== 32) throw new SyncFormatError("SYNC_KEY_INVALID");
  if (!HEX_16.test(salt)) throw new SyncFormatError("SYNC_SALT_INVALID");
  const copy = Buffer.from(master);
  return {
    keyId: derive(copy, "key-id", 16).toString("hex"),
    salt,
    master: copy,
  };
}

/**
 * 合言葉から鍵を作る。置き場に写しがある時は、その見出しの `salt` を渡す。
 * 省くと新しい塩を作る。
 */
export async function deriveSyncKey(
  passphrase: string,
  salt: string = randomBytes(16).toString("hex"),
): Promise<SyncKey> {
  if (!HEX_16.test(salt)) throw new SyncFormatError("SYNC_SALT_INVALID");
  if (passphrase.length > MAX_PASSPHRASE_LENGTH)
    throw new SyncFormatError("SYNC_PASSPHRASE_TOO_LONG");
  const normalized = passphrase.normalize("NFKC");
  if ([...normalized].length < MIN_PASSPHRASE_LENGTH)
    throw new SyncFormatError("SYNC_PASSPHRASE_TOO_SHORT");
  const { N, r, p } = SCRYPT;
  const master = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      normalized,
      Buffer.from(salt, "hex"),
      32,
      { N, r, p, maxmem: 256 * N * r },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
  return syncKeyFromMaster(master, salt);
}

function bodySizeOf(plainSize: number): number {
  return plainSize + Math.ceil(plainSize / CHUNK_BYTES) * TAG_BYTES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown, min: number, max: number): value is number {
  return (
    Number.isSafeInteger(value) && min <= Number(value) && Number(value) <= max
  );
}

/** 画面に出す短い文字列。改行や書字方向の制御で表示を偽れないようにする。 */
function isLabel(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  );
}

function isIdList(value: unknown, max: number): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((id) => typeof id === "string" && UUID.test(id)) &&
    new Set(value).size === value.length
  );
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const actual = Object.keys(value);
  return (
    actual.length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function isAcceptedKdf(value: unknown): value is SyncKdf {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["name", "N", "r", "p", "salt"]) &&
    value.name === SCRYPT.name &&
    value.N === SCRYPT.N &&
    value.r === SCRYPT.r &&
    value.p === SCRYPT.p &&
    typeof value.salt === "string" &&
    HEX_16.test(value.salt)
  );
}

const HEADER_KEYS = [
  "formatVersion",
  "workspaceId",
  "snapshotId",
  "parentIds",
  "ancestorIds",
  "sequence",
  "deviceId",
  "deviceName",
  "createdAt",
  "schemaVersion",
  "appVersion",
  "kdf",
  "keyId",
  "plainSha256",
  "plainSize",
  "bodySize",
] as const satisfies readonly (keyof SyncHeader)[];

function isHeaderV1(value: Record<string, unknown>): boolean {
  const { parentIds, ancestorIds, snapshotId, createdAt, plainSize } = value;
  return (
    hasExactKeys(value, HEADER_KEYS) &&
    value.formatVersion === SYNC_FORMAT_VERSION &&
    isLabel(value.workspaceId, 256) &&
    typeof snapshotId === "string" &&
    UUID.test(snapshotId) &&
    isIdList(parentIds, MAX_PARENTS) &&
    isIdList(ancestorIds, MAX_ANCESTORS) &&
    parentIds.every((id) => ancestorIds.includes(id)) &&
    parentIds.length > 0 === ancestorIds.length > 0 &&
    !ancestorIds.includes(snapshotId) &&
    isInteger(value.sequence, 1, Number.MAX_SAFE_INTEGER) &&
    typeof value.deviceId === "string" &&
    UUID.test(value.deviceId) &&
    isLabel(value.deviceName, 64) &&
    typeof createdAt === "string" &&
    ISO_TIME.test(createdAt) &&
    !Number.isNaN(Date.parse(createdAt)) &&
    isInteger(value.schemaVersion, 1, 0x7fffffff) &&
    isLabel(value.appVersion, 64) &&
    isAcceptedKdf(value.kdf) &&
    typeof value.keyId === "string" &&
    HEX_16.test(value.keyId) &&
    typeof value.plainSha256 === "string" &&
    HEX_32.test(value.plainSha256) &&
    isInteger(plainSize, 1, MAX_PLAIN_BYTES) &&
    value.bodySize === bodySizeOf(plainSize)
  );
}

function headerMac(key: SyncKey, signed: Uint8Array): Buffer {
  return createHmac("sha256", derive(key.master, "header-auth", 32))
    .update(signed)
    .digest();
}

/** 見出しを作って認証する。`plainSha256` と `plainSize` は先に数えておく。 */
export function sealSyncHeader(
  input: SyncHeaderInput,
  key: SyncKey,
): SealedSyncHeader {
  const header: SyncHeader = {
    formatVersion: SYNC_FORMAT_VERSION,
    workspaceId: input.workspaceId,
    snapshotId: input.snapshotId,
    parentIds: [...input.parentIds],
    ancestorIds: [...input.ancestorIds],
    sequence: input.sequence,
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    createdAt: input.createdAt,
    schemaVersion: input.schemaVersion,
    appVersion: input.appVersion,
    kdf: { ...SCRYPT, salt: key.salt },
    keyId: key.keyId,
    plainSha256: input.plainSha256,
    plainSize: input.plainSize,
    bodySize: bodySizeOf(input.plainSize),
  };
  const json = Buffer.from(JSON.stringify(header), "utf8");
  if (!isHeaderV1({ ...header }) || json.length > MAX_HEADER_BYTES)
    throw new SyncFormatError("SYNC_HEADER_INVALID");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  const signed = Buffer.concat([MAGIC, length, json]);
  return { header, prefix: Buffer.concat([signed, headerMac(key, signed)]) };
}

/**
 * ファイルの先頭から見出しを読み、認証する。本体は読まない。
 *
 * `formatVersion`・`workspaceId`・`kdf`・`keyId` の名前と、目印・長さ・認証コードの
 * 並びは、以後の版でも変えない。変えると、新しい版の写しだと分からなくなる。
 */
export function readSyncHeader(
  fileStart: Uint8Array,
  fileSize: number,
  expected: {
    workspaceId: string;
    schemaVersion: number;
    keys: readonly SyncKey[];
  },
): SyncHeaderResult {
  const rejected = { status: "rejected" } as const;
  const bytes = Buffer.from(
    fileStart.buffer,
    fileStart.byteOffset,
    fileStart.byteLength,
  );
  if (
    bytes.length < PREAMBLE_BYTES ||
    !bytes.subarray(0, MAGIC.length).equals(MAGIC)
  )
    return rejected;
  const jsonLength = bytes.readUInt32BE(MAGIC.length);
  const signedLength = PREAMBLE_BYTES + jsonLength;
  const prefixLength = signedLength + MAC_BYTES;
  if (jsonLength > MAX_HEADER_BYTES || bytes.length < prefixLength)
    return rejected;

  const signed = bytes.subarray(0, signedLength);
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        signed.subarray(PREAMBLE_BYTES),
      ),
    );
  } catch {
    return rejected;
  }
  // ここから認証が済むまでの値は、どの鍵で確かめるかを選ぶためだけに使う。
  if (!isRecord(parsed) || typeof parsed.workspaceId !== "string")
    return rejected;
  if (parsed.workspaceId !== expected.workspaceId)
    return { status: "other-workspace" };
  const { kdf, keyId } = parsed;
  if (!isAcceptedKdf(kdf) || typeof keyId !== "string" || !HEX_16.test(keyId))
    return rejected;
  const key = expected.keys.find(
    (candidate) => candidate.keyId === keyId && candidate.salt === kdf.salt,
  );
  if (!key) return { status: "other-passphrase", keyId, salt: kdf.salt };
  const mac = bytes.subarray(signedLength, prefixLength);
  if (!timingSafeEqual(headerMac(key, signed), mac)) return rejected;

  if (isInteger(parsed.formatVersion, SYNC_FORMAT_VERSION + 1, 0x7fffffff))
    return { status: "newer" };
  if (!isHeaderV1(parsed)) return rejected;
  const header = parsed as unknown as SyncHeader;
  if (fileSize !== prefixLength + header.bodySize) return rejected;
  if (header.schemaVersion > expected.schemaVersion) return { status: "newer" };
  return {
    status: "readable",
    sealed: {
      header,
      prefix: Buffer.from(bytes.subarray(0, prefixLength)),
    },
  };
}

/** 届いた塊を、決まった大きさに切り直す。最後だけ短い。 */
async function* rechunk(
  source: AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<Buffer> {
  let parts: Uint8Array[] = [];
  let held = 0;
  for await (const piece of source) {
    for (let offset = 0; offset < piece.length; ) {
      const part = piece.subarray(offset, offset + size - held);
      parts.push(part);
      held += part.length;
      offset += part.length;
      if (held === size) {
        yield Buffer.concat(parts, held);
        parts = [];
        held = 0;
      }
    }
  }
  if (held > 0) yield Buffer.concat(parts, held);
}

/** 区切りごとの鍵以外の値。見出し全体・番号・最後かどうかを認証に含める。 */
function bodyContext(sealed: SealedSyncHeader, key: SyncKey) {
  const { header, prefix } = sealed;
  if (header.keyId !== key.keyId || header.kdf.salt !== key.salt)
    throw new SyncFormatError("SYNC_HEADER_KEY_MISMATCH");
  const headerDigest = sha256(prefix);
  return {
    // 鍵を見出し全体から作るので、番号だけの nonce が同じ鍵で重なるのは、
    // 中身のハッシュまで同じ写しの時だけになる。
    bodyKey: derive(
      key.master,
      `body:${headerDigest.toString("hex")}`,
      32,
      header.snapshotId,
    ),
    chunks: Math.ceil(header.plainSize / CHUNK_BYTES),
    at(index: number, last: boolean) {
      const nonce = Buffer.alloc(12);
      nonce.writeUInt32BE(index, 7);
      nonce[11] = last ? 1 : 0;
      return { nonce, aad: Buffer.concat([headerDigest, nonce]) };
    },
  };
}

/**
 * 本体を暗号化する。`prefix` の後ろに続けて書く。元の大きさとハッシュが見出しと
 * 違えば失敗するので、途中まで書いた物は捨てる。
 */
export async function* encryptSyncBody(
  plain: AsyncIterable<Uint8Array>,
  sealed: SealedSyncHeader,
  key: SyncKey,
): AsyncGenerator<Buffer> {
  const { bodyKey, chunks, at } = bodyContext(sealed, key);
  const { plainSize, plainSha256 } = sealed.header;
  const hash = createHash("sha256");
  let size = 0;
  let index = 0;
  for await (const chunk of rechunk(plain, CHUNK_BYTES)) {
    size += chunk.length;
    if (size > plainSize) throw new SyncFormatError("SYNC_SOURCE_CHANGED");
    hash.update(chunk);
    const { nonce, aad } = at(index, index === chunks - 1);
    const cipher = createCipheriv("aes-256-gcm", bodyKey, nonce, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(aad);
    yield Buffer.concat([
      cipher.update(chunk),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    index += 1;
  }
  if (size !== plainSize || hash.digest("hex") !== plainSha256)
    throw new SyncFormatError("SYNC_SOURCE_CHANGED");
}

/**
 * 本体を復号する。認証が済んだ区切りから順に返すが、全体が正しいと分かるのは
 * 最後まで終わった時だけである。途中で失敗したら、書いた物を捨てる。
 */
export async function* decryptSyncBody(
  body: AsyncIterable<Uint8Array>,
  sealed: SealedSyncHeader,
  key: SyncKey,
): AsyncGenerator<Buffer> {
  const { bodyKey, chunks, at } = bodyContext(sealed, key);
  const invalid = () => new SyncFormatError("SYNC_BODY_INVALID");
  const hash = createHash("sha256");
  let size = 0;
  let index = 0;
  for await (const chunk of rechunk(body, CHUNK_BYTES + TAG_BYTES)) {
    if (index >= chunks || chunk.length <= TAG_BYTES) throw invalid();
    const { nonce, aad } = at(index, index === chunks - 1);
    const split = chunk.length - TAG_BYTES;
    const decipher = createDecipheriv("aes-256-gcm", bodyKey, nonce, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(chunk.subarray(split));
    let plain: Buffer;
    try {
      plain = Buffer.concat([
        decipher.update(chunk.subarray(0, split)),
        decipher.final(),
      ]);
    } catch {
      throw invalid();
    }
    size += plain.length;
    hash.update(plain);
    yield plain;
    index += 1;
  }
  const { plainSize, plainSha256 } = sealed.header;
  if (
    index !== chunks ||
    size !== plainSize ||
    hash.digest("hex") !== plainSha256
  )
    throw invalid();
}

/** 置き場でのファイル名。見分けやすくするだけで、判定には使わない。 */
export function syncFileName(
  header: Pick<SyncHeader, "workspaceId" | "snapshotId">,
): string {
  const workspace =
    header.workspaceId.replace(/[^0-9A-Za-z]/g, "").slice(0, 8) || "workspace";
  return `grimodex-sync-${workspace}-${header.snapshotId.slice(0, 8)}.gdxsync`;
}
