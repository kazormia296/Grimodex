use rusqlite::{params, Connection, OptionalExtension, Transaction};

use super::read::require_task_and_plan;
use super::write::{
    finish_task, immediate, is_finished, raise_expects_write, reopen_task, require_active,
    require_plan_chat, validate_id,
};
use super::{
    evidence_from_links, is_valid_effect_outcome, transition, DoneBy, LinkKind, LinkOutcome,
    PlanStatus, Result, SessionPlan, SessionTask, SessionWorkError, StoredLinkValue, ToolEffect,
    TransitionActor, WorkTaskCompletionEvidence, WorkTaskStatus,
};
use crate::Database;

const MAX_LINKS_PER_GROUP: i64 = 500;

// Missing or unfamiliar tool effects consume the completion evidence budget.
const COMPLETION_LINK: &str = "kind = 'tool_call' AND coalesce(effect NOT IN ('read', 'ui'), 1)";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LinkRecord {
    Recorded,
    Unchanged,
    Skipped,
}

#[allow(clippy::too_many_arguments)]
pub fn main_record_task_link(
    db: &Database,
    project_id: &str,
    chat_session_id: &str,
    task_id: &str,
    kind: LinkKind,
    ref_id: &str,
    effect: Option<ToolEffect>,
    outcome: Option<LinkOutcome>,
) -> Result<LinkRecord> {
    validate_id(task_id)?;
    validate_id(ref_id)?;
    let effect_value = effect.map(ToolEffect::as_str);
    if (kind == LinkKind::ToolCall) != effect.is_some()
        || !is_valid_effect_outcome(effect_value, outcome.map(LinkOutcome::as_str))
    {
        return Err(SessionWorkError::InvalidInput);
    }
    immediate(db, |tx| {
        let (mut task, plan) = require_task_and_plan(tx, project_id, task_id)?;
        require_plan_chat(&plan, chat_session_id)?;
        if let Some((stored_effect, stored_outcome)) = find_link(tx, task_id, kind, ref_id)? {
            if stored_effect.as_deref() != effect_value {
                return Err(SessionWorkError::Conflict);
            }
            if !update_outcome(
                tx,
                task_id,
                kind,
                ref_id,
                stored_outcome.as_deref(),
                outcome,
            )? {
                return Ok(LinkRecord::Unchanged);
            }
        } else {
            if matches!(
                effect,
                Some(ToolEffect::Stage | ToolEffect::Mutate | ToolEffect::Destructive)
            ) && matches!(outcome, Some(LinkOutcome::Confirmed | LinkOutcome::Applied))
            {
                return Err(SessionWorkError::ReceiptMissing);
            }
            require_active(&plan)?;
            if is_finished(task.status) {
                return Err(SessionWorkError::TaskFinished);
            }
            let completion_link = kind == LinkKind::ToolCall
                && !matches!(effect, Some(ToolEffect::Read | ToolEffect::Ui));
            let count: i64 = tx.query_row(
                &format!(
                    "SELECT count(*) FROM session_work_task_links
                     WHERE task_id = ?1 AND ({COMPLETION_LINK}) = ?2"
                ),
                params![task_id, completion_link],
                |row| row.get(0),
            )?;
            if count >= MAX_LINKS_PER_GROUP {
                return if completion_link {
                    Err(SessionWorkError::Limit)
                } else {
                    Ok(LinkRecord::Skipped)
                };
            }
            tx.execute(
                "INSERT INTO session_work_task_links(task_id, kind, ref_id, effect, outcome)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    task_id,
                    kind.as_str(),
                    ref_id,
                    effect_value,
                    outcome.map(LinkOutcome::as_str)
                ],
            )?;
        }

        if kind == LinkKind::ToolCall
            && matches!(effect, Some(ToolEffect::Mutate | ToolEffect::Destructive))
            && !task.expects_write
        {
            raise_expects_write(tx, &task)?;
            task.expects_write = true;
        }
        if outcome.is_some() {
            complete_review_if_eligible(tx, &task, &plan)?;
        }
        Ok(LinkRecord::Recorded)
    })
}

