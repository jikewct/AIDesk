//! 组织 Host 的业务服务，处理普通 JSON 请求，并为 AI 流提供业务入口。
use crate::permission_service::{Permission, PermissionRequest, PermissionService, Subject};
use crate::{device_service::Devices, project_service::ProjectService};
use methods::{IPC_METHODS, ipc_permission};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

mod accounts;

mod ai;
pub(crate) mod device;
mod history;
mod outline;
pub(crate) mod methods;
pub(super) mod project;
pub(crate) use super::ApiError;
pub(crate) struct RuntimeApi {
    startup_config: Option<Value>,
    pub(crate) cursors: history::Cursors,
    pub weak_rc_service: std::sync::Weak<aidesk_rc::RcService>,
    pub shutdown_notification: Arc<tokio::sync::Notify>,
    pub provider_accounts: Arc<crate::provider_account_service::ProviderAccountService>,
    pub ai_service: Arc<crate::ai_service::AIService>,
    pub device_manager: Arc<Devices>,
    pub permission_service: Arc<PermissionService>,
    pub file_transfers: crate::file_transfer_service::FileTransferService,
    pub project_service: Arc<ProjectService>,
}
impl RuntimeApi {
    #[cfg(test)]
    pub(crate) fn new(device_manager: Arc<Devices>) -> Self {
        Self::initialize_with_rc_node(
            device_manager.clone(),
            super::initialize_permission_service(&device_manager),
            Default::default(),
            crate::AgentConfig::load_from_environment().unwrap(),
            None,
        )
    }
    pub(crate) fn initialize_with_rc_node(
        device_manager: Arc<Devices>,
        permission_service: Arc<PermissionService>,
        weak_rc_service: std::sync::Weak<aidesk_rc::RcService>,
        agent_config: crate::AgentConfig,
        startup_config: Option<Value>,
    ) -> Self {
        let project_db_path = device_manager.identity().key_path.with_file_name("projects.db");
        let project_service = Arc::new(ProjectService::new(aidesk_storage::ProjectStore::new(project_db_path)));
        let pool = Arc::new(aidesk_agent::Pool::default());
        let provider_accounts = Arc::new(crate::provider_account_service::ProviderAccountService::new(
            device_manager.identity().key_path.parent().unwrap().to_path_buf(),
            project_service.storage(),
            pool.clone(),
        ));
        provider_accounts.start_observing();
        let account_access = aidesk_agent::provider::Access::Account {
            codex: agent_config.account_codex.unwrap_or(true),
            claude: agent_config.account_claude.unwrap_or(true),
        };
        let ai_permission_service = permission_service.clone();
        Self {
            startup_config,
            permission_service,
            provider_accounts: provider_accounts.clone(),
            ai_service: Arc::new(crate::ai_service::AIService::new(
                provider_accounts,
                pool,
                Arc::new(super::sessions::ProjectSessions(project_service.clone())),
                project_service.history(),
                agent_config.launchers,
                move |remote| {
                    use aidesk_agent::provider::Access;
                    // 已建立的连接也要重新校验同账号身份。
                    match remote {
                        None => Access::Local,
                        Some(peer) if ai_permission_service.check(PermissionRequest::new(
                            &Subject::Remote(peer),
                            Permission::AiUseLocalIdentity,
                        )) => account_access,
                        Some(_) => Access::Denied,
                    }
                },
            )),
            file_transfers: Default::default(),
            cursors: Default::default(),
            weak_rc_service,
            shutdown_notification: Default::default(),
            device_manager,
            project_service,
        }
    }
}

pub(crate) const VERSION: u32 = 1;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: u32,
    #[serde(rename = "id")]
    _id: String,
    method: String,
    #[serde(default = "empty_params")]
    params: Value,
}

fn empty_params() -> Value {
    json!({})
}

