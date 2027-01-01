//! 每个已受理轮次持有会话租约和并发名额，直到最终事件发布。
use super::*;
use tokio::sync::OwnedSemaphorePermit;
use tracing::Instrument;
pub(super) struct Task {
    pub(super) slot: Arc<Slot>,
    pub(super) file: transcript::Transcript,
    pub(super) lease: Arc<dyn SessionBinding>,
    pub(super) id: Uuid,
    pub(super) session: String,
    pub(super) sessions: Arc<dyn Sessions>,
    pub(super) _account: Option<tokio::sync::OwnedRwLockReadGuard<()>>,
    pub(super) _permit: OwnedSemaphorePermit,
}
impl Task {
    /// 启动提供方任务，依次记录流式输出并通知订阅方，最终根据执行结果结束轮次。
    pub(super) async fn run(self, input: provider::Input) {
        let started = std::time::Instant::now();
        let mut first = true;
        tracing::info!("turn.started");
        let (tx, mut rx) = tokio::sync::mpsc::channel(32);
        let lease = self.lease.clone();
        let cancel = input.cancel.clone();
        let worker = tokio::spawn(
            async move {
                provider::run(input, lease, tx)
                    .await
                    .map_err(ServiceError::from)
            }
            .in_current_span(),
        );
        let mut task = self;
        let mut failure = None;
        let mut queued = None;
        loop {
            let mut update = match queued.take() {
                Some(next) => next,
                None => match rx.recv().await {
                    Some(next) => next,
                    None => break,
                },
            };
            if first
                && update.kind == "assistant.delta"
                && update.text.as_ref().is_some_and(|s| !s.is_empty())
            {
                first = false;
                tracing::info!(
                    duration_ms = started.elapsed().as_millis() as u64,
                    "turn.first_response"
                );
            }
            // Coalesce adjacent text fragments for at most 24ms. Never merge
            // across tool boundaries or delay the first lifecycle event.
            if matches!(update.kind, "assistant.delta" | "assistant.replace")
                && let Some(text) = &mut update.text
            {
                let deadline = tokio::time::Instant::now() + Duration::from_millis(24);
                while text.len() < 16384 {
                    let Ok(Some(next)) = tokio::time::timeout_at(deadline, rx.recv()).await else {
                        break;
                    };
                    if next.kind == "assistant.delta"
                        && update.item_key == next.item_key
                        && let Some(fragment) = &next.text
                    {
                        text.push_str(fragment);
                    } else {
                        queued = Some(next);
                        break;
                    }
                }
            }
            let span = tracing::Span::current();
            let Ok((t, r)) = tokio::task::spawn_blocking(move || {
                let r = span.in_scope(|| task.record(update));
                (task, r)
            })
            .await
            else {
                tracing::error!("turn.record_worker_failed");
                return;
            };
            task = t;
            if let Err(e) = r {
                failure = Some(e);
                cancel.cancel();
                break;
            }
        }
        drop(rx);
        let outcome = worker.await.unwrap_or_else(|_| Err(failed()));
        let span = tracing::Span::current();
        if tokio::task::spawn_blocking(move || {
            span.in_scope(|| task.finish(outcome, failure, started))
        })
        .await
        .is_err()
        {
            tracing::error!("turn.finish_worker_failed");
        }
    }
    fn record(&mut self, update: provider::Update) -> Result<()> {
        let mut state = self.slot.state.lock().map_err(|_| failed())?;
        let mut e = event(&state.journal, self.id, update.kind);
        e.text = update.text;
        e.tool = update.tool;
        e.activity = update.activity;
        e.item_key = update.item_key;
        e.model = update.model;
        e.reasoning_effort = update.reasoning_effort;
        state.journal.append(&mut self.file, e)?;
        self.slot.changed.send_replace(());
        Ok(())
    }
    fn finish(
        mut self,
        outcome: Result<Option<aidesk_types::TokenUsage>>,
        failure: Option<ServiceError>,
        started: std::time::Instant,
    ) {
        let Ok(mut state) = self.slot.state.lock() else {
            tracing::error!("turn.state_unavailable");
            return;
        };
        let cancelled = state.active.take().is_some_and(|a| a.1.is_cancelled());
        let (usage, err) = match outcome {
            Ok(u) => (u, None),
            Err(e) => (None, Some(e)),
        };
        let err = failure.or(if cancelled { None } else { err });
        let kind = if err.is_some() {
            "turn.failed"
        } else if cancelled {
            "turn.cancelled"
        } else {
            "turn.completed"
        };
        let mut e = event(&state.journal, self.id, kind);
        e.usage = usage;
        e.error_code = err.as_ref().map(|e| e.code.to_owned());
        let duration_ms = started.elapsed().as_millis() as u64;
        match state.journal.append(&mut self.file, e) {
            Ok(()) => {
                if let Err(error) = self.sessions.touch_session(&self.session) {
                    tracing::warn!(error_code = error.code, "session.touch_failed");
                }
                if let Some(error) = err {
                    tracing::warn!(error_code = error.code, duration_ms, "turn.failed");
                } else if cancelled {
                    tracing::info!(duration_ms, state = kind, "turn.cancelled");
                } else {
                    tracing::info!(duration_ms, state = kind, "turn.finished");
                }
            }
            Err(error) => {
                tracing::error!(error_code = error.code, duration_ms, "turn.persist_failed")
            }
        }
        drop(self.lease);
        self.slot.changed.send_replace(());
    }
}
