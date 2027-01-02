import { unzipSync } from "fflate";
import {
  importFileLimitViolation,
  importFolderLimitViolation,
  importPathDepthViolation,
  MAX_IMPORT_FOLDER_BYTES,
  MAX_IMPORT_FOLDER_FILES,
  MAX_IMPORT_TEXT_BYTES,
  type ImportLimitContext,
  type ImportLimitViolation,
} from "../importFileLimits";
import { zipBombGuard } from "../zipGuard";
import { htmlToLines } from "./htmlToLines";
import type {
  AiImportEncoding,
  AiImportFile,
  AiImportFormat,
  AiImportSkippedFile,
  AiImportSource,
} from "./aiImportTypes";

const FORMATS: Readonly<Record<string, AiImportFormat>> = {
  txt: "text",
  text: "text",
  md: "markdown",
  markdown: "markdown",
  html: "html",
  htm: "html",
  json: "json",
  csv: "table",
  tsv: "table",
};

export const AI_IMPORT_ACCEPT = [
  ".zip",
  ...Object.keys(FORMATS).map((extension) => `.${extension}`),
].join(",");

export class AiImportLimitError extends Error {
  override readonly name = "AiImportLimitError";
  constructor(
    readonly violation: ImportLimitViolation,
    readonly context: ImportLimitContext,
  ) {
    super(`AI import input limit: ${violation}`);
  }
}

interface RawFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

function extensionOf(path: string): string {
  return /\.([^./\\]+)$/u.exec(path)?.[1]?.toLowerCase() ?? "";
}

/** OS bookkeeping files are not the author's material; they are not listed. */
function isSystemFile(path: string): boolean {
  return path
    .split("/")
    .some(
      (part) => part === "__MACOSX" || (part.startsWith(".") && part !== "."),
    );
}

/** Read a zip, a folder, or individual files. Nothing is sent anywhere. */
export async function readAiImportSource(
  input: readonly File[],
): Promise<AiImportSource> {
  const archive = input.length === 1 && extensionOf(input[0]!.name) === "zip";
  return archive ? readArchive(input[0]!) : readFiles(input);
}

async function readArchive(file: File): Promise<AiImportSource> {
  const violation = importFileLimitViolation(file, "archive");
  if (violation) throw new AiImportLimitError(violation, "archive");
  const skipped: AiImportSkippedFile[] = [];
  const supported = (name: string): boolean =>
    !name.endsWith("/") && !isSystemFile(name) && extensionOf(name) in FORMATS;
  const guard = zipBombGuard(supported);
  const entries = unzipSync(new Uint8Array(await file.arrayBuffer()), {
    filter: (entry) => {
      if (!entry.name.endsWith("/") && !isSystemFile(entry.name)) {
        if (!supported(entry.name)) {
          skipped.push({ path: entry.name, reason: "unsupported" });
        } else if (entry.originalSize > MAX_IMPORT_TEXT_BYTES) {
          skipped.push({ path: entry.name, reason: "too-large" });
          return false;
        }
      }
      return guard(entry);
    },
  });
  const raw = Object.entries(entries).map(([name, bytes]) => ({
    path: archivePath(name),
    bytes,
  }));
  for (const [index, file] of skipped.entries()) {
    skipped[index] = { ...file, path: archivePath(file.path) };
  }
  assertTotals(raw);
  return buildSource(raw, skipped, file.name.replace(/\.zip$/iu, ""));
}

/**
 * Zips made on Japanese Windows store Shift_JIS names without the UTF-8 flag,
 * which fflate returns as one Latin-1 character per byte.
 */
