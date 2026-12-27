use super::*;
use aidesk_types::{AiConfig, SessionContext};
pub(crate) struct SessionLease {
    owner: Arc<ProjectService>,
    session: String,
}
impl Drop for SessionLease {
    fn drop(&mut self) {
        if let Ok(mut active) = self.owner.active.lock() {
            active.remove(&self.session);
        }
    }
}

impl ProjectService {
    pub(crate) fn context(&self, p: &str, s: &str) -> Result<SessionContext> {
        Ok(self.store.context(p, s)?)
    }
    pub(crate) fn configure_session(&self, p: &str, s: &str, config: &AiConfig) -> Result<()> {
        Ok(self.store.configure_session(p, s, config)?)
    }
    pub(crate) fn touch_session(&self, s: &str) -> Result<()> {
        Ok(self.store.touch_session(s)?)
    }
    pub(crate) fn acquire_session(
        self: &Arc<Self>,
        p: &str,
        s: &str,
        provider: &str,
    ) -> Result<SessionLease> {
        let mut active = self.active.lock().map_err(|_| storage_error())?;
        if active.contains_key(s) {
            return Err(busy());
        }

        self.store.claim_provider(p, s, provider)?;
        active.insert(s.into(), p.into());
        Ok(SessionLease {
            owner: self.clone(),
            session: s.into(),
        })
    }
}
impl SessionLease {
    pub(crate) fn bind(&self, resume: &str) -> Result<()> {
        Ok(self.owner.store.bind(&self.session, resume)?)
    }
}
