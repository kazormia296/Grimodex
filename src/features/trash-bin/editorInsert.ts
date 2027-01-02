/**
 * Trash 復元: text-fragment / structure 系から ProseMirror エディタ本文への挿入
 * (設計書 §5-C / §16.1)。
 *
 * 文字屑 (text-fragment) は spans を順に挿入し authorship mark を再付与する。
 * 構造アイテム (scene/codex/snippet/etc) はテキスト化したうえで挿入する。
 * 断片は contentSource を、ほかの構造アイテムは human を付ける。
 */
import type { Editor, JSONContent } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { snippetSource } from "@/features/snippets/snippetSource";
import type { AuthorshipSource } from "@/features/attribution/AuthorshipMark";
import { extractPlainText } from "@/features/codex/prosemirrorTextExtractor";
import {
  isStoredHtml,
  readStoredBody,
} from "@/features/editor/document/readStoredBody";
import {
  isCodexMentionAttrs,
  isCodexMentionEmptyForAi,
} from "@/features/codex/context/codexMentionText";
import { snippetBodyText } from "./snippetBodyText";
import type {
  CodexEntryPayload,
  ForeshadowPayload,
  GridChapterPayload,
  MapStickyPayload,
  ScenePayload,
  SnippetPayload,
  TextFragmentPayload,
  TrashItemData,
  TrashSpan,
} from "./types";

interface InsertContent {
  type: "text" | "ruby";
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{
    type: string;
    attrs?: Record<string, unknown>;
  }>;
}

/**
 * 文字屑の spans を ProseMirror の content node 配列に変換。
 * authorship mark の各属性は AuthorshipMark.ts の default を踏襲。
 */
function spansToContent(
  spans: TrashSpan[],
  allowRuby: boolean,
): InsertContent[] {
  return spans
    .filter((s) => s.text.length > 0)
    .map((span) => {
      const marks = [
        {
          type: "authorship",
          attrs: {
            source: span.source,
            timestamp: span.timestamp ?? null,
            model: span.model ?? null,
            chatMessageId: span.chatMessageId ?? null,
            traceId: span.traceId ?? null,
          },
        },
      ];
      // 読みが残る親文字は、ふりがな付きのルビで入れ直す。読みの無い span は今どおり。
      if (span.ruby && allowRuby) {
        return {
          type: "ruby" as const,
          attrs: {
            base: span.text,
            annotation: span.ruby,
            baseAuthorship: span.rubyAuthorship ?? null,
          },
          marks,
        };
      }
      return { type: "text" as const, text: span.text, marks };
    });
}

/** 作者の印（authorship）の mark。文字と言及の両方に付ける。 */
function authorshipMark(source: AuthorshipSource): {
  type: string;
  attrs: Record<string, unknown>;
} {
  return {
    type: "authorship",
    attrs: {
      source,
      timestamp: null,
      model: null,
      chatMessageId: null,
      traceId: null,
    },
  };
}

function authoredContent(
  text: string,
  source: AuthorshipSource = "human",
): InsertContent {
  return { type: "text", text, marks: [authorshipMark(source)] };
}

/** source を持たない項目と知らない値は human。取り込んだ断片は本文の印で unknown。 */
function structureItemSource(item: TrashItemData): AuthorshipSource {
  if (item.subKind !== "snippet") return "human";
  const payload = item.payload as SnippetPayload;
  return payload.contentSource === "unknown"
    ? "unknown"
    : snippetSource({
        content: payload.body ?? "",
        contentSource: payload.contentSource,
      });
}

/**
 * 言及（mention）を文字に落とす時の文字。今の名前（names）を優先し、名前の表に無い言及は
 * 保存された label、label も無ければ id にする。AI へ渡す文字で空になる Codex の言及は、
 * 挿入の前に断る（insertTrashItemIntoEditor）。ここへ来るのは名前のある言及と codex 以外。
 * AI へ渡す経路からは呼ばない（AI の規則は codexMentionText）。
 */
