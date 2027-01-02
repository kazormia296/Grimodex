import { countDocRuby, parseDoc } from "@/../electron/shared/authorshipCount";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import type { MentionRole } from "@/features/codex/CodexMentionExtension";
import type { UnplacedBeat } from "@/features/editor/beat/unplacedBeatsStore";
import { clipPreview } from "@/features/editor/beat/placedBeatPreview";
import { buildUnplacedBeatPreview } from "@/features/editor/beat/unplacedBeatPreview";
import { sceneBeatRanges } from "@/features/attribution/sceneBeatRanges";

const MAX_PREVIEW_BEATS = 8;
const MAX_PREVIEW_CHARS = 60;

export interface SceneAuthorshipSpanInput {
  fromPos: number;
  toPos: number;
  source: AuthorshipSource;
  model: string | null;
  timestamp: string | null;
  chatMsgId: string | null;
  traceId: string | null;
}

export interface SceneForeshadowSetupInput {
  id: string;
  foreshadowId: string;
  baseVersion?: number;
  fromPos: number;
  toPos: number;
}

export interface SceneForeshadowPayoffInput {
  foreshadowId: string;
  baseVersion?: number;
  fromPos: number;
  toPos: number;
}

export interface SceneAnnotationAnchorInput {
  id: string;
  rangeStart: number;
  rangeEnd: number;
  textSnapshot: string;
}

export interface SceneBeatMentionInput {
  beatId: string;
  codexId: string;
  role: MentionRole;
}

export interface SceneBodyDerivedSnapshot {
  contentJson: string;
  charCount: number;
  placedBeatPreview: string | null;
  unplacedBeatsDoc: string;
  unplacedBeatPreview: string | null;
  authorshipSpans: SceneAuthorshipSpanInput[];
  foreshadowSetups: SceneForeshadowSetupInput[];
  foreshadowPayoffs: SceneForeshadowPayoffInput[];
  foreshadowBaseVersions: Record<string, number>;
  annotationAnchors: SceneAnnotationAnchorInput[];
  beatMentions: SceneBeatMentionInput[];
  beatPovOverrides: string[];
  docContentSize: number;
}

/**
 * Derive the tree badge ratio from the exact sidecars already persisted by
 * Electron's scene-body bundle. This mirrors projectStats' denominator rule
 * without issuing a second DB read immediately after save.
 */
export function deriveSceneAiRatio(
  snapshot: Pick<
    SceneBodyDerivedSnapshot,
    "charCount" | "authorshipSpans" | "contentJson"
  >,
): number | undefined {
  let ai = 0;
  let unknown = 0;
  const beatRanges = sceneBeatRanges(snapshot.contentJson);
  for (const span of snapshot.authorshipSpans) {
    if (
      beatRanges.some(([from, to]) => span.fromPos >= from && span.toPos <= to)
    ) {
      continue;
    }
    const length = Math.max(0, span.toPos - span.fromPos);
    if (span.source === "ai") ai += length;
    else if (span.source === "unknown") unknown += length;
  }
  // ルビは行に入らない（1 位置で何文字も表す）ので、親文字の分は本文から数えて足す。
  const ruby = countDocRuby(parseDoc(snapshot.contentJson));
  ai += ruby.ai;
  unknown += ruby.unknown;
  const total = Math.max(snapshot.charCount, ai + unknown);
  return total > 0 ? Math.round((ai / total) * 100) : undefined;
}

const ROLE_PRIORITY: Record<MentionRole, number> = {
  actor: 2,
  target: 1,
  mentioned: 0,
};

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function authorshipSource(value: unknown): AuthorshipSource {
  if (value === "human" || value === "ai" || value === "unknown") {
    return value;
  }
  throw new Error(
    `Invalid authorship source in scene document: ${String(value)}`,
  );
}

function mentionRole(value: unknown): MentionRole {
  return value === "actor" || value === "target" || value === "mentioned"
    ? value
    : "mentioned";
}

