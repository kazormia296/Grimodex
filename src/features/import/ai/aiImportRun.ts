import type {
  ImportExtractParams,
  ImportPartitionParams,
  ImportRoleClassifyParams,
} from "@/prompts/shared/importMaterial";
import { mergeCodex } from "./aiImportCodexMerge";
import {
  buildImportTree,
  buildManuscriptItems,
  buildMixedItems,
  listScenes,
  partitionSends,
} from "./aiImportPartition";
import {
  parseExtractReply,
  parsePartitionReply,
  parseRoleReply,
  AiImportReplyError,
  type AiImportExtraction,
  type AiImportSection,
} from "./aiImportResponse";
import { buildForeshadows, buildThreads } from "./aiImportStory";
import { fileStem } from "./aiImportSource";
import type {
  AiImportCandidates,
  AiImportFile,
  AiImportRole,
  AiImportRoleChoice,
  AiImportTextCandidate,
} from "./aiImportTypes";

const SAMPLE_CHARS = 600;
const SAMPLE_BATCH_CHARS = 12_000;
const CHUNK_CHARS = 12_000;
/** A longer line is shortened in the prompt only. Its saved text is complete. */
const MAX_PROMPT_LINE_CHARS = 4_000;
const MAX_KNOWN_NAMES = 200;

export const INVALID_REPLY = "invalid-reply";
export const NOT_SENT = "not-sent";

export type AiImportReply =
  | { readonly status: "not-sent" }
  | {
      readonly status: "replied";
      readonly text: string;
      readonly model: string | null;
    };

/** The only way this module reaches the AI. Each call is one send. */
export interface AiImportSendPort {
  classify(params: ImportRoleClassifyParams): Promise<AiImportReply>;
  partition(params: ImportPartitionParams): Promise<AiImportReply>;
  extract(params: ImportExtractParams): Promise<AiImportReply>;
}

interface Chunk {
  readonly startLine: number;
  readonly lines: readonly string[];
}

type PieceWork =
  | { readonly kind: "classify"; readonly files: readonly AiImportFile[] }
  | {
      readonly kind: "partition";
      readonly file: AiImportFile;
      readonly candidates: ImportPartitionParams["candidates"];
    }
  | {
      readonly kind: "extract";
      readonly file: AiImportFile;
      readonly chunk: Chunk;
    };

export type AiImportPieceStatus = "waiting" | "sending" | "done" | "failed";

interface Piece {
  readonly work: PieceWork;
  status: AiImportPieceStatus;
  error?: string;
}

export interface AiImportFailedPiece {
  readonly kind: PieceWork["kind"];
  readonly path: string;
  readonly error: string;
}

export interface AiImportRunSnapshot {
  readonly state: "running" | "finished" | "cancelled";
  readonly done: number;
  readonly total: number;
  /** What is being sent now. */
  readonly current: string;
  readonly failed: readonly AiImportFailedPiece[];
}

export interface AiImportRunResult extends AiImportCandidates {
  readonly roles: ReadonlyMap<string, AiImportRole>;
  /** Files the author, not the AI, chose not to analyse. */
  readonly authorIgnored: ReadonlySet<string>;
  /** Characters of each non-manuscript file that no candidate copies. */
  readonly uncoveredChars: ReadonlyMap<string, number>;
  readonly model: string | null;
}

function promptLines(lines: readonly string[]): string[] {
  return lines.map((line) =>
    line.length > MAX_PROMPT_LINE_CHARS
      ? `${line.slice(0, MAX_PROMPT_LINE_CHARS)}…`
      : line,
  );
}

function splitChunks(lines: readonly string[]): Chunk[] {
  const chunks: Chunk[] = [];
  let start = 0;
  let size = 0;
  lines.forEach((line, index) => {
    const length = Math.min(line.length, MAX_PROMPT_LINE_CHARS) + 1;
    if (size + length > CHUNK_CHARS && index > start) {
      // Prefer a blank line, so a paragraph or an entry is not cut in two.
      let cut = index;
      for (let at = index; at > start + (index - start) * 0.7; at -= 1) {
        if (!lines[at - 1]!.trim()) {
          cut = at;
          break;
        }
      }
      chunks.push({ startLine: start + 1, lines: lines.slice(start, cut) });
      size = lines
        .slice(cut, index)
        .reduce((sum, rest) => sum + rest.length + 1, 0);
      start = cut;
    }
    size += length;
  });
  chunks.push({ startLine: start + 1, lines: lines.slice(start) });
  return chunks.filter(({ lines: rows }) => rows.some((row) => row.trim()));
}

