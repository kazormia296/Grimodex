import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { ForeshadowSetupMark } from "./marks/ForeshadowSetupMark";
import { ForeshadowPayoffMark } from "./marks/ForeshadowPayoffMark";

export function createBodyTestEditor() {
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit,
      ForeshadowSetupMark,
      ForeshadowPayoffMark,
      AuthorshipMark,
    ],
    content: "<p>Test prose.</p>",
  });
}