function previewLine(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return clipPreview(
    trimmed.replace(/[\n\r\t]+/g, " ").trim(),
    MAX_PREVIEW_CHARS,
  );
}

/**
 * Build every synchronous scene-save derivative in one ProseMirror traversal.
 *
 * `doc.toJSON()` still performs the serialization required for persistence, but
 * char count, preview, attribution, anchors, mentions and POV cache all share
 * this single `descendants` pass instead of independently walking the document.
 */
export function deriveSceneBodySnapshot(
  doc: ProseMirrorNode,
  unplacedBeats: UnplacedBeat[],
  includeSidecars = true,
): SceneBodyDerivedSnapshot & { unplacedBeatIds?: string[] } {
  let charCount = 0;
  const placedPreview: string[] = [];
  const authorshipSpans: SceneAuthorshipSpanInput[] = [];
  const foreshadowSetups: SceneForeshadowSetupInput[] = [];
  const foreshadowPayoffs: SceneForeshadowPayoffInput[] = [];
  const foreshadowBaseVersions: Record<string, number> = {};
  const annotationById = new Map<
    string,
    {
      rangeStart: number;
      rangeEnd: number;
      texts: string[];
      lastParent: ProseMirrorNode | null;
    }
  >();
  const beatMentionByKey = new Map<string, SceneBeatMentionInput>();
  const beatPovOverrides = new Set<string>();
  // Preserve saveAuthorshipSpans' existing contract: marks created before
  // timestamp tracking was introduced receive the time of this save.
  const fallbackAuthorshipTimestamp = new Date().toISOString();

  doc.descendants((node, pos, parent) => {
    const nodeType = node.type.name;

    if (nodeType === "sceneBeat") {
      if (placedPreview.length < MAX_PREVIEW_BEATS) {
        const line = previewLine(node.textContent);
        if (line) placedPreview.push(line);
      }
      const pov = nullableString(node.attrs.pov);
      if (pov) beatPovOverrides.add(pov);
    }

    if (node.isText && parent?.type.name !== "sceneBeat") {
      charCount += node.text?.length ?? 0;
    } else if (nodeType === "ruby" && parent?.type.name !== "sceneBeat") {
      charCount += String(node.attrs.base ?? "").length;
    }

    if (!includeSidecars) return true;

    if (nodeType === "mention" && parent?.type.name === "sceneBeat") {
      const beatId = nullableString(parent.attrs.id);
      const codexId = nullableString(node.attrs.id);
      if (beatId && codexId) {
        const role = mentionRole(node.attrs.role);
        const key = `${beatId}::${codexId}`;
        const current = beatMentionByKey.get(key);
        if (!current || ROLE_PRIORITY[role] > ROLE_PRIORITY[current.role]) {
          beatMentionByKey.set(key, { beatId, codexId, role });
        }
      }
    }

    // 伏線の印は、ルビや改行などの行の中の要素にも付く。位置は PM の大きさで数える。
    // 作者の印と注釈は、今まで通り文字だけを見る。
    if (!node.isInline) return true;
    const text = node.text ?? "";
    const toPos = pos + node.nodeSize;

    const authorship = node.isText
      ? node.marks.find((mark) => mark.type.name === "authorship")
      : undefined;
    if (authorship) {
      authorshipSpans.push({
        fromPos: pos,
        toPos,
        source: authorshipSource(authorship.attrs.source),
        model: nullableString(authorship.attrs.model),
        timestamp:
          nullableString(authorship.attrs.timestamp) ??
          fallbackAuthorshipTimestamp,
        chatMsgId: nullableString(authorship.attrs.chatMessageId),
        traceId: nullableString(authorship.attrs.traceId),
      });
    }

    const setup = node.marks.find(
      (mark) => mark.type.name === "foreshadowSetup",
    );
    if (setup) {
      const id = nullableString(setup.attrs.setupId);
      const foreshadowId = nullableString(setup.attrs.foreshadowId);
      if (id && foreshadowId) {
        const baseVersion = setup.attrs.baseVersion ?? undefined;
        if (baseVersion !== undefined) {
          if (
            typeof baseVersion !== "number" ||
            !Number.isSafeInteger(baseVersion) ||
            baseVersion < 0
          ) {
            throw new Error(
              `Foreshadow setup '${foreshadowId}' has no valid baseVersion; reload the scene before saving`,
            );
          }
          foreshadowBaseVersions[foreshadowId] = baseVersion;
        }
        // 太字などで分かれた印は、続いていれば 1 つの範囲にする。
        const previous = foreshadowSetups.at(-1);
        if (
          previous?.id === id &&
          previous.foreshadowId === foreshadowId &&
          previous.baseVersion === baseVersion &&
          previous.toPos === pos
        ) {
          previous.toPos = toPos;
        } else {
          foreshadowSetups.push({
            id,
            foreshadowId,
            ...(baseVersion !== undefined && { baseVersion }),
            fromPos: pos,
            toPos,
          });
        }
      }
    }

    const payoff = node.marks.find(
      (mark) => mark.type.name === "foreshadowPayoff",
    );
    if (payoff) {
      const foreshadowId = nullableString(payoff.attrs.foreshadowId);
      if (foreshadowId) {
        const baseVersion = payoff.attrs.baseVersion ?? undefined;
        if (baseVersion !== undefined) {
          if (
            typeof baseVersion !== "number" ||
            !Number.isSafeInteger(baseVersion) ||
            baseVersion < 0
          ) {
            throw new Error(
              `Foreshadow payoff '${foreshadowId}' has no valid baseVersion; reload the scene before saving`,
            );
          }
          foreshadowBaseVersions[foreshadowId] = baseVersion;
        }
        const previous = foreshadowPayoffs.at(-1);
        if (
          previous?.foreshadowId === foreshadowId &&
          previous.baseVersion === baseVersion &&
          previous.toPos === pos
        ) {
          previous.toPos = toPos;
        } else {
          foreshadowPayoffs.push({
            foreshadowId,
            ...(baseVersion !== undefined && { baseVersion }),
            fromPos: pos,
            toPos,
          });
        }
      }
    }

    // 入れ子の注釈は同じ文字に複数の印が付くので、印ごとにその注釈の範囲と文字を集める。
    for (const annotation of node.isText
      ? node.marks.filter((mark) => mark.type.name === "peAnnotation")
      : []) {
      const id = nullableString(annotation.attrs.annotationId);
      if (id) {
        const current = annotationById.get(id);
        if (current) {
          // 段落が変わる所に改行を入れる（平文と同じ書き方）。段落の境をまたぐ引用を「段落」と書き換えない。
          const previousParent = current.lastParent;
          if (
            previousParent &&
            parent !== previousParent &&
            (previousParent.type.name === "paragraph" ||
              previousParent.type.name === "heading")
          ) {
            current.texts.push("\n");
          }
          current.rangeEnd = toPos;
          current.texts.push(text);
          current.lastParent = parent ?? null;
        } else {
          annotationById.set(id, {
            rangeStart: pos,
            rangeEnd: toPos,
            texts: [text],
            lastParent: parent ?? null,
          });
        }
      }
    }
    return true;
  });

  const unplacedBeatsDoc = JSON.stringify(unplacedBeats);

  return {
    contentJson: JSON.stringify(doc.toJSON()),
    charCount,
    placedBeatPreview:
      placedPreview.length > 0 ? JSON.stringify(placedPreview) : null,
    unplacedBeatsDoc,
    ...buildUnplacedBeatPreview(unplacedBeats),
    authorshipSpans,
    foreshadowSetups,
    foreshadowPayoffs,
    foreshadowBaseVersions,
    annotationAnchors: Array.from(
      annotationById,
      ([id, { rangeStart, rangeEnd, texts }]) => ({
        id,
        rangeStart,
        rangeEnd,
        textSnapshot: texts.join(""),
      }),
    ),
    beatMentions: Array.from(beatMentionByKey.values()),
    beatPovOverrides: Array.from(beatPovOverrides),
    docContentSize: doc.content.size,
  };
}