pub fn main_complete_applied_proposal(
    db: &Database,
    project_id: &str,
    task_id: &str,
    ref_id: &str,
) -> Result<()> {
    validate_id(task_id)?;
    validate_id(ref_id)?;
    immediate(db, |tx| {
        // Proposal application may run without a chat session ID.
        let (task, plan) = require_task_and_plan(tx, project_id, task_id)?;
        let kind = LinkKind::ToolCall;
        let (_, outcome) = find_link(tx, task_id, kind, ref_id)?
            .filter(|(effect, _)| effect.as_deref() == Some(ToolEffect::Stage.as_str()))
            .ok_or(SessionWorkError::NotFound)?;
        update_outcome(
            tx,
            task_id,
            kind,
            ref_id,
            outcome.as_deref(),
            Some(LinkOutcome::Applied),
        )?;

        complete_review_if_eligible(tx, &task, &plan)
    })
}

/// 呼び手の取引内で、提案が消えたか破棄された未確定の結び付きだけを解く。
pub fn main_resolve_stale_stage_links(
    conn: &Connection,
    project_id: &str,
    chat_session_id: &str,
) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE session_work_task_links AS link
         SET outcome = 'unknown', updated_at = datetime('now')
         WHERE kind = 'tool_call' AND effect = 'stage' AND outcome = 'pending'
           AND task_id IN (
               SELECT t.task_id FROM session_work_tasks t
               JOIN session_work_plans p USING (plan_id, project_id)
               WHERE p.project_id = ?1 AND p.chat_session_id = ?2
           )
           AND NOT EXISTS (
               SELECT 1 FROM prose_staging s
               WHERE s.id = link.ref_id AND s.project_id = ?1 AND s.status <> 'discarded'
           )",
        [project_id, chat_session_id],
    )?)
}

impl SessionPlan {
    /// 次の回の開始時に再開できる質問を残し、同じ会話のほかの回答待ちを閉じる。
    pub fn main_resolve_pending_answer_links(
        conn: &Connection,
        project_id: &str,
        chat_session_id: &str,
        answered_question_id: Option<&str>,
    ) -> Result<usize> {
        if let Some(id) = answered_question_id {
            validate_id(id)?;
        }
        // agent_runs::require_claim_target と ResumeRoutes::Released に合わせ、旧 Mastra 行も除く。
        // 質問の ref_id は「実行 ID:tool_call_id」。質問の行は実行 ID を持たないので末尾で照合する。
        Ok(conn.execute(
            "UPDATE session_work_task_links AS link
             SET outcome = CASE WHEN ref_id = ?3 THEN 'confirmed' ELSE 'failed' END,
                 updated_at = datetime('now')
             WHERE kind = 'tool_call' AND effect = 'ui' AND outcome = 'pending_answer'
               AND task_id IN (
                   SELECT t.task_id FROM session_work_tasks t
                   JOIN session_work_plans p USING (plan_id, project_id)
                   WHERE p.project_id = ?1 AND p.chat_session_id = ?2
               )
               AND NOT EXISTS (
                   SELECT 1 FROM agent_runs r
                   JOIN agent_run_interactions i USING (run_id, root_run_id, chat_session_id)
                   WHERE r.project_id = ?1 AND r.chat_session_id = ?2
                     AND r.status = 'interrupted' AND r.resumable = 1 AND r.route <> 'mastra'
                     AND i.kind = 'user_question' AND i.status = 'pending'
                     AND substr(link.ref_id, -length(i.tool_call_id) - 1) = ':' || i.tool_call_id
               )",
            params![project_id, chat_session_id, answered_question_id],
        )?)
    }