function sample(file: AiImportFile): { head: string; tail: string } {
  const text = promptLines(file.lines).join("\n");
  return text.length <= SAMPLE_CHARS * 2
    ? { head: text, tail: "" }
    : { head: text.slice(0, SAMPLE_CHARS), tail: text.slice(-SAMPLE_CHARS) };
}

function classifyBatches(files: readonly AiImportFile[]): AiImportFile[][] {
  const batches: AiImportFile[][] = [];
  let size = Infinity;
  for (const file of files) {
    const { head, tail } = sample(file);
    const length = head.length + tail.length + file.path.length;
    if (size + length > SAMPLE_BATCH_CHARS) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1)!.push(file);
    size += length;
  }
  return batches;
}

/**
 * The most sends the chosen files can need, before any is made. Retries the
 * author asks for later are not included.
 */
export function estimateAiImportSends(
  files: readonly AiImportFile[],
  choices: ReadonlyMap<string, AiImportRoleChoice>,
): number {
  const choice = (file: AiImportFile): AiImportRoleChoice =>
    choices.get(file.key) ?? "auto";
  let sends = classifyBatches(
    files.filter((file) => choice(file) === "auto"),
  ).length;
  for (const file of files) {
    if (choice(file) === "ignore") continue;
    sends += splitChunks(file.lines).length;
    if (choice(file) === "auto" || choice(file) === "manuscript") {
      sends += partitionSends(file).length;
    }
  }
  return sends;
}

/**
 * One foreground analysis: strictly sequential sends, nothing persisted.
 * After `cancel` nothing more is sent and the reply in flight is discarded.
 */
export class AiImportRun {
  private readonly roles = new Map<string, AiImportRole>();
  private readonly sections = new Map<string, AiImportSection[]>();
  /** In file order, also when a failed chunk is answered last. */
  private readonly extractions = new Map<
    string,
    (AiImportExtraction & { readonly startLine: number })[]
  >();
  private readonly pieces: Piece[] = [];
  private current = "";
  private model: string | null = null;
  private cancelled = false;
  private active: Promise<void> | null = null;

  constructor(
    private readonly options: {
      readonly files: readonly AiImportFile[];
      readonly roles: ReadonlyMap<string, AiImportRoleChoice>;
      readonly send: AiImportSendPort;
      readonly onChange: (snapshot: AiImportRunSnapshot) => void;
    },
  ) {
    const automatic: AiImportFile[] = [];
    for (const file of options.files) {
      const choice = options.roles.get(file.key) ?? "auto";
      if (choice === "auto") automatic.push(file);
      else this.roles.set(file.key, choice);
    }
    for (const files of classifyBatches(automatic)) {
      this.pieces.push({
        work: { kind: "classify", files },
        status: "waiting",
      });
    }
    for (const file of options.files) this.planFile(file);
  }

  start(): Promise<void> {
    this.active ??= this.loop().finally(() => {
      this.active = null;
      this.changed();
    });
    return this.active;
  }

