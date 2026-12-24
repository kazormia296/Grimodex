# 文脈の記録の書き手の判断（Codex 文脈の記録）

## 判断

- 文脈の記録の完了と失敗（`narrative_extraction_tasks`・`narrative_extraction_attempts`・`narrative_extraction_runs` への UPDATE）は、`narrative_extraction/codex_context.rs` から直接書く。理由：記録の行・成果物・task と attempt の完了を、同じ取引で書く必要があるため。既存の finish・fail の口を通す形へ替えるには、保存の境界を組み直すことになり、この変更では行わない。許すのは、`codex_context.rs` のこの 3 表への path だけ（`scripts/quality/validate-native-writer-ownership.mjs` の `TABLE_EXACT_WRITERS`）。
- 文脈の記録の本文の表（`narrative_codex_context_texts`）と消去の印の表（`narrative_codex_context_clear_marks`）への書込みは、`codex_context.rs`（書込み）と `domain_writes.rs`（作品の削除の cascade）だけに許す。
- 書き手の台帳での対応：本文の書込みは `narrative.workflow.finish-task` の操作に、消去の印は `codex.delete.renderer` の操作に入れる。消去の関数（`clear_codex_context_for_entry`・`clear_codex_context_for_run`）は、今の製品の経路からはまだ呼ばれていない。経路を繋ぐ時に、この対応を見直す。