    /// 回の回収後、呼び手の取引内で同じ会話の古い承認待ちだけを閉じる。
    /// 承認が pending のまま中断した回も、承認自体は変えずに結び付きを failed で閉じる。
    /// Mastra の再開対応までは、再開可能な回には結び付きを作らない。
    pub fn main_resolve_stale_approval_links(
        conn: &Connection,
        project_id: &str,
        chat_session_id: &str,
    ) -> Result<usize> {
        // 終端の片付けで resolved の判定が消えた場合も、未実行とは断定できない。
        Ok(conn.execute(
            "WITH approvals AS (
                 SELECT i.interaction_id, i.status, i.resolution, r.status AS run_status
                 FROM agent_run_interactions i JOIN agent_runs r USING (run_id, root_run_id, chat_session_id)
                 WHERE r.project_id = ?1 AND r.chat_session_id = ?2 AND i.kind = 'approval'
             )
             UPDATE session_work_task_links AS link
             SET outcome = CASE WHEN EXISTS (
                     SELECT 1 FROM approvals WHERE interaction_id = link.ref_id
                       AND status = 'resolved' AND resolution IS NOT 'rejected'
                 ) THEN 'unknown' ELSE 'failed' END,
                 updated_at = datetime('now')
             WHERE kind = 'tool_call' AND effect IN ('stage', 'mutate', 'destructive')
               AND outcome = 'pending_approval'
               AND task_id IN (
                   SELECT t.task_id FROM session_work_tasks t
                   JOIN session_work_plans p USING (plan_id, project_id)
                   WHERE p.project_id = ?1 AND p.chat_session_id = ?2
               )
               AND NOT EXISTS (
                   SELECT 1 FROM approvals WHERE interaction_id = link.ref_id
                     AND run_status IN ('running', 'waiting_user', 'waiting_approval', 'finalizing')
               )",
            [project_id, chat_session_id],
        )?)
    }

    /// 承認待ちを除く進行中の手順がちょうど一つの時だけ、提案先を返す。
    pub fn proposal_candidate(tasks: &[SessionTask]) -> Option<&SessionTask> {
        let mut candidates = tasks.iter().filter(|task| {
            task.status == WorkTaskStatus::InProgress
                && !task.links.iter().any(|link| {
                    link.kind == LinkKind::ToolCall
                        && link.outcome
                            == Some(StoredLinkValue::Known(LinkOutcome::PendingApproval))
                })
        });
        let candidate = candidates.next()?;
        candidates.next().is_none().then_some(candidate)
    }
}

/// 本文保存・取り消し・破棄の取引内でのみ呼ぶ。手順の正本は保護された link。
pub(crate) fn record_prose_outcome_in_tx(
    tx: &Connection,
    project_id: &str,
    staging_id: &str,
    outcome: LinkOutcome,
) -> Result<()> {
    use LinkOutcome::{
        Applied, Failed, Pending, PendingApproval, Proposed, Rejected, Reverted, Unknown,
    };
    let (task_id, stored) = {
        let mut query = tx.prepare(
            "SELECT task_id, outcome FROM session_work_task_links
             WHERE kind = 'tool_call' AND ref_id = ?1 AND effect = 'stage' LIMIT 2",
        )?;
        let mut rows = query.query([staging_id])?;
        let Some(row) = rows.next()? else {
            return Ok(());
        };
        let task_id: String = row.get(0)?;
        let stored = row.get::<_, Option<String>>(1)?;
        if rows.next()?.is_some() {
            return Err(SessionWorkError::Conflict);
        }
        let stored = stored
            .as_deref()
            .map(|value| LinkOutcome::parse(value).ok_or(SessionWorkError::Conflict))
            .transpose()?;
        (task_id, stored)
    };
    let (task, plan) = require_task_and_plan(tx, project_id, &task_id)?;
    match (stored, outcome) {
        // 旧 accept は本文の反映を link に記録しない。
        (Some(Proposed), Reverted) => return Ok(()),
        // 結び付けの pending のまま反映が走った時（settle(proposed) より先の自動反映）も、
        // 反映は本文の保存と同じ取引で記録する。staging の実在は accept_prose_stage_in_tx が見る。
        // 取り消しの後で同じ提案が proposed の状態に再び反映された時も、staging が proposed の時だけ許す。
        (Some(Pending | Proposed | Reverted), Applied) | (Some(Applied), Reverted) => {}
        (
            None
            | Some(Pending | PendingApproval | Proposed | Unknown | Failed | Reverted | Rejected),
            Rejected,
        ) => {}
        _ => return Err(SessionWorkError::Conflict),
    }
    // 破棄では解決済みの link に触れず、取り消しは新しい反映まで未解決のままにする。
    if outcome == Rejected && matches!(stored, Some(Reverted | Rejected)) {
        return Ok(());
    }
    tx.execute(
        "UPDATE session_work_task_links SET outcome = ?1, updated_at = datetime('now')
         WHERE task_id = ?2 AND kind = 'tool_call' AND ref_id = ?3 AND effect = 'stage'",
        params![outcome.as_str(), task_id, staging_id],
    )?;
    if outcome == Applied {
        tx.execute(
            "UPDATE session_work_task_links SET outcome = 'rejected', updated_at = datetime('now')
             WHERE task_id = ?1 AND kind = 'tool_call' AND effect = 'stage' AND outcome = 'reverted'",
            [&task_id],
        )?;
    }
    if outcome != Reverted {
        return complete_review_if_eligible(tx, &task, &plan);
    }
    if task.status == WorkTaskStatus::Done && task.done_by == Some(DoneBy::Main) {
        let reason = Some("提案の反映が取り消された");
        if plan.status == PlanStatus::Closed {
            reopen_task(tx, &task, &plan, WorkTaskStatus::Review, reason)?;
        } else {
            finish_task(tx, &task, &plan, WorkTaskStatus::Review, reason, None)?;
        }
    }
    Ok(())
}

