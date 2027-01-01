use super::*;

#[derive(serde::Deserialize)]
struct Case {
    effect: String,
    live: bool,
    raw: String,
    data: Value,
}

impl Case {
    fn setup(&self) -> (FakeRuntime, Start) {
        let rt = detail_runtime();
        let start = match self.effect.as_str() {
            "timeline_consistency" => Start::Multi(multi_args(SCENE)),
            "impact_review" => {
                let mut args = impact_args(&rt, IMPACT_DIFF);
                args.scenes.truncate(1);
                Start::Multi(args)
            }
            _ => {
                let mut args = single_args(SCENE, "hash");
                args.effect_type = self.effect.clone();
                args.live = self.live;
                args.codex_payload_json = CODEX_PAIR.into();
                Start::Single(args)
            }
        };
        (rt, start)
    }
}

#[derive(Clone)]
struct ReplyAi {
    fake: FakeAi,
    raw: String,
    model: String,
}

impl PostEffectAiClient for ReplyAi {
    fn resolve_audit_route(&self, _: &PostEffectAiRequest<'_>) -> PostEffectAiResolvedRoute {
        fake_audit_route(&self.model)
    }

    fn call<'a>(&'a self, request: PostEffectAiRequest<'a>) -> PostEffectAiCallFuture<'a> {
        Box::pin(async move {
            let mut output = self.fake.call(request).await?;
            output.raw_response.clone_from(&self.raw);
            output.detected_model.clone_from(&self.model);
            Ok(output)
        })
    }
}

// 関係の両端は UUID でなく、同じ回の指摘の保存順に置き換えて比較する。
fn snapshot(rt: &FakeRuntime, run: &str) -> Value {
    rt.db
        .with_conn(|conn| {
            let rows = |sql: &str| -> anyhow::Result<Value> {
                let text: String = conn.query_row(sql, [run], |r| r.get(0))?;
                Ok(serde_json::from_str(&text)?)
            };
            Ok(json!({
                "annotations": rows(
                    "SELECT json_group_array(json_array(scene_id, anchor_type, range_start, range_end,
                        text_snapshot, category, persona, severity, content, author_role, status,
                        json(metadata)) ORDER BY rowid)
                     FROM post_effect_annotations WHERE run_id=?1"
                )?,
                "relations": rows(
                    "WITH ann AS (SELECT id, row_number() OVER (ORDER BY rowid) AS pos
                        FROM post_effect_annotations WHERE run_id=?1)
                     SELECT json_group_array(json_array(a.pos, b.pos, r.relation_type, r.direction,
                        r.description, r.status, json(r.metadata)) ORDER BY r.rowid)
                     FROM post_effect_annotation_relations r
                     LEFT JOIN ann a ON a.id=r.annotation_a_id
                     LEFT JOIN ann b ON b.id=r.annotation_b_id WHERE r.run_id=?1"
                )?,
                "lenses": rows(
                    "SELECT json_group_array(json_object('target', target_id, 'type', lens_type,
                        'finding', finding, 'severity', severity, 'metrics', json(metrics)) ORDER BY rowid)
                     FROM scene_lens_data WHERE run_id=?1"
                )?,
            }))
        })
        .unwrap()
}

#[tokio::test]
async fn raw_reply_and_dispatch_save_the_same_rows() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("reply_parity_cases.json")).unwrap();
    let mut non_object_metrics = Vec::new();
    let mut saved_rows = std::collections::BTreeMap::new();
    for case in cases {
        let label = format!("{} live={}: {}", case.effect, case.live, case.raw);
        let (rt, start) = case.setup();
        let (other, args) = case.setup();
        let f = Fixture::new(other, args, AiProvider::Ollama);
        let ai = ReplyAi {
            fake: FakeAi::default(),
            raw: case.raw.clone(),
            model: f.route.model.clone(),
        };
        let result = match start {
            Start::Single(a) => start_post_effect_run(rt.clone(), ai.clone(), a).await,
            Start::Multi(a) => start_post_effect_run_multi(rt.clone(), ai.clone(), a).await,
        }
        .unwrap();
        let run = result.run_id;
        wait_for_terminal(&rt.db, &run).await;
        assert_eq!(ai.fake.calls.load(Ordering::SeqCst), 1, "{label}");
        let status = run_status(&rt, &run);
        let auth = f.start(0);
        f.registry
            .record_post_effect_dispatch_result(
                &f.owner,
                &f.plans[0].key,
                &auth,
                Outcome::Success(PostEffectAiOutput {
                    raw_response: case.raw,
                    detected_model: f.route.model.clone(),
                }),
            )
            .unwrap();
        if case.data.is_null() {
            assert_eq!(status, "failed", "{label}");
            f.registry
                .record_post_effect_failure(&f.owner, Some(&f.plans[0].key), Phase::Parse, "parse")
                .unwrap();
        } else {
            assert_eq!(status, "completed", "{label}");
            let saved = f.save(0, case.data).await.unwrap();
            assert_eq!(
                pair_done(&rt)["annotation_count"],
                saved.saved_count,
                "{label}"
            );
            *saved_rows.entry((case.effect, case.live)).or_insert(0) += saved.saved_count;
        }
        assert_eq!(f.finish().status, status, "{label}");
        let mut current = snapshot(&rt, &run);
        let dispatched = snapshot(&f.host.rt, &f.run);
        // 現行は非 object の指標も保存するが、dispatch は null 以外の非 object を受け付けない。
        for lens in current["lenses"].as_array_mut().unwrap() {
            let metrics = &mut lens["metrics"];
            if !metrics.is_null() && !metrics.is_object() {
                non_object_metrics.push(std::mem::replace(metrics, json!({})));
            }
        }
        assert_eq!(dispatched, current, "{label}");
    }
    assert_eq!(non_object_metrics, [json!([1]), json!(3)]);
    // 両方の経路が 0 件で一致しただけの種類を、合格にしない。
    assert_eq!(saved_rows.len(), 10);
    assert!(saved_rows.values().all(|n| *n > 0), "{saved_rows:?}");
}
