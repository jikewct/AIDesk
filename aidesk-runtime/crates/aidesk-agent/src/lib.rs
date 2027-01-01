//! Native Agent processes and provider protocols.
mod activity;
mod claude_code;
mod codex;
mod codex_pool;
pub mod login;
mod process;
pub mod provider;
mod usage;
use aidesk_types::{Activity, ModelInfo, Provider, ProviderInfo, SessionContext, TokenUsage};
pub use codex_pool::{AccountNotice, Pool};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
pub type Peer = Option<Arc<str>>;
#[derive(Debug)]
pub struct AgentError(pub &'static str);
type Result<T> = std::result::Result<T, AgentError>;
fn error(code: &'static str) -> AgentError {
    AgentError(code)
}
fn failed() -> AgentError {
    error("provider_error")
}
fn busy() -> AgentError {
    error("busy")
}
pub trait SessionBinding: Send + Sync {
    fn bind(&self, id: &str) -> Result<()>;
}
impl Pool {
    pub async fn models(
        &self,
        kind: Provider,
        path: &std::path::Path,
        remote: &Peer,
        account: &provider::AccountRuntime,
    ) -> Result<(Vec<ModelInfo>, &'static str)> {
        match kind {
            Provider::Codex => {
                let instance = self.get(path, remote, None, account).await?;
                Ok((codex::models(&instance).await?, "provider"))
            }
            Provider::ClaudeCode => Ok(claude_code::models(path).await),
        }
    }
}
