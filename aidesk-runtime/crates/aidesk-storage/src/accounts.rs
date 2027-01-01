//! 提供方账户元数据和会话绑定复用项目数据库，凭据不进入数据库。
use super::*;
use aidesk_types::AccountSelection;
impl ProjectStore {
    pub fn account_state(&self) -> Result<Option<serde_json::Value>> {
        self.with_db(|db| {
            let body: Option<String> = db.query_row("SELECT body FROM provider_account_state WHERE id=1", [], |r| r.get(0)).optional()?;
            body.map(|s| serde_json::from_str(&s).map_err(|_| storage_error())).transpose()
        })
    }
    pub fn save_account_state(&self, body: &serde_json::Value) -> Result<()> {
        self.with_db(|db| {
            db.execute("INSERT INTO provider_account_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body", [body.to_string()])?;
            Ok(())
        })
    }
    pub fn session_account(&self, sid: &str) -> Result<Option<AccountSelection>> {
        self.with_db(|db| {
            let body: Option<String> =
                db.query_row("SELECT account FROM ai_sessions WHERE id=? AND hidden=0", [sid], |r| r.get(0)).optional()?.ok_or_else(missing)?;
            body.map(|s| serde_json::from_str(&s).map_err(|_| storage_error())).transpose()
        })
    }
    pub fn set_session_account(&self, sid: &str, account: &AccountSelection) -> Result<()> {
        self.with_db(|db| {
            let body = serde_json::to_string(account).map_err(|_| storage_error())?;
            let changed =
                db.execute("UPDATE ai_sessions SET account=?1 WHERE id=?2 AND hidden=0 AND (resume_id IS NULL OR account=?1)", params![body, sid])?;
            if changed != 1 {
                return Err(StorageError::new("account_locked", "Native session is bound to its account"));
            }
            Ok(())
        })
    }
}
