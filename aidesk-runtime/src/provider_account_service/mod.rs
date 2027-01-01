//! 提供方账户归执行设备所有，凭据只发布到受控目录。
mod files;
mod login;
#[cfg(test)]
mod tests;
use crate::ServiceError;
use aidesk_agent::provider::{AccountLease, AccountRuntime};
use aidesk_types::AccountSelection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::{RwLock, watch};
use tokio_util::sync::CancellationToken;
type Result<T> = std::result::Result<T, ServiceError>;
fn error(code: &'static str) -> ServiceError {
    ServiceError::new(
        code,
        match code {
            "busy" => "Account is in use or a login is running",
            "account_not_found" => "Provider account not found",
            "account_deleted" => "Provider account was deleted",
            "account_identity_mismatch" => "Signed-in account or workspace does not match",
            "provider_auth_required" => "Sign in on the execution device",
            "invalid_params" => "Invalid account parameters",
            "conflict" => "Operation ID already used with different parameters",
            _ => "Provider account is unavailable",
        },
    )
}
fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Account {
    pub id: String,
    pub provider: String,
    pub display_name: String,
    pub email: Option<String>,
    pub provider_account_id: Option<String>,
    pub workspace_account_id: Option<String>,
    pub auth_generation: u64,
    pub state: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub last_authenticated_at: Option<u64>,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub rate_limits: Option<Value>,
    #[serde(default)]
    pub usage_read_at: Option<u64>,
}
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Login {
    pub login_id: String,
    pub operation_id: String,
    pub account_id: String,
    pub reauthenticate: bool,
    pub device_code: bool,
    #[serde(default)]
    pub auto_add: bool,
    pub state: String,
    pub auth_url: Option<String>,
    pub user_code: Option<String>,
    pub identity: Option<Identity>,
    pub error_code: Option<String>,
    pub expires_at: u64,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Eq)]
