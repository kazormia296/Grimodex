import { act, fireEvent } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import {
  summaryDisplay,
  summaryDocFromPlain,
} from "@/../electron/shared/summaryDocument";

export const summaryTestIds = new Set(["codex-detail-summary"]);
export const isSummaryEditorDom = (dom: Element) =>
  summaryTestIds.has(dom.getAttribute("data-testid") ?? "");

function editorOf(field: HTMLElement) {
  return (field as HTMLElement & { editor: Editor }).editor;
}

export function summaryText(field: HTMLElement) {
  return field instanceof HTMLTextAreaElement
    ? field.value
    : summaryDisplay(JSON.stringify(editorOf(field).getJSON()));
}

export function isSummaryEditable(field: HTMLElement) {
  return field instanceof HTMLTextAreaElement
    ? !field.readOnly
    : editorOf(field).isEditable;
}

export function summaryMarks(field: HTMLElement) {
  const spans: { from: number; to: number; attrs: Record<string, unknown> }[] =
    [];
  if (field instanceof HTMLTextAreaElement) return spans;
  let offset = 0;
  editorOf(field).state.doc.descendants((node) => {
    if (node.isText) {
      for (const mark of node.marks) {
        const { summaryManual, ...attrs } = { ...mark.attrs };
        if (summaryManual !== undefined) attrs.manualOverride = summaryManual;
        spans.push({ from: offset, to: offset + node.nodeSize, attrs });
      }
      offset += node.nodeSize;
    } else if (
      node.isInline ||
      (node.type.name === "paragraph" &&
        node !== editorOf(field).state.doc.firstChild)
    )
      offset++;
  });
  return spans;
}

const previous = new WeakMap<HTMLTextAreaElement, string>();
export function replaceSummary(field: HTMLElement, text: string) {
  if (field instanceof HTMLTextAreaElement) {
    previous.set(field, field.value);
    fireEvent.change(field, { target: { value: text } });
  } else
    act(() => {
      editorOf(field).commands.setContent(
        JSON.parse(summaryDocFromPlain(text)),
      );
    });
}

export function appendSummary(field: HTMLElement, text: string) {
  if (field instanceof HTMLTextAreaElement)
    replaceSummary(field, field.value + text);
  else
    act(() => {
      const editor = editorOf(field);
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, {
        type: "text",
        text,
      });
    });
}

export function undoSummary(field: HTMLElement) {
  if (field instanceof HTMLTextAreaElement)
    replaceSummary(field, previous.get(field)!);
  else
    act(() => {
      editorOf(field).commands.undo();
    });
}

export function focusSummaryEnd(field: HTMLElement) {
  act(() => {
    if (field instanceof HTMLTextAreaElement) {
      field.focus();
      field.setSelectionRange(field.value.length, field.value.length);
    } else {
      const editor = editorOf(field);
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.view.focus();
    }
  });
}
