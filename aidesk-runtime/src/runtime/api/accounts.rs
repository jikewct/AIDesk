//! 账户请求先由 AI 入口鉴权，再分发到目标设备的账户服务。
use super::{ApiError, RuntimeApi};
use aidesk_types::AccountSelection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::watch;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    #[serde(default)]
    provider: Option<String>,
    account_id: Option<String>,
    account: Option<AccountSelection>,
    operation_id: Option<String>,
    login_id: Option<String>,
    display_name: Option<String>,
    #[serde(default)]
    device_code: bool,
    #[serde(default)]
    auto_add: bool,
    #[serde(default)]
    watch: bool,
}
fn required(v: Option<String>) -> Result<String, ApiError> {
    v.filter(|s| !s.is_empty()).ok_or_else(|| super::ai::invalid())
}
impl RuntimeApi {
    pub(super) async fn execute_account_command(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        peer: crate::ai_service::Peer,
    ) -> Result<(Value, Option<watch::Receiver<()>>), ApiError> {
        // 每个动作单独限定字段，拒绝把客户端路径或凭据透传到服务。
        let allowed = match method {
            "ai.account.list" => "provider watch",
            "ai.account.get" => "provider account_id",
            "ai.account.default.set" => "provider account",
            "ai.account.login.start" => "provider operation_id account_id device_code auto_add",
            "ai.account.login.get" => "provider login_id watch",
            "ai.account.login.cancel" | "ai.account.login.confirm" => "provider login_id",
            "ai.account.rename" => "provider account_id display_name",
            "ai.account.logout" | "ai.account.remove" => "provider account_id",
            "ai.account.usage.get" => "provider account",
            _ => return Err(ApiError::new("unsupported_method", "Unsupported account method")),
        };
        super::ai::fields(&params, allowed)?;
        let p: Params = serde_json::from_value(params).map_err(|_| super::ai::invalid())?;
        if p.provider.as_deref().is_some_and(|s| s != "codex") {
            return Err(ApiError::new("account_scope_mismatch", "Only Codex supports managed accounts"));
        }
        let feed = if p.watch { Some(self.provider_accounts.watch()) } else { None };
        let value = match method {
            "ai.account.list" => self.provider_accounts.list()?,
            "ai.account.get" => {
                let id = required(p.account_id)?;
                self.provider_accounts.list()?["accounts"]
                    .as_array()
                    .and_then(|a| a.iter().find(|a| a["id"] == id))
                    .cloned()
                    .ok_or_else(|| ApiError::new("account_not_found", "Provider account not found"))?
            }
            "ai.account.default.set" => self.provider_accounts.set_default(p.account.ok_or_else(super::ai::invalid)?)?,
            "ai.account.login.start" => self.provider_accounts.login_start(
                self.ai_service.local_codex_executable()?,
                required(p.operation_id)?,
                p.account_id,
                p.device_code,
                p.auto_add,
            )?,
            "ai.account.login.get" => self.provider_accounts.login_get(&required(p.login_id)?)?,
            "ai.account.login.cancel" => self.provider_accounts.login_cancel(&required(p.login_id)?)?,
            "ai.account.login.confirm" => self.provider_accounts.login_confirm(&required(p.login_id)?)?,
            "ai.account.rename" => self.provider_accounts.rename(&required(p.account_id)?, &required(p.display_name)?)?,
            "ai.account.logout" | "ai.account.remove" => self.provider_accounts.clear(&required(p.account_id)?, method.ends_with("remove")).await?,
            "ai.account.usage.get" => {
                json!({"usage":self.ai_service.usage(aidesk_types::Provider::Codex,peer,p.account).await?,"read_at":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64})
            }
            _ => unreachable!(),
        };
        Ok((value, feed))
    }
}