export function mentionInsertText(
  attrs: Record<string, unknown> | null | undefined,
  names: ReadonlyMap<string, string>,
): string {
  if (isCodexMentionAttrs(attrs ?? undefined) && attrs?.id != null) {
    const name = names.get(String(attrs.id));
    if (name) return `@${name}`;
  }
  const label =
    typeof attrs?.label === "string" && attrs.label !== ""
      ? attrs.label
      : attrs?.id;
  return label == null || label === "" ? "" : `@${String(label)}`;
}

/**
 * 言及を node のまま置くか。挿入先に mention があり（`mentionNode`）、Codex の言及で id があること。
 * 置けない言及は文字に落ちる（コードブロックなど）。
 */
function placesMentionAsNode(
  attrs: Record<string, unknown> | undefined,
  mentionNode: boolean,
): boolean {
  return mentionNode && isCodexMentionAttrs(attrs) && attrs?.id != null;
}

/**
 * 文字に落ちる言及の中に、AI へ渡す文字で空になる Codex の言及があるか。
 * 名前も label も本文の平文に出さないため、そういう断片は挿入を断る。
 */
function hasAiEmptyTextMention(
  node: JSONContent,
  mentionNode: boolean,
  names: ReadonlyMap<string, string>,
): boolean {
  if (
    node.type === "mention" &&
    !placesMentionAsNode(node.attrs ?? undefined, mentionNode) &&
    isCodexMentionEmptyForAi(node.attrs ?? undefined, names)
  ) {
    return true;
  }
  return (node.content ?? []).some((c) =>
    hasAiEmptyTextMention(c, mentionNode, names),
  );
}

/** 断片の本文にある Codex の言及の id（出現順、重複なし）。挿入の名前を決める時に使う。 */
export function codexMentionIdsOfTrashItem(item: TrashItemData): string[] {
  if (item.subKind !== "snippet") return [];
  const doc = readStoredBody((item.payload as SnippetPayload).body);
  if (!doc) return [];
  const ids = new Set<string>();
  const collect = (node: JSONContent): void => {
    if (
      node.type === "mention" &&
      isCodexMentionAttrs(node.attrs ?? undefined) &&
      node.attrs?.id != null
    ) {
      ids.add(String(node.attrs.id));
    }
    (node.content ?? []).forEach(collect);
  };
  collect(doc);
  return [...ids];
}

/** 言及を含む（保存 HTML の断片は、言及がある時だけ rich 経路に入る）。 */
function containsMention(node: JSONContent): boolean {
  return (
    node.type === "mention" ||
    (node.content ?? []).some((c) => containsMention(c))
  );
}

/** ルビか言及を含む（どちらも読みや文字を残す rich 経路が要る）。 */
function containsRichLeaf(node: JSONContent): boolean {
  return (
    node.type === "ruby" ||
    node.type === "mention" ||
    (node.content ?? []).some((c) => containsRichLeaf(c))
  );
}

/** 挿入先の schema が置けるもの（ルビ・改行）。 */
interface RubyInsertOptions {
  allowRuby: boolean;
  allowHardBreak: boolean;
  /** 言及の文字（名前の表を使う）。 */
  mentionText: (attrs: Record<string, unknown>) => string;
  /** 挿入先に言及の node を置けるか（schema に mention があり、コードの外）。 */
  mentionNode: boolean;
  /** 行として読む型か（schema の textblock。ビートなど inline を持つ型も含む）。 */
  isTextblock: (type: string) => boolean;
}

