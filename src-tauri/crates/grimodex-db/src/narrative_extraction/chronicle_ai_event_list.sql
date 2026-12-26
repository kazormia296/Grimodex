-- 年表の AI 抽出を通って取り込まれた出来事（?1 = project_id）。
-- events は結ばない（取り消した出来事の行も残す）。撤回は別の行なので、作成の行（normal）だけを読む。
-- executionMode が 'ai' の run だけ。無い run と壊れた spec_json の run は含めない。
SELECT a.applied_entity_id, a.created_at, c.status = 'undone'
  FROM narrative_proposal_applications a
  JOIN narrative_apply_commits c ON c.id = a.commit_id AND c.project_id = ?1
  JOIN narrative_extraction_runs r ON r.id = c.run_id AND r.project_id = c.project_id
 WHERE a.application_kind = 'normal'
   AND a.applied_entity_kind = 'event'
   AND c.status IN ('applied', 'redone', 'undone')
   AND r.surface_path_id = 'chronicle.extract'
   AND CASE WHEN json_valid(r.spec_json)
            THEN json_extract(r.spec_json, '$.executionMode') = 'ai'
            ELSE 0 END
 ORDER BY a.created_at, a.id
