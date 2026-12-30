use super::*;
use crate::narrative_extraction::project_scope_authority::{
    load_live_project_scope_authority_with_scene_bindings, registered_scope::RegisteredScope,
};

#[test]
fn registered_reads_round_trip_the_authority_and_bindings() -> Result<()> {
    let fixture = same_entity_product_fixture_with_shaped_scenes(
        1,
        0,
        5,
        SceneShape {
            character_principals: true,
            ..Default::default()
        },
    )?;
    fixture.authority.with_conn(|conn| {
        conn.execute_batch(
            "UPDATE tree_nodes SET story_time_order='章:一' WHERE id='s000';
             UPDATE tree_nodes SET story_time_order='重複' WHERE id IN ('x00000','x00001');
             UPDATE tree_nodes SET archived_at='2026-09-18T00:00:00Z' WHERE id='x00002';
             UPDATE narrative_scene_scope_bindings SET source_token='sha256:' || hex(zeroblob(32))
              WHERE scene_id='x00003';",
        )?;
        Ok(())
    })?;
    let load = || {
        fixture.authority.with_read_transaction(|conn| {
            load_live_project_scope_authority_with_scene_bindings(
                conn,
                PROJECT,
                &format!("project:scope-authority:{PROJECT}"),
            )
        })
    };
    // A binding can outlive its live mapping, and a mapping can lack a valid binding.
    let copy = RegisteredScope::encode(&load()?).expect("scope fits");
    let decoded = copy.decode()?;
    let expected = load()?;
    let mapped = |id: &str| {
        expected
            .authority
            .mappings
            .iter()
            .any(|mapping| mapping.scene_ref == format!("scene:{id}"))
    };
    assert!(!mapped("x00002") && expected.scene_bindings.contains_key("x00002"));
    assert!(mapped("x00003") && !expected.scene_bindings.contains_key("x00003"));
    assert_eq!(decoded.authority, expected.authority);
    assert_eq!(decoded.scene_bindings, expected.scene_bindings);
    Ok(())
}

#[test]
fn registered_reads_preserve_scene_and_principal_ownership() -> Result<()> {
    let f = same_entity_product_fixture_with_shaped_scenes(
        1,
        0,
        8,
        SceneShape {
            character_principals: true,
            ..Default::default()
        },
    )?;
    f.authority.with_conn(|conn| {
        // Each character is the audience of one Scene and holder of the next.
        conn.execute_batch(
            "INSERT INTO projects (id) VALUES ('other');
             PRAGMA foreign_keys=OFF;
             UPDATE codex_entries SET project_id='other' WHERE id='v01';
             UPDATE codex_entries SET type='location' WHERE id='v04';
             UPDATE tree_nodes SET node_type='note' WHERE id='x00006';
             UPDATE tree_nodes SET project_id='other',parent_id=NULL WHERE id='x00007';
             PRAGMA foreign_keys=ON;",
        )?;
        Ok(())
    })?;
    f.authority.with_read_transaction(|conn| {
        let read = load_live_project_scope_authority_with_scene_bindings(
            conn,
            PROJECT,
            &format!("project:scope-authority:{PROJECT}"),
        )?;
        let decoded = RegisteredScope::capture(&read)?.unwrap().decode()?;
        assert_eq!(decoded.authority, read.authority);
        assert_eq!(decoded.scene_bindings, read.scene_bindings);
        for n in 0..8 {
            let scene = format!("x{n:05}");
            assert_eq!(
                decoded.scene_bindings.contains_key(&scene),
                matches!(n, 2 | 5),
                "{scene}"
            );
            assert_eq!(
                decoded
                    .authority
                    .mappings
                    .iter()
                    .any(|m| m.scene_ref == format!("scene:{scene}")),
                n < 6
            );
        }
        Ok(())
    })
}

mod worker {
    use super::*;
    use crate::narrative_extraction::{
        nir1_entity_relation_index::with_unshared_project_reads,
        project_scope_authority::registered_scope::{COPY_ATTEMPTS, DECODE_ATTEMPTS},
    };

    const SEED: &str = "nir1-alice";
    const FALLBACK: [&str; 5] = ["arena", "mappings", "bindings", "shared", "overflow"];

    fn copy_of(reader: &Nir1GraphReader) -> Option<&RegisteredScope> {
        reader.registration.as_ref()?.scope_copy.as_ref()
    }