/** 行の中の要素を挿入用の content にする。ルビは読みを残せる時だけルビにし、他は文字に落とす。 */
function inlineRubyContent(
  node: JSONContent,
  source: AuthorshipSource,
  opts: RubyInsertOptions,
): JSONContent[] {
  if (node.type === "mention") {
    // codex の言及は、置ける所では言及のまま（id・label・role も元のまま）入れる。
    // 作者の印は文字と同じく付ける。
    if (placesMentionAsNode(node.attrs ?? undefined, opts.mentionNode)) {
      return [
        {
          type: "mention",
          attrs: { ...node.attrs },
          marks: [authorshipMark(source)],
        },
      ];
    }
    // 置けない所（コードブロック、言及の無い挿入先）と、codex 以外の言及は文字にする。
    const text = opts.mentionText(node.attrs ?? {});
    return text ? [authoredContent(text, source)] : [];
  }
  if (node.type === "ruby") {
    const base = String(node.attrs?.base ?? "");
    const annotation = String(node.attrs?.annotation ?? "");
    if (!base) return [];
    if (opts.allowRuby && annotation) {
      return [
        {
          type: "ruby",
          attrs: { base, annotation },
          marks: authoredContent(base, source).marks,
        },
      ];
    }
    return [authoredContent(base, source)];
  }
  if (node.type === "text") {
    return node.text ? [authoredContent(node.text, source)] : [];
  }
  if (node.type === "hardBreak") {
    return opts.allowHardBreak
      ? [{ type: "hardBreak" }]
      : [authoredContent("\n", source)];
  }
  return (node.content ?? []).flatMap((c) =>
    inlineRubyContent(c, source, opts),
  );
}

/** 段落・見出し・コードブロックを行にする。リストや引用は、中の段落ごとに行になる。 */
function textblockLines(
  node: JSONContent,
  source: AuthorshipSource,
  opts: RubyInsertOptions,
): JSONContent[][] {
  // 挿入先に無い型（ビートなど）でも、直下に文字かルビを持つ node は 1 行として扱う。
  const holdsInline = (node.content ?? []).some(
    (c) => c.type === "text" || c.type === "ruby" || c.type === "mention",
  );
  if (opts.isTextblock(node.type ?? "") || holdsInline) {
    return [
      (node.content ?? []).flatMap((c) => inlineRubyContent(c, source, opts)),
    ];
  }
  return (node.content ?? []).flatMap((c) => textblockLines(c, source, opts));
}

/**
 * ルビを含む doc JSON を、読みを残した挿入用の content に変える。
 * ルビを含まない本文や doc 以外は null を返し、文字列の経路を使う。
 */
function snippetRubyInsert(
  doc: JSONContent | "",
  source: AuthorshipSource,
  place: { inCode: boolean; opts: RubyInsertOptions },
  html: boolean,
): { content: JSONContent[]; expected: string } | null {
  if (!doc || doc.type !== "doc") return null;
  const root = doc;
  // 保存 HTML のルビは従来どおり親文字の文字で入れる。言及がある時だけ rich 経路に入る。
  if (!(html ? containsMention(root) : containsRichLeaf(root))) return null;
  // 欠けの基準は、変換の前の文字（通常の文字・ルビの親文字・言及の文字）から取る。
  const expected = allParentText(root, place.opts.mentionText);
  const lines = (root.content ?? []).flatMap((block) =>
    textblockLines(block, source, place.opts),
  );
  if (!expected) return null;
  // 行を作れない時は文字列の経路へ戻さず、空の内容で返す。置いた後の確かめが 0 にする。
  if (lines.length === 0) return { content: [], expected };
  if (place.inCode) {
    // コードブロックは 1 つの文字列として入れる。改行は "\n" の文字にする。
    const text = lines
      .map((line) => line.map((c) => contentText(c)).join(""))
      .join("\n");
    if (!text) return { content: [], expected };
    return { content: [authoredContent(text, source)], expected };
  }
  if (lines.length === 1) return { content: lines[0], expected };
  return {
    content: lines.map((line) => ({ type: "paragraph", content: line })),
    expected,
  };
}

/** 本文のすべての文字とルビの親文字を、順に集める（構造は見ない）。 */
function allParentText(
  node: JSONContent,
  mentionText: (attrs: Record<string, unknown>) => string,
): string {
  if (node.type === "mention") return mentionText(node.attrs ?? {});
  if (node.type === "ruby") return String(node.attrs?.base ?? "");
  if (node.type === "text") return node.text ?? "";
  return (node.content ?? [])
    .map((c) => allParentText(c, mentionText))
    .join("");
}