pub(crate) struct Identity {
    pub email: String,
    pub provider_account_id: String,
    pub workspace_account_id: Option<String>,
}
fn require_identity(account: &Account, identity: &Identity) -> Result<()> {
    if account.provider_account_id.as_ref() != Some(&identity.provider_account_id)
        || account.workspace_account_id != identity.workspace_account_id
        || account.email.as_ref().is_none_or(|email| !email.eq_ignore_ascii_case(&identity.email))
    {
        return Err(error("account_identity_mismatch"));
    }
    Ok(())
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct State {
    accounts: Vec<Account>,
    #[serde(default)]
    default_account: AccountSelection,
    logins: Vec<Login>,
}
struct RunningLogin {
    id: String,
    cancel: CancellationToken,
    confirm: Option<tokio::sync::oneshot::Sender<()>>,
}
pub(crate) struct ProviderAccountService {
    root: PathBuf,
    store: Arc<aidesk_storage::ProjectStore>,
    state: Mutex<Option<State>>,
    locks: Mutex<HashMap<String, Arc<RwLock<()>>>>,
    running: Mutex<Option<RunningLogin>>,
    tasks: Mutex<tokio::task::JoinSet<()>>,
    changed: watch::Sender<()>,
    shutdown: CancellationToken,
    pool: Arc<aidesk_agent::Pool>,
}
impl ProviderAccountService {
    pub fn new(data_dir: PathBuf, store: Arc<aidesk_storage::ProjectStore>, pool: Arc<aidesk_agent::Pool>) -> Self {
        Self {
            root: data_dir.join("provider-accounts"),
            store,
            pool,
            state: Mutex::new(None),
            locks: Default::default(),
            running: Mutex::new(None),
            tasks: Mutex::new(tokio::task::JoinSet::new()),
            changed: watch::channel(()).0,
            shutdown: CancellationToken::new(),
        }
    }
    // 首次访问先恢复未决状态，恢复失败时不开放任何账户执行。
    fn with_state<T>(&self, f: impl FnOnce(&mut State) -> Result<T>) -> Result<T> {
        let mut state = self.state.lock().map_err(|_| error("account_unavailable"))?;
        if state.is_none() {
            let mut loaded: State =
                self.store.account_state()?.map(serde_json::from_value).transpose().map_err(|_| error("account_unavailable"))?.unwrap_or_default();
            self.recover(&mut loaded)?;
            self.store.save_account_state(&json!(loaded))?;
            *state = Some(loaded);
        }
        let current = state.as_mut().unwrap();
        let old = current.clone();
        let result = f(current);
        if result.is_err() {
            *current = old;
            return result;
        }
        if json!(&old) != json!(&current) {
            if let Err(e) = self.store.save_account_state(&json!(&current)) {
                *current = old;
                return Err(e.into());
            }
            self.changed.send_replace(());
        }
        result
    }
    fn lock(&self, id: &str) -> Result<Arc<RwLock<()>>> {
        if uuid::Uuid::parse_str(id).is_err() {
            return Err(error("invalid_params"));
        }
        let mut locks = self.locks.lock().map_err(|_| error("account_unavailable"))?;
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        Ok(locks.entry(id.into()).or_insert_with(|| Arc::new(RwLock::new(()))).clone())
    }
    pub fn list(&self) -> Result<Value> {
        self.with_state(|s| Ok(json!({"provider":"codex", "accounts":s.accounts.iter().filter(|a| a.state!="deleted").collect::<Vec<_>>(),"default_account":s.default_account,"active_login_id":s.logins.iter().rev().find(|l|!matches!(l.state.as_str(),"completed"|"failed"|"cancelled"|"interrupted")).map(|l|&l.login_id),"system":{"kind":"system"}})))
    }
    pub fn watch(&self) -> watch::Receiver<()> {
        self.changed.subscribe()
    }
    pub fn selected(&self, value: Option<AccountSelection>) -> Result<AccountSelection> {
        self.with_state(|s| {
            let selected = value.unwrap_or_else(|| s.default_account.clone());
            if let AccountSelection::Managed { account_id } = &selected {
                let account = s.accounts.iter().find(|a| &a.id == account_id).ok_or_else(|| error("account_not_found"))?;
                if account.state == "deleted" {
                    return Err(error("account_deleted"));
                }
                if account.state != "ready" {
                    return Err(error("provider_auth_required"));
                }
            }
            Ok(selected)
        })
    }
    pub fn acquire(&self, value: Option<AccountSelection>) -> Result<AccountLease> {
        if self.shutdown.is_cancelled() {
            return Err(error("busy"));
        }
        let selection = self.selected(value)?;
        if let AccountSelection::Managed { account_id } = &selection {
            let guard = self.lock(account_id)?.try_read_owned().map_err(|_| error("busy"))?;
            let account = self.with_state(|s| {
                let a = s.accounts.iter().find(|a| &a.id == account_id).ok_or_else(|| error("account_not_found"))?;
                if a.state != "ready" {
                    return Err(error("provider_auth_required"));
                }
                Ok(a.clone())
            })?;
            let home = self.home(account_id)?;
            let identity = self.read_identity(&home, account.email.as_deref().unwrap_or_default())?;
            require_identity(&account, &identity)?;
            Ok(AccountLease { selection, runtime: AccountRuntime { home: Some(home), generation: account.auth_generation }, guard: Some(guard) })
        } else {
            Ok(AccountLease { selection, runtime: Default::default(), guard: None })
        }
    }
    pub fn set_default(&self, selection: AccountSelection) -> Result<Value> {
        let _lease = self.acquire(Some(selection.clone()))?;
        self.with_state(|s| {
            s.default_account = selection;
            Ok(())
        })?;
        self.list()
    }
    pub fn rename(&self, id: &str, name: &str) -> Result<Value> {
        let name = name.trim();
        if name.is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
            return Err(error("invalid_params"));
        }
        self.with_state(|s| {
            let a = s.accounts.iter_mut().find(|a| a.id == id && a.state != "deleted").ok_or_else(|| error("account_not_found"))?;
            a.display_name = name.into();
            a.updated_at = now();
            Ok(())
        })?;
        self.list()
    }
    pub async fn clear(&self, id: &str, remove: bool) -> Result<Value> {
        let _guard = self.lock(id)?.try_write_owned().map_err(|_| error("busy"))?;
        let account = self.with_state(|s| s.accounts.iter().find(|a| a.id == id).cloned().ok_or_else(|| error("account_not_found")))?;
        if account.state == "deleted" {
            return Err(error("account_deleted"));
        }
        // 先关闭准入并记录意图，再等待原进程完全退出，最后删除凭据。
        self.with_state(|s| {
            s.accounts.iter_mut().find(|a| a.id == id).unwrap().state = if remove { "deleting" } else { "logging_out" }.into();
            Ok(())
        })?;
        let home = self.home(id)?;
        self.pool.retire_account(&home).await?;
        self.cleanup_account_staging(id)?;
        self.remove_credentials(&home)?;
        self.with_state(|s| {
            let a = s.accounts.iter_mut().find(|a| a.id == id).unwrap();
            a.state = if remove { "deleted" } else { "signed_out" }.into();
            a.auth_generation += 1;
            a.updated_at = now();
            if s.default_account == (AccountSelection::Managed { account_id: id.into() }) {
                s.default_account = AccountSelection::System;
            }
            Ok(())
        })?;
        self.list()
    }
    pub fn start_observing(self: &Arc<Self>) {
        let mut events = self.pool.account_events();
        let service = self.clone();
        self.tasks.lock().unwrap().spawn(async move {
            loop {
                tokio::select! {
                    _=service.shutdown.cancelled()=>break,
                    event=events.recv()=>match event {
                        Ok(notice)=>{
                            let _=service.with_state(|s| {
                                for a in &mut s.accounts {
                                    if a.state=="ready" && a.auth_generation==notice.account.generation && service.home(&a.id).ok().as_ref()==notice.account.home.as_ref() {
                                        if notice.method=="account/updated" {
                                            a.plan=notice.params["planType"].as_str().map(str::to_owned);
                                            if notice.params["authMode"].is_null(){a.state="signed_out".into();}
                                        } else {a.rate_limits=Some(notice.params["rateLimits"].clone());a.usage_read_at=Some(now());}
                                    }
                                }
                                Ok(())
                            });
                            service.changed.send_replace(());
                        },
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_))=>{let _=service.with_state(|s|{for a in &mut s.accounts {a.rate_limits=None;a.usage_read_at=None;}Ok(())});service.changed.send_replace(());},
                        Err(_)=>break,
                    }
                }
            }
        });
    }
    pub fn request_shutdown(&self) {
        self.shutdown.cancel();
        if let Ok(r) = self.running.lock() {
            if let Some(r) = r.as_ref() {
                r.cancel.cancel();
            }
        }
    }
    pub async fn shutdown(&self) {
        self.request_shutdown();
        let mut tasks = std::mem::replace(&mut *self.tasks.lock().unwrap(), tokio::task::JoinSet::new());
        while tasks.join_next().await.is_some() {}
    }
}
