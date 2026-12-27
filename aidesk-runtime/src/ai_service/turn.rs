//! One accepted turn owns the lease and concurrency permit through final publication.
use super::*;
use tokio::sync::OwnedSemaphorePermit;
pub(super) struct Task {
    pub(super) slot: Arc<Slot>,
    pub(super) file: transcript::Transcript,
    pub(super) lease: Arc<dyn SessionBinding>,
    pub(super) id: Uuid,
    pub(super) session: String,
    pub(super) sessions: Arc<dyn Sessions>,
    pub(super) _permit: OwnedSemaphorePermit,
}
impl Task {
    pub(super) async fn run(self, input: provider::Input) {
        let (tx, mut rx) = tokio::sync::mpsc::channel(32);
        let lease = self.lease.clone();
        let cancel = input.cancel.clone();
        let worker = tokio::spawn(async move {
            provider::run(input, lease, tx)
                .await
                .map_err(ServiceError::from)
        });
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
            // Coalesce adjacent text fragments for at most 24ms. Never merge
            // across tool boundaries or delay the first lifecycle event.
            if let Some(text) = &mut update.text {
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
            let Ok((t, r)) = tokio::task::spawn_blocking(move || {
                let r = task.record(update);
                (task, r)
            })
            .await
            else {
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
        let _ = tokio::task::spawn_blocking(move || task.finish(outcome, failure)).await;
    }
    fn record(&mut self, update: provider::Update) -> Result<()> {
        let mut state = self.slot.state.lock().map_err(|_| failed())?;
        let mut e = event(&state.journal, self.id, update.kind);
        e.text = update.text;
        e.tool = update.tool;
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
    ) {
        let Ok(mut state) = self.slot.state.lock() else {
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
        e.error_code = err.map(|e| e.code.to_owned());
        if state.journal.append(&mut self.file, e).is_ok() {
            let _ = self.sessions.touch_session(&self.session);
        }
        drop(self.lease);
        self.slot.changed.send_replace(());
    }
}