/** 挿入用の content の、文字数を数える元になる文字（ルビは親文字、改行は 0）。 */
function contentText(c: JSONContent): string {
  return c.type === "ruby" ? String(c.attrs?.base ?? "") : (c.text ?? "");
}

/**
 * 構造アイテム → 挿入用テキスト。各 subKind の payload からプレーンテキストを抽出。
 */
function structureItemToText(item: TrashItemData): string {
  switch (item.subKind) {
    case "scene": {
      const p = item.payload as ScenePayload;
      const body = extractPlainText(p.body ?? "");
      return p.title ? `${p.title}\n\n${body}` : body;
    }
    case "codex-entry": {
      const p = item.payload as CodexEntryPayload;
      const body = extractPlainText(p.body ?? "");
      return p.name ? `${p.name}\n\n${body}` : body;
    }
    case "snippet": {
      const p = item.payload as SnippetPayload;
      return snippetBodyText(p.body);
    }
    case "map-sticky": {
      const p = item.payload as MapStickyPayload;
      return extractPlainText(p.body ?? "");
    }
    case "foreshadow": {
      const p = item.payload as ForeshadowPayload;
      return p.intent ? `${p.title} — ${p.intent}` : p.title;
    }
    case "grid-chapter": {
      const p = item.payload as GridChapterPayload;
      return p.title;
    }
    default:
      return item.previewText;
  }
}

/** 挿入する content の親文字（ルビは親文字、改行は除く）。 */
function plainOfContent(node: JSONContent): string {
  if (node.type === "ruby") return String(node.attrs?.base ?? "");
  if (node.type === "text") return node.text ?? "";
  return (node.content ?? []).map(plainOfContent).join("");
}

/** 挿入先の schema に無い印は外す（文字は残す）。 */
function schemaSafe(node: JSONContent, editor: Editor): JSONContent {
  return {
    ...node,
    marks: node.marks?.filter((m) => !!editor.schema.marks[m.type]),
    content: node.content?.map((n) => schemaSafe(n, editor)),
  };
}

/**
 * 挿入内容を本文へ入れる。親文字（改行を除く文字）が 1 文字も欠けずに入った時だけ入れ、
 * 入れた文字数を返す。欠けた時・断られた時・schema に合わない時は 0 を返し、本文は変えない。
 * 1 回の置き換えなので、取り消しは 1 回で戻る。
 */
function placeInsertContent(
  editor: Editor,
  content: JSONContent[],
  expectedText: string,
  mentionText: (attrs: Record<string, unknown>) => string,
): number {
  const expected = expectedText.replace(/\n/g, "");
  if (!expected) return 0;
  const schemaContent = content.map((node) => schemaSafe(node, editor));
  editor.commands.focus();
  const from = editor.state.selection.from;
  const before = editor.state.doc;
  const parentOnly = (leaf: {
    type: { name: string };
    attrs: Record<string, unknown>;
  }) =>
    leaf.type.name === "ruby"
      ? String(leaf.attrs.base ?? "")
      : leaf.type.name === "mention"
        ? mentionText(leaf.attrs)
        : "";
  // 取り消しを使わない。置く前の tr で親文字を確かめ、欠けるなら送らずに 0 を返す。
  // 欠けた変更は本文にも履歴にも残らない（直前の作者の編集は触らない）。
  try {
    editor
      .chain()
      .command(({ tr }) => {
        tr.setMeta("programmaticInsert", true);
        tr.setMeta("trashBin.skip", true); // 再キャプチャ防止
        // 直前の入力と同じ履歴の段にまとめない（取り消し 1 回で今回の分だけ戻る）。
        closeHistory(tr);
        return true;
      })
      .insertContent(schemaContent)
      .command(({ tr }) => {
        // 段落の区切りは数えない。拡張が後から足す変更は、ここでは含まれない。
        const got = tr.doc
          .textBetween(from, tr.selection.to, "", parentOnly)
          .replace(/\n/g, "");
        if (got === expected) return true;
        tr.setMeta("preventDispatch", true);
        return false;
      })
      .run();
  } catch {
    // 置く前の失敗は本文を変えていない。置いた後の例外は、下で本文の変化を見て決める。
  }
  // 成否は本文が変わったかで決める。送った後に別の購読者が例外を投げても、変わった本文は数える。
  if (editor.state.doc === before) return 0;
  return [...expected].length;
}

