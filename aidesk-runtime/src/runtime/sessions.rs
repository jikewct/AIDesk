//! 通过会话租约协调项目占用和提供方身份绑定，避免两个服务直接依赖。
use super::ApiError;
use crate::{
    ai_service::Sessions,
    project_service::{ProjectService, SessionLease},
};
use aidesk_agent::{AgentError, SessionBinding};
use aidesk_types::{AiConfig, SessionContext};
use std::sync::Arc;

pub(super) struct ProjectSessions(pub Arc<ProjectService>);
impl Sessions for ProjectSessions {
    fn context(&self, p: &str, s: &str) -> Result<SessionContext, ApiError> {
        self.0.context(p, s)
    }
    fn configure_session(
        &self,
        s: &str,
        title: Option<String>,
        config: &AiConfig,
        account: Option<&aidesk_types::AccountSelection>,
    ) -> Result<(), ApiError> {
        self.0.update_configured(s, title, config, account)
    }
    fn bind_account(&self, s: &str, account: &aidesk_types::AccountSelection) -> Result<(), ApiError> {
        Ok(self.0.storage().set_session_account(s, account)?)
    }
    fn touch_session(&self, s: &str) -> Result<(), ApiError> {
        self.0.touch_session(s)
    }
    fn acquire_session(&self, p: &str, s: &str, provider: &str) -> Result<Arc<dyn SessionBinding>, ApiError> {
        Ok(Arc::new(self.0.acquire_session(p, s, provider)?))
    }
}
impl SessionBinding for SessionLease {
    fn bind(&self, id: &str) -> Result<(), AgentError> {
        self.bind(id).map_err(|e| AgentError(e.code))
    }
}
impl From<AgentError> for ApiError {
    fn from(e: AgentError) -> Self {
        match e.0 {
            "project_store_error" => Self::new(e.0, "Cannot read or write the project index"),
            _ => crate::ai_service::error(e.0),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use aidesk_storage::ProjectStore;

    #[test]
    fn lease_protects_both_session_and_project_until_last_owner_drops() {
        let dir = tempfile::tempdir().unwrap();
        let store = ProjectStore::new(dir.path().join("projects.db"));
        let project = store.open(dir.path().to_str().unwrap().to_owned()).unwrap();
        let session = store.create_session(project.id.clone(), "test".into()).unwrap();
        let projects = Arc::new(ProjectService::new(store));
        let sessions = ProjectSessions(projects.clone());
        let acquire = || sessions.acquire_session(&project.id, &session.id, "codex");
        let remove_session = || projects.remove_session(project.id.clone(), session.id.clone());
        let remove_project = || projects.remove(project.id.clone());
        let lease = acquire().unwrap();
        let worker = lease.clone();
        drop(lease);
        assert!(matches!(acquire(), Err(e) if e.code == "busy"));
        for op in [remove_project(), remove_session()] {
            assert_eq!(op.unwrap_err().code, "busy");
        }
        worker.bind("resume-1").unwrap();
        assert_eq!(worker.bind("resume-2").unwrap_err().0, "resume_unavailable");
        assert_eq!(sessions.context(&project.id, &session.id).unwrap().resume.as_deref(), Some("resume-1"));
        drop(worker);
        remove_session().unwrap();
        assert!(matches!(acquire(), Err(e) if e.code == "not_found"));
        remove_project().unwrap();
    }
}