  /** Send the failed pieces again. A chunk with an unusable reply is halved. */
  retryFailed(): Promise<void> {
    if (this.active || this.cancelled) return this.active ?? Promise.resolve();
    for (const piece of this.pieces.filter(
      ({ status }) => status === "failed",
    )) {
      const halves = piece.error === INVALID_REPLY ? halve(piece.work) : null;
      piece.status = "waiting";
      piece.error = undefined;
      if (halves) {
        this.pieces.splice(
          this.pieces.indexOf(piece),
          1,
          ...halves.map((work): Piece => ({ work, status: "waiting" })),
        );
      }
    }
    return this.start();
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.changed();
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  snapshot(): AiImportRunSnapshot {
    return {
      state: this.cancelled
        ? "cancelled"
        : this.active
          ? "running"
          : "finished",
      done: this.pieces.filter(
        ({ status }) => status === "done" || status === "failed",
      ).length,
      total: this.pieces.length,
      current: this.current,
      failed: this.pieces
        .filter(({ status }) => status === "failed")
        .map(({ work, error }) => ({
          kind: work.kind,
          path:
            work.kind === "classify"
              ? work.files.map(({ path }) => path).join(", ")
              : work.file.path,
          error: error ?? "",
        })),
    };
  }

  result(untitled: (number: number) => string): AiImportRunResult {
    const tree = buildImportTree(
      this.options.files.map((file) => ({ file, items: this.itemsOf(file) })),
      untitled,
    );
    const notes: AiImportTextCandidate[] = [];
    const snippets: AiImportTextCandidate[] = [];
    const uncoveredChars = new Map<string, number>();
    const sceneRanges = listScenes(tree).map(({ range }) => range);
    for (const file of this.options.files) {
      const role = this.roles.get(file.key);
      const extractions = this.extractions.get(file.key) ?? [];
      const own = (kind: "notes" | "snippets"): AiImportTextCandidate[] =>
        extractions
          .flatMap((extraction) => extraction[kind])
          .map(({ title, startLine, endLine }) => ({
            id: crypto.randomUUID(),
            title: title || fileStem(file.path),
            range: { fileKey: file.key, startLine, endLine },
          }));
      const fileNotes = role === "manuscript" ? [] : own("notes");
      const fileSnippets = role === "manuscript" ? [] : own("snippets");
      notes.push(...fileNotes);
      snippets.push(...fileSnippets);
      if (role === "manuscript") continue;
      const covered = [
        ...extractions.flatMap(({ threads }) => threads),
        ...extractions
          .flatMap(({ threads }) => threads)
          .flatMap(({ steps }) => steps),
        ...extractions.flatMap(({ foreshadows }) => foreshadows),
        ...fileNotes.map(({ range }) => range),
        ...fileSnippets.map(({ range }) => range),
        ...sceneRanges.filter(({ fileKey }) => fileKey === file.key),
        ...extractions
          .flatMap(({ codex }) => codex)
          .flatMap(({ sources }) => sources),
      ];
      const isCovered = new Uint8Array(file.lines.length);
      for (const { startLine, endLine } of covered) {
        isCovered.fill(1, startLine - 1, endLine);
      }
      const uncovered = file.lines.reduce(
        (sum, line, index) =>
          isCovered[index] ? sum : sum + line.trim().length,
        0,
      );
      if (uncovered === 0) continue;
      uncoveredChars.set(file.key, uncovered);
      notes.push({
        id: crypto.randomUUID(),
        title: fileStem(file.path),
        range: {
          fileKey: file.key,
          startLine: 1,
          endLine: file.lines.length,
        },
        wholeFile: true,
      });
    }
    // Prose itself is left to the app's own plot and foreshadowing review.
    const found = <T>(
      pick: (extraction: AiImportExtraction) => readonly T[],
    ): { fileKey: string; entry: T }[] =>
      this.options.files
        .filter(({ key }) => this.roles.get(key) !== "manuscript")
        .flatMap(({ key }) =>
          (this.extractions.get(key) ?? [])
            .flatMap(pick)
            .map((entry) => ({ fileKey: key, entry })),
        );
    return {
      tree,
      threads: buildThreads(
        found(({ threads }) => threads),
        tree,
        this.options.files,
      ),
      foreshadows: buildForeshadows(
        found(({ foreshadows }) => foreshadows),
        tree,
        this.options.files,
      ),
      codex: mergeCodex(
        this.options.files.flatMap((file) =>
          (this.extractions.get(file.key) ?? [])
            .flatMap(({ codex }) => codex)
            .map((entry) => ({ fileKey: file.key, entry })),
        ),
        // Prose is already a scene; never copy it into an entry as well.
        (fileKey) => this.roles.get(fileKey) !== "manuscript",
      ),
      notes,
      snippets,
      roles: new Map(this.roles),
      authorIgnored: new Set(
        [...this.options.roles]
          .filter(([, role]) => role === "ignore")
          .map(([key]) => key),
      ),
      uncoveredChars,
      model: this.model,
    };
  }

  private itemsOf(file: AiImportFile) {
    const role = this.roles.get(file.key);
    if (role === "manuscript") {
      const sections = [...(this.sections.get(file.key) ?? [])].sort(
        (left, right) => left.line - right.line,
      );
      return buildManuscriptItems(file, sections);
    }
    if (role !== "mixed") return [];
    return buildMixedItems(
      file,
      (this.extractions.get(file.key) ?? []).flatMap(({ scenes }) => scenes),
    );
  }

  /** Queue a file's sends once its role is known. */
  private planFile(file: AiImportFile): void {
    const role = this.roles.get(file.key);
    if (!role || role === "ignore") return;
    if (role === "manuscript") {
      for (const candidates of partitionSends(file)) {
        this.pieces.push({
          work: { kind: "partition", file, candidates },
          status: "waiting",
        });
      }
    }
    for (const chunk of splitChunks(file.lines)) {
      this.pieces.push({
        work: { kind: "extract", file, chunk },
        status: "waiting",
      });
    }
  }

  private changed(): void {
    this.options.onChange(this.snapshot());
  }

  private async loop(): Promise<void> {
    for (;;) {
      const piece = this.pieces.find(({ status }) => status === "waiting");
      if (!piece || this.cancelled) return;
      piece.status = "sending";
      this.current = piece.work.kind === "classify" ? "" : piece.work.file.path;
      this.changed();
      try {
        const reply = await this.dispatch(piece.work);
        if (this.cancelled) return;
        if (reply.status === "not-sent") {
          // Policy, licence or authority stopped it: later sends would be
          // refused for the same reason, so stop here and keep the results.
          for (const rest of this.pieces) {
            if (rest.status === "waiting" || rest === piece) {
              rest.status = "failed";
              rest.error = NOT_SENT;
            }
          }
          return;
        }
        this.model = reply.model ?? this.model;
        this.accept(piece.work, reply.text);
        piece.status = "done";
      } catch (cause) {
        if (this.cancelled) return;
        piece.status = "failed";
        piece.error =
          cause instanceof AiImportReplyError
            ? INVALID_REPLY
            : cause instanceof Error
              ? cause.message
              : String(cause);
      }
    }
  }

  private dispatch(work: PieceWork): Promise<AiImportReply> {
    const { send } = this.options;
    if (work.kind === "classify") {
      return send.classify({
        files: work.files.map((file) => ({
          key: file.key,
          path: file.path,
          lineCount: file.lines.length,
          ...sample(file),
        })),
      });
    }
    if (work.kind === "partition") {
      return send.partition({
        path: work.file.path,
        lineCount: work.file.lines.length,
        candidates: work.candidates,
      });
    }
    const role = this.roles.get(work.file.key);
    return send.extract({
      path: work.file.path,
      role: role && role !== "ignore" ? role : "mixed",
      startLine: work.chunk.startLine,
      lines: promptLines(work.chunk.lines),
      knownNames: this.knownNames(),
    });
  }

  private knownNames(): string[] {
    const names = new Set<string>();
    for (const extractions of this.extractions.values()) {
      for (const { codex } of extractions) {
        for (const { name } of codex) names.add(name);
      }
    }
    return [...names].slice(0, MAX_KNOWN_NAMES);
  }

  private accept(work: PieceWork, text: string): void {
    if (work.kind === "classify") {
      const roles = parseRoleReply(
        text,
        work.files.map(({ key }) => key),
      );
      if (roles.size === 0) throw new AiImportReplyError("no known file");
      for (const file of work.files) {
        // A file the AI skipped is still the author's material.
        this.roles.set(file.key, roles.get(file.key) ?? "mixed");
        this.planFile(file);
      }
      return;
    }
    if (work.kind === "partition") {
      const found = parsePartitionReply(
        text,
        work.candidates.map(({ line }) => line),
      );
      append(this.sections, work.file.key, found);
      return;
    }
    const { startLine } = work.chunk;
    append(this.extractions, work.file.key, [
      { ...parseExtractReply(text, work.chunk), startLine },
    ]);
    this.extractions
      .get(work.file.key)!
      .sort((left, right) => left.startLine - right.startLine);
  }
}

function append<T>(map: Map<string, T[]>, key: string, values: T[]): void {
  map.set(key, [...(map.get(key) ?? []), ...values]);
}

/** A reply can be cut off when a chunk has too many items; ask for less. */
function halve(work: PieceWork): PieceWork[] | null {
  if (work.kind !== "extract" || work.chunk.lines.length < 2) return null;
  const { startLine, lines } = work.chunk;
  const middle = Math.ceil(lines.length / 2);
  return [
    { ...work, chunk: { startLine, lines: lines.slice(0, middle) } },
    {
      ...work,
      chunk: { startLine: startLine + middle, lines: lines.slice(middle) },
    },
  ].filter(({ chunk }) => chunk.lines.some((line) => line.trim()));
}