/**
 * Trash item をエディタにテキスト挿入する。
 * - text-fragment: spans を authorship mark つきで挿入
 * - 構造アイテム: テキスト化して 1 つの paragraph に挿入。
 *   平文・HTML の複数行の断片は、行ごとの paragraph
 *
 * 戻り値: 挿入できた文字数。0 = 何も挿入されなかった (空 payload など)。
 *
 * `programmaticInsert` メタを立てるので AiEditedPlugin 等の自動再分類は走らない。
 */
export function insertTrashItemIntoEditor(
  editor: Editor,
  item: TrashItemData,
  names: ReadonlyMap<string, string> = new Map(),
): number {
  const mentionText = (attrs: Record<string, unknown>) =>
    mentionInsertText(attrs, names);
  const insert = (content: JSONContent[], expectedText: string) =>
    placeInsertContent(editor, content, expectedText, mentionText);
  const insertInline = (content: InsertContent[]) =>
    insert(content, content.map(plainOfContent).join(""));
  // ルビを置けるのは、挿入先の schema に ruby があり、コードブロックの外にいる時だけ。
  // 置けない所では親文字だけで入れる（読みは捨てるが、親文字は消さない）。
  const inCode = editor.state.selection.$from.parent.type.spec.code === true;
  const mentionNode = !inCode && !!editor.schema.nodes.mention;
  const allowRuby = !inCode && !!editor.schema.nodes.ruby;
  // 改行は、コードブロックの外で、挿入先に hardBreak がある時だけ置く（コードでは "\n" の文字）。
  const allowHardBreak = !inCode && !!editor.schema.nodes.hardBreak;
  const isTextblock = (type: string) =>
    type === "paragraph" ||
    type === "heading" ||
    type === "codeBlock" ||
    !!editor.schema.nodes[type]?.isTextblock;
  if (item.kind === "text-fragment") {
    const payload = item.payload as TextFragmentPayload;
    const content = spansToContent(payload.spans ?? [], allowRuby);
    if (content.length === 0) {
      // spans が空 (純テキスト保持のみ) → previewText を fallback で挿入
      const text = payload.text ?? item.previewText;
      if (!text) return 0;
      content.push(authoredContent(text));
    }
    return insertInline(content);
  }

  // 構造アイテム → テキスト化
  const source = structureItemSource(item);
  if (item.subKind === "snippet") {
    // ルビのある断片は、読みを残してルビとして入れ直す（ルビを置けない所では親文字だけ）。
    const body = (item.payload as SnippetPayload).body;
    const html = typeof body === "string" && isStoredHtml(body);
    const doc = readStoredBody(body);
    // 文字に落ちる言及が、AI へ渡す文字で空になる（hidden・削除済み・名前が分からない）時は断る。
    // 何も変えずに 0 を返す（本文・選択・履歴に触れない）。
    if (doc && hasAiEmptyTextMention(doc, mentionNode, names)) return 0;
    const rich = snippetRubyInsert(
      doc,
      source,
      {
        inCode,
        opts: {
          allowRuby: allowRuby && !html,
          allowHardBreak,
          isTextblock,
          mentionText,
          mentionNode,
        },
      },
      html,
    );
    if (rich) return insert(rich.content, rich.expected);
  }
  const text = structureItemToText(item);
  if (!text) return 0;
  if (item.subKind === "snippet" && text.includes("\n")) {
    const lines = text.split("\n");
    return insert(
      lines.map((line) => ({
        type: "paragraph",
        content: line ? [authoredContent(line, source)] : [],
      })),
      text,
    );
  }
  return insertInline([authoredContent(text, source)]);
}
