use super::*;
use crate::{
    consistency_candidates, finding_candidates, impact_candidates, intra_candidates,
    typo_candidates, SceneResult,
};

impl Scene {
    pub(super) fn candidates(
        &self,
        parsed: Value,
        model: &str,
        material: Option<&str>,
    ) -> Result<SceneResult, PostEffectReject> {
        let rows = rows(&self.context.effect_type, parsed)?;
        convert(&self.context, &self.input, rows, model, material)
    }
}

pub(super) fn rows(effect: &str, parsed: Value) -> Result<Vec<Value>, PostEffectReject> {
    let field = match effect {
        "consistency" => "violations",
        "intra_scene_consistency" => "pairs",
        "typo_detection" => "issues",
        "review" | "timeline_consistency" | "intent_drift" => "findings",
        "pseudo_comment" => "comments",
        "impact_review" => "judgments",
        "meta_structure" => "lenses",
        _ => return Err(InvalidResult),
    };
    let Value::Object(mut object) = parsed else {
        return Err(InvalidResult);
    };
    let Some(Value::Array(rows)) = object.remove(field) else {
        return Err(InvalidResult);
    };
    if !object.is_empty() || !rows.iter().all(|row| valid_row(effect, row)) {
        return Err(InvalidResult);
    }
    Ok(rows)
}

pub(super) fn convert(
    context: &PostEffectAuditContext,
    input: &ScenePayload,
    rows: Vec<Value>,
    model: &str,
    material: Option<&str>,
) -> Result<SceneResult, PostEffectReject> {
    let model = model.to_owned();
    Ok(match context.effect_type.as_str() {
        "consistency" => {
            let codex = material.ok_or(InvalidResult)?;
            SceneResult::Consistency(
                consistency_candidates(&context.run_id, &input.scene_id, codex, model, rows),
                codex != input.codex_payload_json,
            )
        }
        "intra_scene_consistency" => {
            SceneResult::Intra(intra_candidates(&input.scene_id, model, rows))
        }
        "typo_detection" => SceneResult::Typo(typo_candidates(model, rows)),
        "review" => SceneResult::Review(finding_candidates(model, rows)),
        "timeline_consistency" => SceneResult::Timeline(finding_candidates(model, rows)),
        "impact_review" => {
            let diff =
                serde_json::from_str(material.ok_or(InvalidResult)?).map_err(|_| InvalidResult)?;
            SceneResult::Impact(impact_candidates(diff, model, rows))
        }
        "meta_structure" => SceneResult::Structure(rows),
        _ => return Err(InvalidResult),
    })
}

fn valid_row(effect: &str, row: &Value) -> bool {
    let strings = |value: &Value, fields: &[&str]| {
        fields
            .iter()
            .all(|key| value[*key].is_null() || value[*key].is_string())
    };
    let anchor =
        |value: &Value| value["found_text"].is_string() && strings(value, &["found_context"]);
    if !row.is_object()
        || !strings(
            row,
            &[
                "found_text",
                "found_context",
                "reason",
                "confidence",
                "severity",
            ],
        )
    {
        return false;
    }
    match effect {
        "consistency" => {
            row["entry_id"].is_string()
                && strings(
                    row,
                    &[
                        "source_field",
                        "source_excerpt",
                        "detail_name",
                        "expected_value",
                    ],
                )
        }
        "intra_scene_consistency" => anchor(&row["a"]) && anchor(&row["b"]),
        "typo_detection" => anchor(row) && strings(row, &["suggestion", "category"]),
        "pseudo_comment" => row["content"].is_string(),
        "review" | "timeline_consistency" | "intent_drift" => {
            (row["title"].is_string() || row["found_text"].is_string())
                && strings(row, &["title", "note", "relation", "cause_scene_id"])
        }
        "impact_review" => {
            anchor(row)
                && (row["contradiction_score"].is_null() || row["contradiction_score"].is_number())
        }
        "meta_structure" => {
            row["lens_type"].is_string()
                && strings(row, &["finding"])
                && (row["metrics"].is_null() || row["metrics"].is_object())
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn intent_drift_accepts_title_or_found_text_and_requires_one() {
        assert!(rows("intent_drift", json!({"findings":[{"title":"title"}]})).is_ok());
        assert!(rows("intent_drift", json!({"findings":[{"found_text":"text"}]})).is_ok());
        assert!(matches!(
            rows("intent_drift", json!({"findings":[{}]})),
            Err(InvalidResult)
        ));
    }

    #[test]
    fn pseudo_comment_requires_content_for_normal_and_live_effect() {
        assert!(rows("pseudo_comment", json!({"comments":[{"content":"comment"}]})).is_ok());
        assert!(matches!(
            rows("pseudo_comment", json!({"comments":[{}]})),
            Err(InvalidResult)
        ));
    }

    #[test]
    fn intent_drift_rejects_fields_outside_findings() {
        assert!(matches!(
            rows(
                "intent_drift",
                json!({"findings":[{"title":"title"}],"extra":true})
            ),
            Err(InvalidResult)
        ));
    }
}
