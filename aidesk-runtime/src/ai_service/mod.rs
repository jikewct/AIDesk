mod turn;
use turn::Task;
mod models;
use crate::ServiceError;
use aidesk_agent::{Pool, SessionBinding, provider};
use aidesk_storage::transcript;
use aidesk_types::{AiConfig, AiEvent, Provider, SessionContext};

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{Semaphore, watch};
use tokio_util::sync::CancellationToken;
use transcript::Journal;
use uuid::Uuid;
pub(crate) type Peer = Option<Arc<str>>;
type Result<T> = std::result::Result<T, ServiceError>;

pub(crate) fn error(code: &str) -> ServiceError {
    let (code, msg) = match code {
        "busy" => ("busy", "Another turn is running or the Host is busy"),
        "conflict" => ("conflict", "Turn ID already used with different input"),
        "forbidden" => ("forbidden", "Remote AI access denied by target device"),
        "invalid_params" => ("invalid_params", "Invalid AI parameters"),
        "provider_mismatch" => ("provider_mismatch", "Create a new session to change providers"),
        "usage_limit_exceeded" => ("usage_limit_exceeded", "AI usage limit reached"),
        "rate_limited" => ("rate_limited", "Too many requests"),
        "context_limit_exceeded" => ("context_limit_exceeded", "Context window exceeded"),
        "model_unavailable" => ("model_unavailable", "Model not found"),
        "usage_unsupported" => ("usage_unsupported", "Usage unavailable for this provider"),
        "provider_unavailable" => ("provider_unavailable", "Provider executable is unavailable"),
        "provider_auth_required" => ("provider_auth_required", "Sign in on the target device"),
        "resume_unavailable" => ("resume_unavailable", "Native session cannot be resumed"),
        "transcript_error" => ("transcript_error", "Cannot read or write this transcript"),
        "approval_required" => ("approval_required", "Tool approval is required"),
        "not_found" => ("not_found", "Turn not found"),
        "unsupported_version" => ("unsupported_version", "Unsupported AI protocol"),
        _ => ("provider_error", "AI provider failed"),
    };
    ServiceError::new(code, msg)
}
fn invalid() -> ServiceError {
    error("invalid_params")
}
fn failed() -> ServiceError {
    error("provider_error")
}
fn busy() -> ServiceError {
    error("busy")
}

#[derive(Clone)]
pub(crate) enum Operation {
    Configure {
        title: Option<String>,
        account: Option<aidesk_types::AccountSelection>,
        project_id: String,
        session_id: String,
        model: Option<Option<String>>,
        reasoning_effort: Option<Option<String>>,
    },
    Send {
        project_id: String,
        session_id: String,
        turn_id: Uuid,
        text: String,
        provider: Option<Provider>,
        model: Option<String>,
        reasoning_effort: Option<String>,
    },
    Status {
        project_id: String,
        session_id: String,
    },
    Cancel {
        project_id: String,
        session_id: String,
        turn_id: Uuid,
    },
}
pub(crate) fn validate_config(model: Option<&str>, effort: Option<&str>) -> Result<()> {
    if model.is_some_and(|m| {
        m.is_empty() || m.len() > 128 || m.starts_with('-') || !m.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-:/".contains(&b))
    }) || effort.is_some_and(|e| {
        e.is_empty()
            || e.len() > 32
            || !e.starts_with(|c: char| c.is_ascii_lowercase())
            || !e.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
    }) {
        return Err(invalid());
    }
    Ok(())
}