function archivePath(name: string): string {
  const path = name
    .replace(/\\/gu, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
  if (!/[\x80-\xff]/u.test(path) || /[^\0-\xff]/u.test(path)) return path;
  const bytes = Uint8Array.from(path, (char) => char.charCodeAt(0));
  return decodeText(bytes)?.text ?? path;
}

async function readFiles(input: readonly File[]): Promise<AiImportSource> {
  const violation = importFolderLimitViolation(input);
  if (violation) throw new AiImportLimitError(violation, "folder");
  const skipped: AiImportSkippedFile[] = [];
  const raw: RawFile[] = [];
  for (const file of input) {
    const path = file.webkitRelativePath || file.name;
    if (isSystemFile(path)) continue;
    if (!(extensionOf(path) in FORMATS)) {
      skipped.push({
        path,
        reason: extensionOf(path) === "zip" ? "zip-with-others" : "unsupported",
      });
    } else if (file.size > MAX_IMPORT_TEXT_BYTES) {
      skipped.push({ path, reason: "too-large" });
    } else {
      raw.push({ path, bytes: new Uint8Array(await file.arrayBuffer()) });
    }
  }
  return buildSource(raw, skipped, "");
}

function assertTotals(raw: readonly RawFile[]): void {
  if (raw.length > MAX_IMPORT_FOLDER_FILES) {
    throw new AiImportLimitError("too-many-files", "folder");
  }
  let total = 0;
  for (const { path, bytes } of raw) {
    const depth = importPathDepthViolation(path);
    if (depth) throw new AiImportLimitError(depth, "folder");
    total += bytes.length;
  }
  if (total > MAX_IMPORT_FOLDER_BYTES) {
    throw new AiImportLimitError("folder-too-large", "folder");
  }
}

function buildSource(
  raw: readonly RawFile[],
  skipped: AiImportSkippedFile[],
  archiveTitle: string,
): AiImportSource {
  const root = commonRoot(raw.map(({ path }) => path));
  const decoded: Omit<AiImportFile, "key">[] = [];
  for (const { path, bytes } of raw) {
    const text = decodeText(bytes);
    if (!text) {
      skipped.push({ path, reason: "unreadable" });
      continue;
    }
    const format = FORMATS[extensionOf(path)]!;
    const lines = toLines(text.text, format);
    if (lines.every((line) => line.trim() === "")) {
      skipped.push({ path, reason: "empty" });
      continue;
    }
    decoded.push({
      path: root ? path.slice(root.length + 1) : path,
      format,
      encoding: text.encoding,
      lines,
      charCount: lines.reduce((sum, line) => sum + line.length, 0),
    });
  }
  decoded.sort((left, right) => comparePaths(left.path, right.path));
  const single = decoded.length === 1 ? fileStem(decoded[0]!.path) : "";
  return {
    suggestedTitle: root || archiveTitle || single,
    files: decoded.map((file, index) => ({
      ...file,
      key: `F${String(index + 1).padStart(4, "0")}`,
    })),
    skipped,
  };
}

/** The single top folder every file sits in, or "". */
function commonRoot(paths: readonly string[]): string {
  const first = paths[0]?.split("/") ?? [];
  if (first.length < 2) return "";
  const root = first[0]!;
  return paths.every((path) => path.startsWith(`${root}/`)) ? root : "";
}

export function fileStem(path: string): string {
  const name = path.split("/").at(-1) ?? path;
  return name.replace(/\.[^.]+$/u, "") || name;
}

const KANA = /[\u3041-\u30fa]/u;

/**
 * Curly quotes and accents of a Western file also decode as Shift_JIS, as
 * kanji stuck to an ASCII letter (`It痴 late`). Japanese has kana, or kanji
 * beside digits, punctuation and line ends (`第1話.txt`).
 */
function readsAsJapanese(text: string): boolean {
  if (KANA.test(text)) return true;
  const runs = [...text.matchAll(/\P{ASCII}+/gu)];
  const isLetter = (char: string | undefined): boolean =>
    /[a-z]/iu.test(char ?? "");
  const attached = runs.filter(
    ({ 0: run, index }) =>
      isLetter(text[index - 1]) || isLetter(text[index + run.length]),
  );
  return attached.length * 2 < runs.length || runs.length === 0;
}

/** Bytes Windows-1252 leaves undefined decode to C1 control characters. */
function isWesternText(bytes: Uint8Array, text: string): boolean {
  const high = bytes.reduce((count, byte) => count + (byte > 0x7f ? 1 : 0), 0);
  return high * 5 < bytes.length * 2 && !/[\u0080-\u009f]/u.test(text);
}

/**
 * BOM first, then strict UTF-8, Shift_JIS, and Windows-1252. The last two are
 * guesses: Windows-1252 wins only when the Shift_JIS reading looks wrong and its
 * own looks right, and the confirm step shows a line of the result.
 */
export function decodeText(
  bytes: Uint8Array,
): { text: string; encoding: AiImportEncoding } | null {
  const attempts: [string, AiImportEncoding][] =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? [["utf-16le", "utf-16"]]
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? [["utf-16be", "utf-16"]]
        : [
            ["utf-8", "utf-8"],
            ["shift_jis", "shift_jis"],
            ["windows-1252", "windows-1252"],
          ];
  let doubtful: { text: string; encoding: AiImportEncoding } | null = null;
  for (const [label, encoding] of attempts) {
    try {
      const text = new TextDecoder(label, { fatal: true }).decode(bytes);
      // NUL never occurs in prose: this is a binary file with a text extension.
      if (text.includes("\0")) continue;
      if (encoding === "shift_jis" && !readsAsJapanese(text)) {
        doubtful = { text, encoding };
        continue;
      }
      if (encoding === "windows-1252" && !isWesternText(bytes, text)) continue;
      return { text, encoding };
    } catch {
      // Try the next encoding.
    }
  }
  return doubtful;
}

function toLines(text: string, format: AiImportFormat): string[] {
  let normalized = text.replace(/\r\n?/gu, "\n");
  if (format === "html") return htmlToLines(normalized);
  if (format === "json") {
    normalized = layOutJson(normalized);
  }
  const lines = normalized.split("\n");
  while (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * One-line JSON cannot be addressed by line. Break it between tokens only:
 * parsing and printing it again would change numbers and repeated keys.
 */
function layOutJson(text: string): string {
  if (text.trim().includes("\n")) return text;
  try {
    JSON.parse(text);
  } catch {
    return text;
  }
  let depth = 0;
  const newline = (): string => `\n${"  ".repeat(depth)}`;
  return text.replace(
    /"[^"\\]*(?:\\.[^"\\]*)*"|[{[]\s*[}\]]|[{[]\s*|\s*[}\]]|,\s*/gu,
    (token) => {
      const mark = token.trim();
      if (mark.startsWith('"') || /^[{[]\s*[}\]]$/u.test(mark)) return token;
      if (mark === ",") return `,${newline()}`;
      if (mark === "{" || mark === "[") {
        depth += 1;
        return `${mark}${newline()}`;
      }
      depth -= 1;
      return `${newline()}${mark}`;
    },
  );
}

const KANJI_DIGITS = "〇一二三四五六七八九";

function kanjiToNumber(value: string): number {
  if (!/[十百千]/u.test(value)) {
    return Number([...value].map((c) => KANJI_DIGITS.indexOf(c)).join(""));
  }
  let total = 0;
  let digit = 0;
  for (const char of value) {
    const unit = { 十: 10, 百: 100, 千: 1000 }[char];
    if (unit) {
      total += (digit || 1) * unit;
      digit = 0;
    } else {
      digit = KANJI_DIGITS.indexOf(char);
    }
  }
  return total + digit;
}

export function kanjiNumbersToDigits(text: string): string {
  return text.replace(
    /第([〇一二三四五六七八九十百千]+)/gu,
    (_, digits: string) => `第${kanjiToNumber(digits)}`,
  );
}

const collator = new Intl.Collator("ja", { numeric: true });

/** Natural order, so 第2話 < 第10話 and 第二章 < 第十章. */
function comparePaths(left: string, right: string): number {
  const a = left.split("/");
  const b = right.split("/");
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const order = collator.compare(
      kanjiNumbersToDigits(a[index]!),
      kanjiNumbersToDigits(b[index]!),
    );
    if (order !== 0) return order;
  }
  return a.length - b.length;
}