fn complete_review_if_eligible(
    tx: &Connection,
    task: &SessionTask,
    plan: &SessionPlan,
) -> Result<()> {
    if plan.status == PlanStatus::Active
        && task.status == WorkTaskStatus::Review
        && completion_evidence(tx, &task.task_id)?.permits_main_completion(task)
    {
        finish_task(
            tx,
            task,
            plan,
            WorkTaskStatus::Done,
            None,
            Some(DoneBy::Main),
        )?;
    }
    Ok(())
}

fn find_link(
    tx: &Transaction<'_>,
    task_id: &str,
    kind: LinkKind,
    ref_id: &str,
) -> Result<Option<(Option<String>, Option<String>)>> {
    Ok(tx
        .query_row(
            "SELECT effect, outcome FROM session_work_task_links
             WHERE task_id = ?1 AND kind = ?2 AND ref_id = ?3",
            params![task_id, kind.as_str(), ref_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

fn update_outcome(
    tx: &Transaction<'_>,
    task_id: &str,
    kind: LinkKind,
    ref_id: &str,
    stored: Option<&str>,
    outcome: Option<LinkOutcome>,
) -> Result<bool> {
    use LinkOutcome::{
        Applied, Confirmed, Failed, Pending, PendingAnswer, PendingApproval, Proposed, Rejected,
    };

    let next = outcome.map(LinkOutcome::as_str);
    if outcome.is_none() || stored == next {
        return Ok(false);
    }
    if matches!(
        stored.and_then(LinkOutcome::parse),
        Some(Confirmed | Rejected | Failed | Applied | LinkOutcome::Reverted)
    ) {
        if matches!(
            outcome,
            Some(Pending | PendingAnswer | PendingApproval | Proposed)
        ) {
            return Ok(false);
        }
        return Err(SessionWorkError::Conflict);
    }
    tx.execute(
        "UPDATE session_work_task_links SET outcome = ?1, updated_at = datetime('now')
         WHERE task_id = ?2 AND kind = ?3 AND ref_id = ?4",
        params![next, task_id, kind.as_str(), ref_id],
    )?;
    Ok(true)
}

#[derive(Clone, Copy)]
pub(super) struct CompletionEvidence {
    pub evidence: WorkTaskCompletionEvidence,
    pub at_limit: bool,
}

impl CompletionEvidence {
    pub fn permits_main_completion(self, task: &SessionTask) -> bool {
        !self.at_limit
            && transition(
                WorkTaskStatus::Review,
                TransitionActor::Main,
                WorkTaskStatus::Done,
                task.criterion.as_deref(),
                task.expects_write,
                Some(self.evidence),
            )
            .is_ok()
    }
}

pub(super) fn completion_evidence(tx: &Connection, task_id: &str) -> Result<CompletionEvidence> {
    let mut stmt = tx.prepare(&format!(
        "SELECT effect, outcome FROM session_work_task_links
         WHERE task_id = ?1 AND {COMPLETION_LINK} ORDER BY ref_id LIMIT ?2"
    ))?;
    let links = stmt
        .query_map(params![task_id, MAX_LINKS_PER_GROUP], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let facts = links
        .iter()
        .map(|(effect, outcome)| {
            (
                LinkKind::ToolCall.as_str(),
                effect.as_deref(),
                outcome.as_deref(),
            )
        })
        .collect::<Vec<_>>();
    Ok(CompletionEvidence {
        evidence: evidence_from_links(&facts),
        at_limit: links.len() == MAX_LINKS_PER_GROUP as usize,
    })
}