    fn assert_unregistered(reader: &Nir1GraphReader) {
        assert!(reader.pending_registration.is_none());
        assert!(reader.registration.is_none());
        assert!(copy_of(reader).is_none());
    }

    fn reopen(f: &Fixture) -> Result<()> {
        f.authority.db().with_conn(|conn| {
            conn.execute_batch("PRAGMA query_only=OFF")?;
            Ok(())
        })
    }

    #[test]
    fn registered_reads_copy_matches_the_same_connection() -> Result<()> {
        let f = Fixture::new()?;
        let reader = f.worker_reader()?;
        let decoded = copy_of(&reader).unwrap().decode()?;
        let original = f.authority.with_read_transaction(|conn| {
            load_live_project_scope_authority_with_scene_bindings(
                conn,
                PROJECT,
                &format!("project:scope-authority:{PROJECT}"),
            )
        })?;
        assert!(!original.authority.mappings.is_empty());
        assert!(!original.scene_bindings.is_empty());
        assert_eq!(decoded.authority, original.authority);
        assert_eq!(decoded.scene_bindings, original.scene_bindings);
        Ok(())
    }

    #[test]
    fn registered_reads_exclude_other_projects() -> Result<()> {
        use crate::narrative_extraction::scene_scope::ensure_scope_registry_in_tx;
        let f = Fixture::new()?;
        let load = || {
            f.authority.with_read_transaction(|conn| {
                load_live_project_scope_authority_with_scene_bindings(
                    conn,
                    PROJECT,
                    &format!("project:scope-authority:{PROJECT}"),
                )
            })
        };
        let original = load()?;
        f.authority.with_conn(|conn| {
            let now = "2026-09-17T00:00:00.000Z";
            conn.execute_batch(
                "INSERT INTO projects (id) VALUES ('other');
                 INSERT INTO tree_nodes (id,project_id,node_type,title,content,sort_order)
                 VALUES ('foreign','other','scene','foreign','{}','a0');",
            )?;
            ensure_scope_registry_in_tx(conn, "other", now)?;
            crate::narrative_extraction::ensure_scene_scope_binding_in_tx(
                conn,
                "other",
                "foreign",
                now,
                crate::narrative_extraction::SceneScopeInit::UnknownRepairOrRestore,
            )?;
            conn.execute(
                "UPDATE narrative_scope_registries SET version=2 WHERE project_id='other'",
                [],
            )?;
            Ok(())
        })?;
        let reader = f.worker_reader()?;
        let decoded = copy_of(&reader).unwrap().decode()?;
        assert_eq!(decoded.authority, original.authority);
        assert_eq!(decoded.scene_bindings, original.scene_bindings);
        drop(reader);
        let response = compare_answers(&f, &graph_request(SEED))?;
        assert_eq!(response.graph.unwrap().edges.len(), 1);
        Ok(())
    }

    #[test]
    fn registered_reads_owned_connection_does_not_copy() -> Result<()> {
        let f = Fixture::new()?;
        COPY_ATTEMPTS.set(0);
        let reader = f.registered_reader()?;
        assert!(copy_of(&reader).is_none());
        assert_eq!(COPY_ATTEMPTS.get(), 0);
        Ok(())
    }

    #[test]
    fn registered_reads_without_a_memo_still_register() -> Result<()> {
        let f = Fixture::new()?;
        COPY_ATTEMPTS.set(0);
        let reader = with_unshared_project_reads(|| f.worker_reader())?;
        assert!(copy_of(&reader).is_none());
        assert_eq!(COPY_ATTEMPTS.get(), 0);
        Ok(())
    }

    #[test]
    fn registered_reads_an_unread_memo_stays_empty() -> Result<()> {
        let f = Fixture::new()?;
        f.authority.with_conn(|conn| {
            conn.execute("DELETE FROM narrative_proposal_decisions", [])?;
            Ok(())
        })?;
        f.republish_graph_index()?;
        COPY_ATTEMPTS.set(0);
        let (reader, reads) = project_read_probe::recording(|| f.worker_reader());
        assert!(copy_of(&reader?).is_none());
        assert!(!reads.contains_key(&project_read_probe::Read::AuthorityTree));
        assert_eq!(COPY_ATTEMPTS.get(), 0);
        Ok(())
    }

