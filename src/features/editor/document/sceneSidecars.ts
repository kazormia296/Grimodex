import type { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { EditorState, type Transaction } from "@tiptap/pm/state";
import * as attributionApi from "@/features/attribution/api";
import * as foreshadowApi from "@/features/foreshadow/saveAnchors";
import * as annotationApi from "@/features/post-effect/api";
import { useAnnotationStore } from "@/features/post-effect/annotationStore";
import { applyAnnotationsToEditor } from "@/features/post-effect/applyAnnotationsToEditor";
import {
  markRangeIn,
  prepareAuthorshipFallback,
  resolveAnchorLoads,
  type ResolvedAnchorLoads,
} from "@/features/editor/anchorLoads";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { isD2aEgressDenied, isIpcLifecycleCancellation } from "@/lib/tauri";
import { markEnd, markStart } from "@/lib/perfLog";

export interface SceneSidecarServices {
  loadAuthorshipSpans: typeof attributionApi.loadAuthorshipSpans;
  loadForeshadowAnchors: typeof foreshadowApi.loadForeshadowAnchors;
  listAnnotationsForScene: typeof annotationApi.listAnnotationsForScene;
}

/**
 * The restricted-profile anchor projection is deliberately version-only, but
 * an unavailable projection still cannot be replaced with an empty array:
 * doing that would leave stale OCC tokens on the document. This is a
 * fail-closed fallback for a broken/older Native projection, not the normal
 * D2a path (which is allowed by the main gate).
 */
export class SceneForeshadowAnchorsUnavailableError extends Error {
  constructor() {
    super(
      "D2A_EGRESS_DENIED: plaintext-publication: foreshadow anchor projection is unavailable; scene remains unsaveable until it can be loaded",
    );
    this.name = "SceneForeshadowAnchorsUnavailableError";
  }
}

const defaultSceneSidecarServices: SceneSidecarServices = {
  loadAuthorshipSpans: (sceneId) => attributionApi.loadAuthorshipSpans(sceneId),
  loadForeshadowAnchors: (sceneId) =>
    foreshadowApi.loadForeshadowAnchors(sceneId),
  listAnnotationsForScene: (input) =>
    annotationApi.listAnnotationsForScene(input),
};

export async function loadSceneSidecars(
  sceneId: string,
  projectId: string,
  services: SceneSidecarServices = defaultSceneSidecarServices,
): Promise<ResolvedAnchorLoads> {
  markStart("sceneLoad.loadAnchors.parallel");
  const [spansR, foreshadowR, annotationR] = await Promise.allSettled([
    services.loadAuthorshipSpans(sceneId),
    services.loadForeshadowAnchors(sceneId),
    services.listAnnotationsForScene({ projectId, sceneId }),
  ]);
  markEnd("sceneLoad.loadAnchors.parallel");
  return resolveAnchorLoads(spansR, foreshadowR, annotationR);
}

type ForeshadowMarks = ResolvedAnchorLoads["foreshadowMarks"];

const foreshadowMarkKey = (name: string, attrs: Record<string, unknown>) =>
  `${name}:${name === "foreshadowSetup" ? attrs.setupId : attrs.foreshadowId}`;

/** 本文にある伏線の印の範囲。太字などで分かれた印は、切れ端ごとに入る。 */
function foreshadowRangesIn(doc: Node) {
  const ranges = new Map<string, { from: number; to: number }[]>();
  doc.descendants((node, from) => {
    for (const { type, attrs } of node.marks) {
      if (!type.name.startsWith("foreshadow")) continue;
      const key = foreshadowMarkKey(type.name, attrs);
      if (!ranges.has(key)) ranges.set(key, []);
      ranges.get(key)!.push({ from, to: from + node.nodeSize });
    }
  });
  return ranges;
}

/** DB の行にある伏線の印だけを、本文に付け直す。 */
function applyForeshadowMarks(tr: Transaction, rows: ForeshadowMarks) {
  // 印の位置は本文が正。行の位置は、本文に印が無い時だけ使う。
  const inBody = foreshadowRangesIn(tr.doc);
  foreshadowApi.clearAllForeshadowMarks((fn) => fn(tr));
  const schema = tr.doc.type.schema;
  const marks = rows.map((mark) => ({
    ...mark,
    ranges: inBody.get(foreshadowMarkKey(mark.markName, mark.attrs)),
  }));
  // 重なると後の印が残るので、本文にある印を後に付ける。
  marks.sort((a, b) => Number(!!a.ranges) - Number(!!b.ranges));
  for (const { from, to, markName, attrs, ranges } of marks) {
    const markType = schema.marks[markName];
    if (!markType) continue;
    for (const range of ranges ?? [markRangeIn(tr.doc, from, to)]) {
      if (range) tr.addMark(range.from, range.to, markType.create(attrs));
    }
  }
}

/**
 * 本文に印が無い伏線に、行の位置で印を付ける。付けられない時は何もしない。
 * この場面の設置の印が本文に 1 つも無い時は、設置の全部に付けられる時だけ付ける。一部だけ付けた
 * 本文を保存すると、残りの設置が孤立になる（scene_body.rs）。
 */
export function addMissingForeshadowMarks(
  tr: Transaction,
  rows: ForeshadowMarks,
) {
  const setups = rows.filter(({ markName }) => markName === "foreshadowSetup");
  const markedIn = (doc: Node, among: ForeshadowMarks) => {
    const inBody = foreshadowRangesIn(doc);
    return among.filter((row) =>
      inBody.has(foreshadowMarkKey(row.markName, row.attrs)),
    ).length;
  };
  const before = markedIn(tr.doc, rows);
  if (before === rows.length) return;
  const trial = EditorState.create({ doc: tr.doc }).tr;
  applyForeshadowMarks(trial, rows);
  if (markedIn(trial.doc, rows) <= before) return;
  if (
    markedIn(tr.doc, setups) === 0 &&
    markedIn(trial.doc, setups) < setups.length
  )
    return;
  for (const step of trial.steps) tr.step(step);
}

export function applySceneSidecars(
  editor: Editor,
  sceneId: string,
  sidecars: ResolvedAnchorLoads,
  isCancelled: () => boolean,
): "applied" | "cancelled" {
  // A workspace switch can finish the old DB reads after the new document is
  // already being loaded. Drop the entire stale projection, including its
  // diagnostics and store hydration; logging the rejected old reads here made
  // a normal switch look like a live workspace failure.
  if (isCancelled()) return "cancelled";

  // Every sidecar is an own-data-read (O-2). A D2a refusal (activation stages
  // 2-7, unavailable) leaves the scene unloaded rather than hydrating a
  // saveable document without its marks, OCC tokens or authorship spans
  // (DR-DA2B-R5). The load failure toast shows the generic error, not the
  // marker (`rootCause`).
  if (sidecars.errors.some(({ reason }) => isD2aEgressDenied(reason))) {
    throw new SceneForeshadowAnchorsUnavailableError();
  }

  let cancelled = false;
  for (const { label, reason } of sidecars.errors) {
    if (isIpcLifecycleCancellation(reason)) {
      cancelled = true;
      continue;
    }
    debugLog.error(
      "EditorPane",
      `sceneLoad.loadAnchors:${label} failed`,
      errorDetail(reason),
    );
  }

  // 窓の終了では、作品切替の印がなくても読みだけが取り消される。
  if (cancelled) return "cancelled";

  if (!isCancelled()) {
    const applyAuthorship = prepareAuthorshipFallback(
      editor.state.doc,
      sidecars.spans,
    );
    const foreshadowMarks = sidecars.foreshadowMarks;
    const willApplyForeshadow = foreshadowMarks.length > 0;

    if (applyAuthorship || willApplyForeshadow) {
      const metric = `sceneLoad.applyAnchorMarks.${applyAuthorship ? sidecars.spans.length : 0}+${foreshadowMarks.length}`;
      markStart(metric);
      editor
        .chain()
        .command(({ tr }) => {
          tr.setMeta("programmaticInsert", true);
          applyAuthorship?.(tr);
          if (willApplyForeshadow) applyForeshadowMarks(tr, foreshadowMarks);
          return true;
        })
        .run();
      markEnd(metric);
    }
  }

  // Store hydration remains unconditional for non-blocking sidecar failures
  // for compatibility with the previous EditorPane behavior; the blocking
  // foreshadow denial returned above never reaches this branch.
  if (sidecars.annotations) {
    useAnnotationStore.getState().setFocusedAnnotationId(null);
    useAnnotationStore
      .getState()
      .setAnnotations(sceneId, sidecars.annotations.annotations);
    if (!isCancelled()) {
      applyAnnotationsToEditor(editor, sidecars.annotations.annotations, {
        listComplete: true,
      });
    }
  }
  return "applied";
}
