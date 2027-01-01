use crate::ServiceError;
use aidesk_storage::ProjectStore;
pub use aidesk_storage::{AiSession, Project};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
mod execution;
pub(crate) use execution::SessionLease;
type Result<T> = std::result::Result<T, ServiceError>;
fn storage_error() -> ServiceError {
    ServiceError::new("project_store_error", "Cannot read or write the project index")
}
fn invalid() -> ServiceError {
    ServiceError::new("invalid_params", "Invalid project parameters")
}
fn label(value: String) -> Result<String> {
    let s = value.trim();
    if s.is_empty() || s.len() > 1024 || s.chars().any(char::is_control) {
        return Err(invalid());
    }
    Ok(s.to_owned())
}

pub(crate) struct ProjectService {
    active: Mutex<HashMap<String, String>>,
    store: Arc<ProjectStore>,
}
impl ProjectService {
    pub(crate) fn new(store: ProjectStore) -> Self {
        Self { active: Default::default(), store: Arc::new(store) }
    }

    pub(crate) fn storage(&self) -> Arc<ProjectStore> {
        self.store.clone()
    }

    pub(crate) fn history(&self) -> aidesk_storage::history::Index {
        aidesk_storage::history::Index::new(self.store.clone())
    }
    pub(crate) fn lookup(&self, s: &str) -> Result<(AiSession, Option<String>, Option<u64>)> {
        Ok(self.store.lookup(s)?)
    }
    pub(crate) fn summaries(
        &self,
        p: Option<&str>,
        keyword: Option<&str>,
        state: Option<&str>,
        before: Option<(u64, &str)>,
        limit: u64,
    ) -> Result<Vec<aidesk_storage::SessionSummary>> {
        Ok(self.store.summaries(p, keyword, state, before, limit)?)
    }
    pub(crate) fn create_configured(
        &self,
        p: String,
        title: Option<String>,
        provider: &str,
        config: aidesk_types::AiConfig,
        account: Option<&aidesk_types::AccountSelection>,
    ) -> Result<AiSession> {
        Ok(self.store.create_configured(
            p,
            label(title.unwrap_or_else(|| "新会话".into()))?,
            Some(provider),
            config.model,
            config.reasoning_effort,
            account,
        )?)
    }
    pub(crate) fn update_configured(
        &self,
        s: &str,
        title: Option<String>,
        config: &aidesk_types::AiConfig,
        account: Option<&aidesk_types::AccountSelection>,
    ) -> Result<()> {
        Ok(self.store.update_configured(s, title.map(label).transpose()?, config, account)?)
    }
    pub(crate) fn open(&self, path: String) -> Result<Project> {
        Ok(self.store.open(path)?)
    }
    pub(crate) fn list(&self) -> Result<Vec<Project>> {
        Ok(self.store.list()?)
    }
    pub(crate) fn get(&self, id: String) -> Result<Project> {
        Ok(self.store.get(id)?)
    }
    pub(crate) fn rename(&self, id: String, name: String) -> Result<Project> {
        Ok(self.store.rename(id, label(name)?)?)
    }

    pub(crate) fn remove(&self, id: String) -> Result<()> {
        // Hold the registry lock through commit so a new lease cannot race removal.
        let active = self.active.lock().map_err(|_| storage_error())?;
        if active.values().any(|project| project == &id) {
            return Err(busy());
        }
        Ok(self.store.remove(id)?)
    }
    pub(crate) fn create_session(&self, project: String, title: Option<String>) -> Result<AiSession> {
        let title = label(title.unwrap_or_else(|| "新会话".into()))?;
        Ok(self.store.create_session(project, title)?)
    }
    pub(crate) fn list_sessions(&self, project: String) -> Result<Vec<AiSession>> {
        Ok(self.store.list_sessions(project)?)
    }
    pub(crate) fn get_session(&self, project: String, session: String) -> Result<AiSession> {
        Ok(self.store.get_session(project, session)?)
    }
    pub(crate) fn rename_session(&self, project: String, session: String, title: String) -> Result<AiSession> {
        Ok(self.store.rename_session(project, session, label(title)?)?)
    }
    pub(crate) fn remove_session(&self, project: String, session: String) -> Result<()> {
        let active = self.active.lock().map_err(|_| storage_error())?;
        if active.get(&session) == Some(&project) {
            return Err(busy());
        }
        Ok(self.store.remove_session(project, session)?)
    }
}
fn busy() -> ServiceError {
    ServiceError::new("busy", "AI session is running")
}