    fn check_rejection(f: &Fixture, expected: Nir1GraphRegistrationStage) -> Result<()> {
        use crate::narrative_extraction::nir1_entity_relation_index::is_complete_registered_with_control;
        // The diagnostic stage advances to PostflightIdentity even on Ok(false).
        f.authority.with_conn_mut(|conn| {
            let complete = is_complete_registered_with_control(
                conn,
                PROJECT,
                INDEX_KEY,
                &mut RegistrationOwner,
            )?;
            assert_eq!(
                complete,
                expected != Nir1GraphRegistrationStage::SemanticIndex
            );
            if complete {
                assert_eq!(
                    candidates::verify_complete_source_index(
                        conn,
                        PROJECT,
                        &mut RegistrationOwner
                    )?,
                    expected != Nir1GraphRegistrationStage::SourceIndex
                );
            }
            Ok(())
        })?;
        let mut reader = f.open_worker_reader()?;
        let mut stage = Nir1GraphRegistrationStage::Maintenance;
        COPY_ATTEMPTS.set(0);
        let result = reader.register_with_worker_maintenance_diagnostic(
            PROJECT,
            &mut stage,
            |op| {
                op();
                true
            },
            || false,
        );
        assert_eq!(COPY_ATTEMPTS.get(), 1);
        assert_eq!(stage, Nir1GraphRegistrationStage::PostflightIdentity);
        if expected == Nir1GraphRegistrationStage::PostflightIdentity {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("SCRATCH_SEAL_FAILED"));
        } else {
            assert!(!result?);
        }
        assert_unregistered(&reader);
        Ok(())
    }

    #[test]
    fn registered_reads_drop_the_copy_on_an_incomplete_registration() -> Result<()> {
        let f = novel_fixture(5, 1, ReviewMode::Scene)?.fixture;
        f.authority.with_conn(|conn| {
            assert_eq!(
                conn.execute(
                    "DELETE FROM narrative_proposal_decisions WHERE revision_id=(
                    SELECT revision_id FROM narrative_proposal_decisions LIMIT 1)",
                    [],
                )?,
                1
            );
            Ok(())
        })?;
        check_rejection(&f, Nir1GraphRegistrationStage::SemanticIndex)
    }

    #[test]
    fn registered_reads_drop_the_copy_on_a_source_index_refusal() -> Result<()> {
        let f = novel_fixture(5, 1, ReviewMode::Scene)?.fixture;
        f.authority.with_conn(|conn| {
            conn.execute(
                "INSERT INTO narrative_dependency_edges
                    (id,project_id,consumer_kind,consumer_key,source_object_identity,read_set_json,created_at)
                 VALUES ('extra',?1,'proposal-revision',?2,'codex:unlisted','[]','2026-09-22T00:00:00Z')",
                params![PROJECT, f.revision],
            )?;
            Ok(())
        })?;
        // Publish the remaining qualified revisions, not the changed revision.
        f.republish_graph_index()?;
        check_rejection(&f, Nir1GraphRegistrationStage::SourceIndex)
    }

    #[test]
    fn registered_reads_drop_the_copy_on_a_failed_seal() -> Result<()> {
        check_rejection(
            &Fixture::new()?,
            Nir1GraphRegistrationStage::PostflightIdentity,
        )
    }

    fn answer(
        f: &Fixture,
        request: &Nir1GraphRequest,
        fault: &'static str,
    ) -> Result<Nir1GraphResponse> {
        reopen(f)?;
        let mut reader = with_copy_fault(fault, || f.worker_reader())?;
        assert_eq!(copy_of(&reader).is_some(), fault.is_empty(), "{fault}");
        reader.query_for_worker_with_maintenance_deadline(request, DEADLINE)
    }

    fn compare_answers(f: &Fixture, request: &Nir1GraphRequest) -> Result<Nir1GraphResponse> {
        let copied = answer(f, request, "")?;
        let expected = serde_json::to_value(&copied)?;
        assert_eq!(
            serde_json::to_value(answer(f, request, "arena")?)?,
            expected
        );
        let old = with_unshared_reads(|| answer(f, request, "arena"))?;
        assert_eq!(serde_json::to_value(old)?, expected);
        Ok(copied)
    }

    #[test]
    fn registered_reads_match_shared_and_per_revision_answers() -> Result<()> {
        let mut compared = 0;
        assert_eq!(cq_opt::shapes().len(), SHAPES_COUNT);
        for shape in cq_opt::shapes() {
            let f = (shape.build)()?;
            for (_, request) in cq_opt::request_variants() {
                compare_answers(&f, &request)?;
                compared += 1;
            }
        }
        assert_eq!(compared, 90);
        for mode in [ReviewMode::Scene, ReviewMode::Fixed] {
            let novel = novel_fixture(10, 5, mode)?;
            for seed in ["m1", "m2", "m3", "m5", "c01"] {
                compare_answers(&novel.fixture, &request_for(seed, "nir1"))?;
                compared += 1;
            }
        }
        assert_eq!(compared, 100);
        Ok(())
    }

    #[test]
    fn registered_reads_keep_pages_and_bytes_and_reduce_rows_and_steps() -> Result<()> {
        let f = novel_fixture(10, 5, ReviewMode::Scene)?.fixture;
        for seed in ["m5", "m1"] {
            let request = request_for(seed, "nir1");
            let measure = |fault| -> Result<_> {
                DECODE_ATTEMPTS.set(0);
                LAST_QUERY_ROWS.take();
                LAST_QUERY_PAGES.take();
                LAST_QUERY_BYTES.take();
                LAST_QUERY_SQL_STEPS.take();
                let response = answer(&f, &request, fault)?;
                assert_eq!(response.status, "available");
                assert_eq!(DECODE_ATTEMPTS.get(), usize::from(fault.is_empty()));
                let charge = (
                    LAST_QUERY_ROWS.take().unwrap(),
                    LAST_QUERY_PAGES.take().unwrap(),
                    LAST_QUERY_BYTES.take().unwrap(),
                );
                Ok((charge, LAST_QUERY_SQL_STEPS.take().unwrap()))
            };
            let (before, previous_steps) = measure("arena")?;
            let (after, steps) = measure("")?;
            eprintln!("{seed}: (rows, pages, bytes) {before:?} -> {after:?}; steps {previous_steps} -> {steps}");
            assert!(after.0 < before.0);
            assert_eq!((before.1, before.2), (after.1, after.2));
            assert!(steps < previous_steps);
            let (_, reads) = project_reads_of(&f, seed, false)?;
            use project_read_probe::Read;
            assert_eq!(
                reads,
                BTreeMap::from([
                    (Read::CurrentEpoch, 1),
                    (Read::QueryScene, 1),
                    (Read::QueryViewpoint, 1)
                ])
            );
        }
        Ok(())
    }

    #[test]
    fn registered_reads_fallback_charges_the_project_rows_once() -> Result<()> {
        let f = budget_fixture(BUDGET_REVISIONS, 0)?;
        let (total, shared, scope) = rows_charged_by_the_seed_query(&f)?;
        assert!(shared > scope && scope > 0);
        let request = graph_request(SEED);
        LAST_QUERY_ROWS.take();
        let copied = answer(&f, &request, "")?;
        assert_eq!(copied.status, "available");
        assert_eq!(LAST_QUERY_ROWS.take(), Some(total - scope));
        let expected = serde_json::to_value(copied)?;
        for fault in FALLBACK {
            LAST_QUERY_ROWS.take();
            let fallback = answer(&f, &request, fault)?;
            assert_eq!(LAST_QUERY_ROWS.take(), Some(total), "{fault}");
            assert_eq!(serde_json::to_value(fallback)?, expected, "{fault}");
        }
        Ok(())
    }

    #[test]
    fn registered_reads_keep_the_record_limit_on_actual_reads() -> Result<()> {
        let (base, _, scope) =
            rows_charged_by_the_seed_query(&budget_fixture(BUDGET_REVISIONS, 0)?)?;
        for rows in [2048, 2049] {
            let f = budget_fixture(BUDGET_REVISIONS, rows - (base - scope))?;
            let (total, _, supplied) = rows_charged_by_the_seed_query(&f)?;
            assert_eq!(total - supplied, rows);
            DECODE_ATTEMPTS.set(0);
            LAST_QUERY_ROWS.take();
            let copied = answer(&f, &graph_request(SEED), "")?;
            assert_eq!(DECODE_ATTEMPTS.get(), 1);
            if rows == 2048 {
                assert_eq!(copied.status, "available", "{:?}", copied.reason);
                assert_eq!(LAST_QUERY_ROWS.take(), Some(rows));
                assert_eq!(copied.graph.unwrap().edges.len(), BUDGET_REVISIONS);
            } else {
                assert_eq!(copied.status, "unavailable");
                assert!(copied.reason.unwrap().contains("record-limit"));
                assert!(copied.graph.is_none());
            }
        }
        Ok(())
    }

    #[test]
    fn registered_reads_only_a_successful_decode_exempts_scope_rows() -> Result<()> {
        // Tree, bindings and two character principals alone exceed 2,048 rows.
        let f = same_entity_product_fixture_with_shaped_scenes(
            1,
            0,
            520,
            SceneShape {
                character_principals: true,
                ..Default::default()
            },
        )?;
        let request = request_for("v00", "nir1");
        for fault in ["", "decode", "arena"] {
            reopen(&f)?;
            let mut reader = with_copy_fault(fault, || f.worker_reader())?;
            DECODE_ATTEMPTS.set(0);
            let response = with_copy_fault(fault, || {
                reader.query_for_worker_with_maintenance_deadline(&request, LARGE_N_LEASE)
            })?;
            assert_eq!(DECODE_ATTEMPTS.get(), usize::from(fault != "arena"));
            if fault.is_empty() {
                assert_eq!(response.status, "available", "{:?}", response.reason);
            } else {
                assert_unavailable(
                    &response,
                    "query-worker-work-disclosure-record-limit-pre-cleanup-work-failed-disclosure-record-limit",
                );
            }
        }
        Ok(())
    }

    #[test]
    fn registered_reads_skip_decode_for_mismatch_missing_seed_and_cancellation() -> Result<()> {
        let f = Fixture::new()?;
        let mut reader = f.worker_reader()?;
        assert!(copy_of(&reader).is_some());
        DECODE_ATTEMPTS.set(0);
        let mut other = graph_request(SEED);
        other.project_id = "other".into();
        let response = reader.query_for_worker_with_maintenance_deadline(&other, DEADLINE)?;
        assert_unavailable(&response, "registration-project-mismatch");
        let response = reader
            .query_for_worker_with_maintenance_deadline(&graph_request("missing"), DEADLINE)?;
        assert_unavailable(&response, "seed-not-found");
        assert!(copy_of(&reader).is_some());
        reader.cancellation().cancel();
        let response =
            reader.query_for_worker_with_maintenance_deadline(&graph_request(SEED), DEADLINE)?;
        assert_unavailable(&response, "reader-unavailable");
        assert_eq!(DECODE_ATTEMPTS.get(), 0);
        Ok(())
    }

    #[test]
    fn registered_reads_decode_error_refuses_without_rereading() -> Result<()> {
        let f = Fixture::new()?;
        let mut reader = f.worker_reader()?;
        assert!(copy_of(&reader).is_some());
        DECODE_ATTEMPTS.set(0);
        let (response, reads) = project_read_probe::recording(|| {
            with_copy_fault("decode", || {
                reader.query_for_worker_with_maintenance_deadline(&graph_request(SEED), DEADLINE)
            })
        });
        assert_unavailable(
            &response?,
            "query-worker-work-other-pre-cleanup-work-failed-other",
        );
        assert_eq!(DECODE_ATTEMPTS.get(), 1);
        assert!(reads.is_empty(), "{reads:?}");
        Ok(())
    }

    #[test]
    fn registered_reads_allocation_and_overflow_fall_back_to_the_same_graph() -> Result<()> {
        let f = Fixture::new()?;
        let request = graph_request(SEED);
        let expected = compare_answers(&f, &request)?;
        assert_eq!(expected.status, "available");
        assert_eq!(expected.graph.as_ref().unwrap().nodes.len(), 2);
        for fault in &FALLBACK[1..] {
            let actual = answer(&f, &request, fault)?;
            assert_eq!(
                serde_json::to_value(actual)?,
                serde_json::to_value(&expected)?,
                "{fault}"
            );
        }
        Ok(())
    }

    #[test]
    fn registered_reads_identity_and_serde_fail_registration() -> Result<()> {
        for fault in ["identity", "serde"] {
            let f = Fixture::new()?;
            let mut reader = f.open_worker_reader()?;
            let error = with_copy_fault(fault, || {
                reader.register_with_worker_maintenance(PROJECT, || true)
            })
            .unwrap_err();
            assert!(error
                .to_string()
                .contains(&format!("NIR1_GRAPH_SCOPE_COPY_{}", fault.to_uppercase())));
            assert!(!error.to_string().contains(PROJECT));
            assert_unregistered(&reader);
        }
        Ok(())
    }

    fn drift(sql: &str) -> Result<()> {
        let f = Fixture::new()?;
        let mut reader = f.worker_reader()?;
        assert!(copy_of(&reader).is_some());
        let other = Connection::open(f.authority.path().join("grimodex.db"))?;
        let before = ReadIdentity::read_unpinned(&other)?;
        other.execute_batch(sql)?;
        assert_ne!(ReadIdentity::read_unpinned(&other)?, before);
        DECODE_ATTEMPTS.set(0);
        assert_drift(&mut reader)?;
        assert_eq!(DECODE_ATTEMPTS.get(), 0);
        Ok(())
    }

    fn assert_drift(reader: &mut Nir1GraphReader) -> Result<()> {
        let response =
            reader.query_for_worker_with_maintenance_deadline(&graph_request(SEED), DEADLINE)?;
        assert_unavailable(&response, "registration-drift");
        assert_unregistered(reader);
        Ok(())
    }

    #[test]
    fn registered_reads_drift_projects() -> Result<()> {
        drift("UPDATE projects SET title='changed' WHERE id='default-project'")
    }

    #[test]
    fn registered_reads_drift_tree_nodes() -> Result<()> {
        drift("UPDATE tree_nodes SET sort_order='a3' WHERE id='a3-source'")
    }

    #[test]
    fn registered_reads_drift_scene_bindings() -> Result<()> {
        drift("UPDATE narrative_scene_scope_bindings SET version=version+1 WHERE scene_id='a3-source'")
    }

    #[test]
    fn registered_reads_drift_registries() -> Result<()> {
        drift("UPDATE narrative_scope_registries SET version=version+1 WHERE project_id='default-project'")
    }

    #[test]
    fn registered_reads_drift_codex_entries() -> Result<()> {
        drift("UPDATE codex_entries SET summary='changed' WHERE id='nir1-alice'")
    }

    #[test]
    fn registered_reads_drift_semantic_epochs() -> Result<()> {
        drift("UPDATE narrative_semantic_epochs SET created_at='2026-10-15T01:00:00Z'")
    }

    #[test]
    fn registered_reads_drift_schema() -> Result<()> {
        drift("CREATE TABLE added_after_registration(id TEXT)")
    }

    #[test]
    fn registered_reads_drift_lineage() -> Result<()> {
        drift("UPDATE grimodex_db_lineage SET id='0123456789abcdef0123456789abcdef'")
    }

    #[test]
    fn registered_reads_discard_a_result_after_an_in_snapshot_commit() -> Result<()> {
        use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
        let f = Fixture::new()?;
        let mut reader = f.worker_reader()?;
        assert!(copy_of(&reader).is_some());
        let path = f.authority.path().join("grimodex.db");
        let committed = Arc::new(AtomicBool::new(false));
        let done = Arc::clone(&committed);
        f.authority.with_conn_mut(|conn| {
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(
                    ctx.action,
                    AuthAction::Read {
                        table_name: "narrative_dependency_edges",
                        ..
                    }
                ) && !done.load(Ordering::SeqCst)
                {
                    let result = Connection::open(&path).and_then(|other| {
                        other.busy_timeout(Duration::ZERO)?;
                        other.execute(
                            "UPDATE projects SET title='snapshot' WHERE id='default-project'",
                            [],
                        )
                    });
                    done.store(matches!(result, Ok(1)), Ordering::SeqCst);
                }
                Authorization::Allow
            }))?;
            Ok(())
        })?;
        DECODE_ATTEMPTS.set(0);
        let response =
            reader.query_for_worker_with_maintenance_deadline(&graph_request(SEED), DEADLINE)?;
        assert_eq!(DECODE_ATTEMPTS.get(), 1);
        assert!(
            committed.load(Ordering::SeqCst),
            "external commit must have succeeded"
        );
        assert_unavailable(&response, "registration-drift");
        assert_unregistered(&reader);
        Ok(())
    }

    fn check_disclosure(f: &Fixture, scene: &str, reason: Option<&str>) -> Result<()> {
        let request = request_for(SEED, scene);
        let outcome = f.authority.with_read_transaction(|conn| {
            evaluate_nir1_entity_relation_disclosure_for_graph(
                conn,
                PROJECT,
                &f.revision,
                scene,
                None,
            )
        })?;
        match outcome {
            Nir1EntityRelationDisclosureRead::Eligible(_) => assert_eq!(reason, None),
            Nir1EntityRelationDisclosureRead::Unavailable { reason: actual } => {
                assert_eq!(Some(actual.as_str()), reason)
            }
        }
        let answer = compare_answers(f, &request)?;
        assert_eq!(answer.status, "available");
        let graph = answer.graph.unwrap();
        assert_eq!(
            (graph.nodes.len(), graph.edges.len()),
            if reason.is_some() { (0, 0) } else { (2, 1) }
        );
        Ok(())
    }

    #[test]
    fn registered_reads_admit_only_anchors_strictly_before() -> Result<()> {
        let f = Fixture::new()?;
        f.authority.with_read_transaction(|conn| {
            let read = load_live_project_scope_authority_with_scene_bindings(
                conn,
                PROJECT,
                &format!("project:scope-authority:{PROJECT}"),
            )?;
            let rank = |scene: &str| {
                read.authority
                    .mappings
                    .iter()
                    .find(|m| m.scene_ref == scene)
                    .unwrap()
                    .reading_rank
            };
            assert_eq!(rank("scene:a3-source") + 1, rank("scene:nir1"));
            Ok(())
        })?;
        check_disclosure(&f, "nir1", None)?;
        check_disclosure(&f, "a3-source", Some("a3-reading-before-query-violation"))
    }

    fn different_holder() -> Result<Fixture> {
        let mut f = Fixture::new()?;
        let db = f.authority.db();
        let b = db
            .with_read_transaction(|conn| read_narrative_scene_scope(conn, PROJECT, "a3-source"))?
            .binding;
        update_narrative_scene_scope(
            db,
            NarrativeSceneScopeUpdatePayload {
                project_id: PROJECT.into(),
                scene_id: "a3-source".into(),
                request_id: "holder-request".into(),
                session_id: "holder-session".into(),
                event_uid: "holder-event".into(),
                base_version: b.version,
                updated_at: "2026-09-17T00:00:06.000Z".into(),
                scope: NarrativeSceneScopeUpdateV1 {
                    schema_version: b.schema_version,
                    compatibility_marker: b.compatibility_marker,
                    query_identity: b.query_identity,
                    material_constraint: b.material_constraint,
                    knowledge_holder: NarrativeScopePrincipalV1::Character {
                        reference: SEED.into(),
                    },
                    audience: b.audience,
                },
            },
        )?;
        run_incremental_freshness_cycle(db)?;
        let mut typed = request(db);
        seed_scope_edits(&mut typed.bundle);
        crate::narrative_extraction::nir1_entity_relation::tests::rebind_scope_tokens(
            db, &mut typed,
        )?;
        let created = create_nir1_entity_relation_revision(db, typed)?;
        approve_typed_revision(db, "nir1-run", &created)?;
        f.revision = created["revisionId"].as_str().unwrap().to_owned();
        f.republish_graph_index()?;
        Ok(f)
    }

    #[test]
    fn registered_reads_match_scope_holder() -> Result<()> {
        check_disclosure(&Fixture::new()?, "nir1", None)?;
        check_disclosure(
            &different_holder()?,
            "nir1",
            Some("a3-material-scope-mismatch"),
        )
    }

    #[cfg(all(feature = "nir1-c-query-test-seam", target_os = "linux"))]
    #[test]
    #[ignore = "requires a worker built with nir1-c-query-test-seam"]
    fn registered_reads_real_worker_retires_after_decode_oom() -> Result<()> {
        let f = Fixture::new()?;
        let path = f.authority.path().join("decode-oom");
        // with_real_worker also requires exit, EOF and reader join before claim reloan.
        with_real_worker(&f, |owner| {
            owner.scope_copy_for_test = Some(("decode-oom", path.clone()));
            owner.prepare(PROJECT)?;
            assert_eq!(std::fs::read_to_string(&path)?, "present\n");
            let error = owner
                .query_once(&graph_request(SEED))
                .err()
                .expect("no result lease");
            let text = format!("{error:#}");
            assert!(
                text.contains("NIR1_GRAPH_WORKER_PIPE_TRUNCATED")
                    || text.contains("NIR1_GRAPH_QUERY_DEADLINE_NO_TIMELY_FRAME"),
                "{text}"
            );
            assert!(!text.contains("NIR1_GRAPH_WORKER_CLEANUP_UNPROVED"));
            assert!(owner.abnormal_exit_observed_for_test());
            assert_eq!(owner.abnormal_exit_code_for_test(), None);
            assert_eq!(owner.abnormal_exit_signal_for_test(), Some(libc::SIGABRT));
            Ok(())
        })
    }

    #[cfg(feature = "nir1-c-query-test-seam")]
    fn child_answer(f: &Fixture, scene: &str, fault: &'static str) -> Result<serde_json::Value> {
        let mut answer = None;
        let path = f.authority.path().join(format!("copy-{fault}"));
        with_real_worker(f, |owner| {
            owner.scope_copy_for_test = Some((fault, path.clone()));
            owner.prepare(PROJECT)?;
            let response = owner
                .query_projected(&request_for(SEED, scene), &AtomicBool::new(false))?
                .into_response();
            assert_eq!(response.status, "available");
            answer = Some(serde_json::to_value(response)?);
            Ok(())
        })?;
        let marker = std::fs::read_to_string(path)?;
        if fault.is_empty() {
            assert_eq!(marker, "present\ndecoded\n");
        } else {
            assert_eq!(marker, format!("absent:{fault}"));
        }
        Ok(answer.unwrap())
    }

    #[cfg(feature = "nir1-c-query-test-seam")]
    #[test]
    #[ignore = "requires a worker built with nir1-c-query-test-seam"]
    fn registered_reads_real_worker_preserves_the_answer_without_a_copy() -> Result<()> {
        let f = Fixture::new()?;
        let expected = child_answer(&f, "nir1", "")?;
        assert_eq!(expected["graph"]["nodes"].as_array().unwrap().len(), 2);
        for fault in FALLBACK {
            assert_eq!(child_answer(&f, "nir1", fault)?, expected, "{fault}");
        }
        Ok(())
    }

    #[cfg(feature = "nir1-c-query-test-seam")]
    #[test]
    #[ignore = "requires a worker built with nir1-c-query-test-seam"]
    fn registered_reads_real_worker_checks_order_and_holder() -> Result<()> {
        let normal = Fixture::new()?;
        let mismatch = different_holder()?;
        for (f, scene, nodes) in [
            (&normal, "nir1", 2),
            (&normal, "a3-source", 0),
            (&mismatch, "nir1", 0),
        ] {
            let request = request_for(SEED, scene);
            let expected = compare_answers(f, &request)?;
            assert_eq!(expected.graph.as_ref().unwrap().nodes.len(), nodes);
            let expected = through_the_frame(&expected)?;
            for fault in ["", "arena"] {
                assert_eq!(child_answer(f, scene, fault)?, expected);
            }
        }
        Ok(())
    }

    #[cfg(feature = "nir1-c-query-test-seam")]
    #[test]
    #[ignore = "requires a worker built with nir1-c-query-test-seam"]
    fn registered_reads_real_worker_failure_is_local_to_preparation() -> Result<()> {
        for fault in ["identity", "serde"] {
            let f = Fixture::new()?;
            let path = f.authority.path().join("copy-refusal");
            with_real_worker(&f, |owner| {
                owner.scope_copy_for_test = Some((fault, path.clone()));
                assert!(owner.prepare(PROJECT).is_err());
                assert_eq!(std::fs::read_to_string(&path)?, format!("absent:{fault}"));
                Ok(())
            })?;
            let db = f.authority.db();
            crate::scene_body::save_scene_body_bundle(
                db,
                serde_json::from_value(serde_json::json!({
                    "sceneId":"a3-future", "projectId":PROJECT, "requestId":"save-request", "sessionId":"save-session", "eventUid":"save-event",
                    "origin":"human", "includeSidecars":false, "updatedAt":"2026-10-19T00:00:00.000Z",
                    "contentJson":r#"{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"lighthouse"}]}]}"#,
                    "charCount":10,"unplacedBeatsDoc":"[]", "authorshipSpans":[],"foreshadowSetups":[],"foreshadowPayoffs":[],"foreshadowBaseVersions":{},"annotationAnchors":[],"beatMentions":[],"beatPovOverrides":[],"docContentSize":12
                }))?,
            )?;
            let rows = db.search_fts(PROJECT, "lighthouse", "scenes", 10)?;
            assert_eq!(rows[0]["id"], "a3-future");
            run_incremental_freshness_cycle(db)?;
            f.republish_graph_index()?;
            child_answer(&f, "nir1", "")?;
        }
        Ok(())
    }
}
