-- 消す行（?2 の ID）が元に入っている最初の世代。要約済みの印があるのに、会話の要約に紐づいて
-- いない行があれば、会話の最初の世代。どちらも無ければ NULL。
WITH doomed AS (
    SELECT m.is_summarized, (
        SELECT min(s.generation) FROM chat_summary_messages l
        JOIN chat_summaries s ON s.id=l.summary_id WHERE l.message_id=m.id AND s.session_id=?1
    ) AS generation
    FROM json_each(?2) d JOIN chat_messages m ON m.id=d.value WHERE m.session_id=?1
)
SELECT CASE WHEN EXISTS(SELECT 1 FROM doomed WHERE is_summarized<>0 AND generation IS NULL)
    THEN (SELECT min(generation) FROM chat_summaries WHERE session_id=?1)
    ELSE (SELECT min(generation) FROM doomed) END
