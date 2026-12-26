-- The SDK uses completed OM markers in regular history as an observation cursor
-- even after reinitializing thread memory. Keep every other part in SDK order.
WITH messages AS (
    SELECT p.message_id,
           CASE WHEN typeof(p.parts_json)='text' AND json_valid(p.parts_json)
                THEN p.parts_json END AS parts_json
    FROM chat_messages m JOIN mastra_message_parts p ON p.message_id=m.id
    WHERE m.session_id=?1 AND p.run_id IS NULL
      AND p.message_id NOT IN (SELECT value FROM json_each(?2))
), parts AS (
    SELECT p.message_id, j.key AS position, p.parts_json -> j.fullkey AS wire,
           CASE WHEN j.type='object' THEN COALESCE((j.value ->> '$.type') IN (
               'data-om-observation-start','data-om-observation-end','data-om-observation-failed',
               'data-om-buffering-start','data-om-buffering-end','data-om-buffering-failed',
               'data-om-activation','data-om-status','data-om-thread-update'
           ), 0) ELSE 0 END AS marker
    FROM messages p JOIN json_each(p.parts_json,'$.parts') j
    WHERE json_type(p.parts_json,'$.parts')='array'
), replacements AS (
    SELECT message_id,
           '[' || COALESCE(group_concat(wire, ',' ORDER BY position) FILTER (WHERE NOT marker), '') || ']' AS kept
    FROM parts GROUP BY message_id HAVING max(marker)=1
)
UPDATE mastra_message_parts AS p
SET parts_json=json_set(p.parts_json, '$.parts', json(r.kept))
FROM replacements r WHERE p.message_id=r.message_id AND p.run_id IS NULL
