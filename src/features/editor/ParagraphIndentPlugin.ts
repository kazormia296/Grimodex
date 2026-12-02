import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { ReplaceStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { shouldApplyAutomaticParagraphIndent } from "@/lib/paragraphIndentPolicy";

export const paragraphIndentPluginKey = new PluginKey<DecorationSet>(
  "paragraphIndentPolicy",
);

/**
 * Return the first user-visible text represented by a node. Unknown leaf nodes
 * count as visible content so an inline atom before dialogue does not
 * accidentally suppress indentation. sceneBeat is display metadata and is
 * skipped, matching exportEngine's paragraph-leading-content handling.
 */
function firstRenderedText(node: ProseMirrorNode): string {
  if (node.isText) return node.text ?? "";
  if (node.type.name === "ruby") return String(node.attrs.base ?? "");
  if (node.type.name === "hardBreak") return "\n";
  if (node.type.name === "sceneBeat") return "";
  if (node.isLeaf) return "\uFFFC";

  for (let index = 0; index < node.childCount; index += 1) {
    const text = firstRenderedText(node.child(index));
    if (text.length > 0) return text;
  }
  return "";
}

function suppressIndent(
  offset: number,
  paragraph: ProseMirrorNode,
): Decoration {
  return Decoration.node(
    offset,
    offset + paragraph.nodeSize,
    { style: "text-indent: 0" },
    { paragraphIndentSuppressed: true },
  );
}

/**
 * Add a node decoration to top-level paragraphs whose automatic first-line
 * indentation must be suppressed. Nested paragraphs (lists/quotes) never
 * receive the editor's top-level indent rule and are intentionally ignored.
 */
export function buildParagraphIndentDecorations(
  doc: ProseMirrorNode,
): DecorationSet {
  const decorations: Decoration[] = [];

  doc.forEach((node, offset) => {
    if (node.type.name !== "paragraph") return;
    if (shouldApplyAutomaticParagraphIndent(firstRenderedText(node))) return;

    decorations.push(suppressIndent(offset, node));
  });

  return DecorationSet.create(doc, decorations);
}

function updateParagraphIndentDecorations(
  tr: Transaction,
  decorations: DecorationSet,
): DecorationSet {
  if (!tr.docChanged) return decorations;

  // A closed replacement wholly inside one top-level paragraph cannot split
  // or join blocks. Its node decoration (if present) survives the mapping.
  const [step] = tr.steps;
  if (
    tr.steps.length === 1 &&
    step instanceof ReplaceStep &&
    step.slice.openStart === 0 &&
    step.slice.openEnd === 0
  ) {
    const before = tr.before.resolve(step.from);
    if (
      before.depth === 1 &&
      before.parent.type.name === "paragraph" &&
      step.to <= before.end()
    ) {
      const after = tr.doc.resolve(step.from).parent;
      const mapped = decorations.map(tr.mapping, tr.doc);
      const previouslyIndented = shouldApplyAutomaticParagraphIndent(
        firstRenderedText(before.parent),
      );
      const indented = shouldApplyAutomaticParagraphIndent(
        firstRenderedText(after),
      );
      if (previouslyIndented === indented) return mapped;
      return indented
        ? mapped.remove(mapped.find(step.from, step.from))
        : mapped.add(tr.doc, [suppressIndent(before.before(), after)]);
    }
  }
  return buildParagraphIndentDecorations(tr.doc);
}

export function createParagraphIndentPlugin(): Plugin {
  return new Plugin({
    key: paragraphIndentPluginKey,
    state: {
      init(_config, state) {
        return buildParagraphIndentDecorations(state.doc);
      },
      apply: updateParagraphIndentDecorations,
    },
    props: {
      decorations(state) {
        return paragraphIndentPluginKey.getState(state);
      },
    },
  });
}