impl Operation {
    fn ids(&self) -> (&str, &str) {
        match self {
            Self::Configure { project_id, session_id, .. }
            | Self::Send { project_id, session_id, .. }
            | Self::Status { project_id, session_id }
            | Self::Cancel { project_id, session_id, .. } => (project_id, session_id),
        }
    }
}
#[derive(Default)]
struct State {
    journal: Journal,
    active: Option<(Uuid, CancellationToken)>,
}
struct Slot {
    state: Mutex<State>,
    changed: watch::Sender<()>,
}
/// Runtime supplies only the session operations needed by a turn.
pub(crate) trait Sessions: Send + Sync {
    fn context(&self, p: &str, s: &str) -> Result<SessionContext>;
    fn configure_session(&self, s: &str, title: Option<String>, config: &AiConfig, account: Option<&aidesk_types::AccountSelection>) -> Result<()>;
    fn touch_session(&self, s: &str) -> Result<()>;
    fn bind_account(&self, s: &str, account: &aidesk_types::AccountSelection) -> Result<()>;
    fn acquire_session(&self, p: &str, s: &str, provider: &str) -> Result<Arc<dyn SessionBinding>>;
}
pub(crate) trait Accounts: Send + Sync {
    fn acquire(&self, account: Option<aidesk_types::AccountSelection>) -> Result<provider::AccountLease>;
}
pub(crate) struct AIService {
    accounts: Arc<dyn Accounts>,
    launchers: provider::Launchers,
    access_for: Box<dyn Fn(&Peer) -> provider::Access + Send + Sync>,
    index: aidesk_storage::history::Index,
    sessions: Arc<dyn Sessions>,
    models: models::Cache,
    pool: Arc<Pool>,
    slots: Mutex<HashMap<String, Arc<Slot>>>,
    permits: Arc<Semaphore>,
    shutdown: CancellationToken,
}
const CONCURRENCY: u32 = 4;
impl AIService {
    pub(crate) fn local_codex_executable(&self) -> Result<std::path::PathBuf> {
        Ok(self.launchers.resolve(Provider::Codex, provider::Access::Local)?)
    }
    pub(crate) fn acquire_account(
        &self,
        kind: Provider,
        remote: &Peer,
        selection: Option<aidesk_types::AccountSelection>,
    ) -> Result<provider::AccountLease> {
        use aidesk_types::AccountSelection;
        match self.access(remote) {
            provider::Access::Denied => return Err(error("forbidden")),
            provider::Access::Account { codex, claude } => {
                let allowed = match kind {
                    Provider::Codex => codex || self.launchers.remote_codex.is_some(),
                    Provider::ClaudeCode => claude || self.launchers.remote_claude.is_some(),
                };
                if !allowed {
                    return Err(error("forbidden"));
                }
            }
            provider::Access::Local => {}
        }
        if kind != Provider::Codex {
            if selection.is_some_and(|s| s != AccountSelection::System) {
                return Err(ServiceError::new("account_scope_mismatch", "Account belongs to another provider"));
            }
            return Ok(provider::AccountLease { selection: AccountSelection::System, runtime: Default::default(), guard: None });
        }
        if remote.is_some() && self.launchers.remote_codex.is_some() {
            if selection.is_some_and(|s| s != AccountSelection::System) {
                return Err(ServiceError::new("account_scope_mismatch", "Remote launcher owns its authentication"));
            }
            return Ok(provider::AccountLease { selection: AccountSelection::System, runtime: Default::default(), guard: None });
        }
        self.accounts.acquire(selection)
    }
    fn access(&self, remote: &Peer) -> provider::Access {
        (self.access_for)(remote)
    }
    pub fn new(
        accounts: Arc<dyn Accounts>,
        pool: Arc<Pool>,
        sessions: Arc<dyn Sessions>,
        index: aidesk_storage::history::Index,
        launchers: provider::Launchers,
        access_for: impl Fn(&Peer) -> provider::Access + Send + Sync + 'static,
    ) -> Self {
        Self {
            accounts,
            launchers,
            access_for: Box::new(access_for),
            sessions,
            index,
            models: Default::default(),
            pool,
            slots: Default::default(),
            permits: Arc::new(Semaphore::new(CONCURRENCY as usize)),
            shutdown: CancellationToken::new(),
        }
    }
    /// 等待关闭请求，供 AI 流结束读写循环。
    pub(crate) async fn wait_for_shutdown_request(&self) {
        self.shutdown.cancelled().await
    }
    /// 仅发出取消信号，不等待正在执行的任务结束。
    pub fn request_shutdown(&self) {
        self.shutdown.cancel();
    }
    /// 等待所有并发许可归还，再清理 Agent 进程池。
    pub async fn shutdown_and_wait_for_completion(&self) {
        self.request_shutdown();
        let _all = self.permits.acquire_many(CONCURRENCY).await;
        self.pool.drain().await;
    }
    pub(crate) async fn providers(&self, remote: &Peer) -> Vec<aidesk_types::ProviderInfo> {
        self.launchers.providers(self.access(remote)).await
    }
    pub(crate) async fn usage(
        &self,
        kind: Provider,
        remote: Peer,
        selection: Option<aidesk_types::AccountSelection>,
    ) -> Result<aidesk_types::ProviderUsage> {
        let account = self.acquire_account(kind, &remote, selection)?;
        let path = self.launchers.resolve(kind, self.access(&remote))?;
        let _permit = self.permits.try_acquire().map_err(|_| busy())?;
        tokio::select! {
            _ = self.shutdown.cancelled() => Err(busy()),
            result = tokio::time::timeout(Duration::from_secs(10), self.pool.usage(kind, &path, &remote, &account.runtime)) => {
                Ok(result.map_err(|_| ServiceError::new("timeout", "Usage query timed out"))??)
            }
        }
    }
    pub(crate) async fn models(
        &self,
        kind: Provider,
        remote: Peer,
        refresh: bool,
        account: Option<aidesk_types::AccountSelection>,
    ) -> Result<aidesk_types::ModelList> {
        let start = std::time::Instant::now();
        let result = self.models.list(self, kind, remote, refresh, account).await;
        let duration_ms = start.elapsed().as_millis() as u64;
        match &result {
            Ok(list) => {
                tracing::info!(provider = kind.name(), count = list.models.len(), cached = list.cached, refresh, duration_ms, "models.loaded")
            }
            Err(e) => tracing::warn!(provider = kind.name(), error_code = e.code, duration_ms, "models.failed"),
        }
        result
    }
    /// 在会话锁内处理配置、状态、取消和发送。发送只负责受理，推理交给后台任务。
    pub(crate) fn handle(self: &Arc<Self>, op: &Operation, remote: Peer, wait: bool) -> Result<(Value, Option<watch::Receiver<()>>)> {
        if self.shutdown.is_cancelled() {
            return Err(busy());
        }
        let (p, s) = op.ids();
        // Reject hidden or unrelated IDs before allocating session state.
        self.sessions.context(p, s)?;
        let slot = self
            .slots
            .lock()
            .map_err(|_| failed())?
            .entry(s.to_owned())
            .or_insert_with(|| Arc::new(Slot { state: Default::default(), changed: watch::channel(()).0 }))
            .clone();
        let mut state = slot.state.lock().map_err(|_| failed())?;
        let mut ctx = self.sessions.context(p, s)?;
        let bound = ctx
            .provider
            .as_deref()
            .map(|v| match v {
                "codex" => Ok(Provider::Codex),
                "claude_code" => Ok(Provider::ClaudeCode),
                _ => Err(error("provider_mismatch")),
            })
            .transpose()?;
        if let Operation::Configure { title, account, model, reasoning_effort, .. } = op {
            let account_lease = if let Some(account) = account {
                if state.active.is_some() || ctx.resume.is_some() {
                    return Err(ServiceError::new("account_locked", "Native session account cannot be changed"));
                }
                let lease = self.acquire_account(bound.unwrap_or(Provider::Codex), &remote, Some(account.clone()))?;
                ctx.account = Some(lease.selection.clone());
                Some(lease)
            } else {
                None
            };
            let config = self.merge(Some(&ctx), bound, &remote, ctx.account.clone(), model.clone(), reasoning_effort.clone())?;
            self.sessions.configure_session(s, title.clone(), &config, account_lease.as_ref().map(|a| &a.selection))?;
            slot.changed.send_replace(());
            return Ok((json!(config), None));
        }
        let mut file = transcript::open(&self.index, &ctx, s, matches!(op, Operation::Send { .. }))?;
        if let Some(f) = &mut file {
            let active = state.active.is_some();
            state.journal.load(f, &ctx.root, s, active)?;
            if !active && state.journal.unfinished() {
                let id = state.journal.last.unwrap();
                let e = event(&state.journal, id, "turn.interrupted");
                state.journal.append(&mut transcript::open(&self.index, &ctx, s, true)?.ok_or_else(failed)?, e)?;
                self.sessions.touch_session(s)?;
            }
        } else if state.journal.seq() != 0 {
            return Err(error("transcript_error"));
        }
        let j = &state.journal;
        let current = |id: Uuid| -> Result<String> {
            if let Some((active, cancel)) = &state.active
                && *active == id
                && cancel.is_cancelled()
            {
                return Ok("cancelling".into());
            }
            j.state(id).map(str::to_owned).ok_or_else(|| error("not_found"))
        };
        let mut rx = None;
        let value = match op {
            Operation::Configure { .. } => {
                unreachable!()
            }
            Operation::Status { .. } => {
                if wait {
                    rx = Some(slot.changed.subscribe());
                }
                json!({"model":ctx.model,"reasoning_effort":ctx.reasoning_effort,"provider":bound,"active_turn_id":state.active.as_ref().map(|a|a.0),"last_turn_id":j.last,
                "state":j.last.map(current).transpose()?.unwrap_or_else(||"idle".into()),"last_seq":j.seq(),"error_code":j.failure})
            }
            Operation::Cancel { turn_id, .. } => {
                if let Some((id, cancel)) = &state.active
                    && id == turn_id
                {
                    cancel.cancel();
                    slot.changed.send_replace(());
                }
                json!({"turn_id":turn_id,"provider":bound,"state":current(*turn_id)?})
            }
            Operation::Send { text, turn_id, provider, model, reasoning_effort, .. } => {
                if text.trim().is_empty() || turn_id.is_nil() {
                    return Err(invalid());
                }
                validate_config(model.as_deref(), reasoning_effort.as_deref())?;
                let mut file = file.ok_or_else(failed)?;
                // 重复的轮次 ID 必须匹配原始输入和选项，匹配时返回已有状态，避免重复执行。
                if let Some(old) = j.accepted(&mut file, *turn_id)? {
                    let original = old.overrides.unwrap_or(AiConfig { model: old.model, reasoning_effort: old.reasoning_effort });
                    if old.account.is_some() && old.account != ctx.account
                        || old.text.as_ref() != Some(text)
                        || original.model != *model
                        || original.reasoning_effort != *reasoning_effort
                        || provider.is_some() && old.provider != *provider
                    {
                        return Err(error("conflict"));
                    }
                    return Ok((json!({"turn_id":turn_id,"provider":old.provider,"state":current(*turn_id)?}), None));
                }
                if state.active.is_some() || self.shutdown.is_cancelled() {
                    return Err(busy());
                }
                let kind = provider.or(bound).ok_or_else(invalid)?;
                if bound.is_some_and(|v| v != kind) {
                    return Err(error("provider_mismatch"));
                }
                if j.started && ctx.resume.is_none() {
                    return Err(error("resume_unavailable"));
                }
                let account = self.acquire_account(kind, &remote, ctx.account.clone())?;
                ctx.account = Some(account.selection.clone());
                let config =
                    self.merge(Some(&ctx), Some(kind), &remote, ctx.account.clone(), model.clone().map(Some), reasoning_effort.clone().map(Some))?;
                let executable = self.launchers.resolve(kind, self.access(&remote))?;
                let permit = self.permits.clone().try_acquire_owned().map_err(|_| busy())?;
                // 先取得并发名额和会话租约，再记录受理事件。后台任务持有两者直到发布终态。
                let lease = self.sessions.acquire_session(p, s, kind.name())?;
                self.sessions.bind_account(s, &account.selection)?;
                let mut accepted = event(j, *turn_id, "turn.accepted");
                accepted.account = Some(account.selection.clone());
                accepted.auth_generation = Some(account.runtime.generation);
                accepted.text = Some(text.clone());
                accepted.provider = Some(kind);
                accepted.model = config.model.clone();
                accepted.reasoning_effort = config.reasoning_effort.clone();
                if config.model != *model || config.reasoning_effort != *reasoning_effort {
                    accepted.overrides = Some(AiConfig { model: model.clone(), reasoning_effort: reasoning_effort.clone() });
                }
                state.journal.append(&mut file, accepted)?;
                let cancel = self.shutdown.child_token();
                state.active = Some((*turn_id, cancel.clone()));
                slot.changed.send_replace(());
                let task = Task {
                    slot: slot.clone(),
                    file,
                    lease,
                    id: *turn_id,
                    session: s.into(),
                    sessions: self.sessions.clone(),
                    _permit: permit,
                    _account: account.guard,
                };
                let input = provider::Input {
                    pool: self.pool.clone(),
                    account: account.runtime,
                    remote,
                    ctx,
                    kind,
                    executable,
                    text: text.clone(),
                    model: config.model,
                    reasoning_effort: config.reasoning_effort,
                    cancel,
                };
                use tracing::Instrument;
                let span =
                    tracing::info_span!("ai.turn",turn_id=%turn_id,project_id=%crate::log_id(p),session_id=%crate::log_id(s),provider=kind.name());
                tokio::spawn(task.run(input).instrument(span));
                json!({"turn_id":turn_id,"provider":kind,"state":"starting"})
            }
        };
        Ok((value, rx))
    }
}
fn event(j: &Journal, id: Uuid, kind: &str) -> AiEvent {
    AiEvent {
        v: 1,
        seq: j.seq() + 1,
        ts: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs(),
        turn_id: id,
        kind: kind.into(),
        text: None,
        provider: None,
        model: None,
        reasoning_effort: None,
        overrides: None,
        error_code: None,
        tool: None,
        item_key: None,
        activity: None,
        usage: None,
        account: None,
        auth_generation: None,
    }
}
