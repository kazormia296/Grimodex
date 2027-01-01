-- 要約は元の行数と同じ数の行に紐づけて保存する。紐づく行が減った要約のうち、会話ごとに最初の世代を
-- 選ぶ。元の行数が 0 の要約は、削除の有無を調べられないため選ばない。
SELECT session_id, min(generation) FROM chat_summaries c
WHERE (SELECT count(*) FROM chat_summary_messages l WHERE l.summary_id=c.id) < c.source_msg_count
GROUP BY session_id