impl RuntimeApi {
    /// 解析普通 JSON 请求并校验 ID 和版本。项目在执行端授权，其余方法先检查本地权限。
    pub(crate) async fn handle_local_json_request(&self, text: &str) -> String {
        let value: Value = match serde_json::from_str(text) {
            Ok(value) => value,
            Err(_) => {
                return Self::build_json_response(
                    None,
                    Err(ApiError::new("invalid_request", "Invalid JSON request")),
                );
            }
        };
        let id = value
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.len() <= 128)
            .map(str::to_owned);
        use tracing::Instrument;
        let method = value["method"]
            .as_str()
            .and_then(|m| IPC_METHODS.iter().copied().find(|&known| known == m))
            .unwrap_or("unknown");
        let span = tracing::info_span!(
            "ipc.request",
            request_id = id.as_deref().map(crate::log_id),
            method
        );
        if method == "auth.login" {
            tracing::info!(parent: &span, "auth.login_started");
        }
        let start = std::time::Instant::now();
        let result = async {
            if id.is_none() {
                return Err(ApiError::new(
                    "invalid_request",
                    "id must contain 1-128 bytes",
                ));
            }
            let request: Request = serde_json::from_value(value)
                .map_err(|_| ApiError::new("invalid_request", "Invalid request envelope"))?;
            if request.version != VERSION {
                return Err(ApiError::new(
                    "unsupported_version",
                    "Unsupported Runtime API version",
                ));
            }
            let action = ipc_permission(&request.method)
                .ok_or_else(|| ApiError::new("method_not_found", "Unknown Runtime API method"))?;
            // 这里只检查项目方法是否登记。真正的授权在目标 Host 上结合项目或会话执行。
            if request.method.starts_with("project.") {
                return self.route_project_request(request.method, request.params).await;
            }
            self.permission_service
                .require(PermissionRequest::new(&Subject::Local, action))?;
            if request.method.starts_with("file.transfer.") {
                return self.route_file_transfer(&request.method, request.params).await;
            }
            self.dispatch_runtime_and_device_request(&request.method, request.params)
                .await
        }
        .instrument(span.clone())
        .await;
        let duration_ms = start.elapsed().as_millis() as u64;
        match (method, &result) {
            ("auth.login", Ok(value)) => tracing::info!(
                parent: &span,
                duration_ms,
                device_bound = value["device_bound"].as_bool(),
                "auth.login_succeeded"
            ),
            ("auth.register", Ok(_)) => {
                tracing::info!(parent: &span, duration_ms, "auth.registered")
            }
            ("auth.logout", Ok(_)) => tracing::info!(parent: &span, duration_ms, "auth.logged_out"),
            ("auth.restore", Ok(value)) if value["authenticated"] == true => {
                tracing::info!(parent: &span, duration_ms, "auth.restored")
            }
            ("auth.login", Err(e)) => {
                tracing::warn!(parent: &span, error_code = e.code, duration_ms, "auth.login_failed")
            }
            _ => {}
        }
        match &result {
            Err(e) => tracing::warn!(parent:&span,error_code=e.code,duration_ms,"ipc.failed"),
            Ok(_) if duration_ms >= 1000 => tracing::warn!(parent:&span,duration_ms,"ipc.slow"),
            Ok(_) => tracing::debug!(parent:&span,duration_ms,"ipc.completed"),
        }
        Self::build_json_response(id, result)
    }

    /// 沿用请求 ID 封装结果，超限时返回可识别的错误，避免截断 JSON。
    fn build_json_response(
        id: Option<String>,
        result: std::result::Result<Value, ApiError>,
    ) -> String {
        let response = match result {
            Ok(result) => json!({"version": VERSION, "id": id, "result": result}),
            Err(error) => json!({"version": VERSION, "id": id, "error": error}),
        };
        let reply = response.to_string();
        if reply.len() > crate::runtime::transport::ipc::LIMIT {
            json!({"version":VERSION,"id":response["id"],"error":ApiError::new("response_too_large", "Runtime API response exceeds the IPC size limit")}).to_string()
        } else {
            reply
        }
    }
}

impl RuntimeApi {
    /// 本地诊断直接读取快照或节点状态，账号与设备请求先解析成具体操作再交给 Devices。
    async fn dispatch_runtime_and_device_request(
        &self,
        method: &str,
        value: Value,
    ) -> Result<Value, ApiError> {
        match method {
            "runtime.status" => {
                device::validate_empty(value)?;
                let (user, heartbeat) = self.device_manager.snapshot();
                Ok(json!(crate::RuntimeStatus {
                    version: env!("CARGO_PKG_VERSION").into(),
                    endpoint_id: self.device_manager.identity().endpoint_id.clone(),
                    device_code: heartbeat.device_code.clone(),
                    user,
                    heartbeat,
                    node_running: self.weak_rc_service.upgrade().is_some_and(|rc| !rc.is_closed()),
                }))
            }
            "runtime.config" => {
                device::validate_empty(value)?;
                self.startup_config.clone().ok_or_else(|| {
                    ApiError::new(
                        "method_not_found",
                        "This Host has no startup configuration snapshot",
                    )
                })
            }
            "runtime.info" => {
                device::validate_empty(value)?;
                let info = json!({
                    "api_version": VERSION, "runtime_version": env!("CARGO_PKG_VERSION"),
                    "server_origin": self.device_manager.origin, "endpoint_id": self.device_manager.identity().endpoint_id,
                    "methods": IPC_METHODS.iter().copied().filter(|m| *m != "runtime.config" || self.startup_config.is_some()).collect::<Vec<_>>(),
                    "heartbeat": self.device_manager.heartbeat_status(),
                });
                // 在实际采集和发送按键的 Host 内查询。复用独立 Host 时，桌面应用的权限可能不同。
                #[cfg(all(feature = "desktop", target_os = "macos"))]
                let info = {
                    let mut info = info;
                    let (screen, input) = aidesk_rc::embedded::mac_host_permissions();
                    info["mac_permissions"] = json!({"screen": screen, "input": input});
                    info
                };
                Ok(info)
            }
            "runtime.stop" => {
                device::validate_empty(value)?;
                // 这里只通知主循环退出，IPC 会在关闭前完成本次应答和已受理的写入。
                self.shutdown_notification.notify_one();
                Ok(Value::Null)
            }
            _ => {
                self.device_manager
                    .execute(crate::device_service::Operation::parse(method, value)?)
                    .await
            }
        }
    }
}
