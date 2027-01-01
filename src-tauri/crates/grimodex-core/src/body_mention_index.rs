//! 本文の言及の索引が、項目の作り直しと版の復元を見分けるための値。

use rusqlite::{params, Connection};

/// renderer（`bodyMentionIndexState.ts`）が、走査済みの印の指紋に含める設定の鍵。
pub const BODY_MENTION_GENERATION_KEY: &str = "internal.codex.bodyMentionGeneration";

/// 項目の行を入れる取引と、本文か項目の範囲の版の復元の取引の中で、作品の世代の値を変える。
///
/// 項目を削除すると、その項目の言及の行も消える。同じ id と呼び名で入れ直すと、
/// 呼び名の組は走査した時と同じになり、印だけでは言及が欠けたことが分からない。
/// 値は毎回変わるので、入れ直しをまたいだ走査の印も、後から有効にならない。
pub fn renew_body_mention_generation_in_tx(
    conn: &Connection,
    project_id: &str,
) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "INSERT INTO project_settings (project_id, key, value)
         VALUES (?1, ?2, lower(hex(randomblob(16))))
         ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value",
    )?
    .execute(params![project_id, BODY_MENTION_GENERATION_KEY])?;
    Ok(())
}
