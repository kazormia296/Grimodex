-- Collect source IDs and time cursors only. The different rows can cover different batches.
WITH generations AS (
    SELECT (origin_type='initial' AND generation_count=0 AND superseded_by IS NULL) AS initial_head,
           observed_message_ids_json, last_observed_at, buffered_message_ids_json,
           last_buffered_at_time, buffered_observation_chunks_json,
           (active_observations<>'' OR observation_token_count>0 OR total_tokens_observed>0
               OR COALESCE(buffered_reflection,'')<>'') AS has_observations,
           (COALESCE(buffered_observations,'')<>'' OR COALESCE(buffered_observation_tokens,0)>0)
               AS has_legacy_buffer,
           (is_observing OR is_buffering_observation OR is_reflecting OR is_buffering_reflection)
               AS in_progress
    FROM mastra_observational_memory WHERE scope='thread' AND thread_id=?1
), evidence(ids, boundary) AS (
    SELECT observed_message_ids_json, last_observed_at FROM generations
    WHERE has_observations OR last_observed_at IS NOT NULL
       OR COALESCE(json(observed_message_ids_json),'[]')<>'[]'
    UNION ALL
    SELECT buffered_message_ids_json, last_buffered_at_time FROM generations
    WHERE has_legacy_buffer OR last_buffered_at_time IS NOT NULL
       OR COALESCE(json(buffered_message_ids_json),'[]')<>'[]'
    UNION ALL
    -- Current SDK buffering keeps source IDs on each chunk. An unreadable
    -- legacy shape contributes an unknown source instead of silently vanishing.
    SELECT CASE WHEN c.type='object' THEN c.value -> '$.messageIds' END,
           CASE WHEN c.type='object' THEN c.value ->> '$.lastObservedAt' END
    FROM generations g JOIN json_each(
        CASE WHEN g.buffered_observation_chunks_json IS NULL THEN '[]'
             WHEN json_type(g.buffered_observation_chunks_json)='array'
                 THEN g.buffered_observation_chunks_json ELSE '[null]' END
    ) c
    UNION ALL
    SELECT NULL, NULL FROM generations
    -- The synchronous observer does not set is_observing before its first send.
    -- Its empty initial head must disappear so a late commit cannot publish to it.
    WHERE in_progress OR (initial_head AND NOT has_observations AND NOT has_legacy_buffer
        AND last_observed_at IS NULL AND last_buffered_at_time IS NULL
        AND COALESCE(json(observed_message_ids_json),'[]')='[]'
        AND COALESCE(json(buffered_message_ids_json),'[]')='[]'
        AND COALESCE(json(buffered_observation_chunks_json),'[]')='[]')
    UNION ALL
    SELECT CASE WHEN json_type(metadata_json,'$.mastra.om.lastObservedMessageCursor.id')='text'
                THEN json_array(json_extract(metadata_json,'$.mastra.om.lastObservedMessageCursor.id')) END,
           COALESCE(json_extract(metadata_json,'$.mastra.om.lastObservedMessageCursor.createdAt'),
                    json_extract(metadata_json,'$.mastra.om.lastObservedAt'))
    FROM mastra_thread_metadata
    WHERE session_id=?1 AND json_type(metadata_json,'$.mastra.om') IS NOT NULL
      AND (metadata_json -> '$.mastra.om')<>'{}'
    UNION ALL
    SELECT NULL, json_extract(metadata_json,'$.mastra.om.lastObservedAt')
    FROM mastra_thread_metadata WHERE session_id=?1
      AND json_extract(metadata_json,'$.mastra.om.lastObservedMessageCursor.createdAt') IS NOT NULL
      AND json_extract(metadata_json,'$.mastra.om.lastObservedAt') IS NOT NULL
)
SELECT CASE WHEN ids IS NULL OR typeof(ids)='text' THEN ids ELSE 'null' END,
       CASE WHEN boundary IS NULL OR typeof(boundary)='text' THEN boundary ELSE '' END
FROM evidence
