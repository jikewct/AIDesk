//! 组织 Host 的业务服务，处理普通 JSON 请求，并为 AI 流提供业务入口。
use crate::permission_service::{Permission, PermissionRequest, PermissionService, Subject};
use crate::{device_service::Devices, project_service::ProjectService};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub(crate) mod ai;
pub(crate) mod device;
mod history;
pub(super) mod project;
pub(crate) use super::ApiError;
pub(crate) struct RuntimeApi {
    startup_config: Option<Value>,
    pub(crate) cursors: history::Cursors,
    pub weak_rc_service: std::sync::Weak<aidesk_rc::RcService>,
    pub shutdown_notification: Arc<tokio::sync::Notify>,
    pub ai_service: Arc<crate::ai_service::AIService>,
    pub device_manager: Arc<Devices>,
    pub permission_service: Arc<PermissionService>,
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
        let account_codex = agent_config.account_codex.unwrap_or(false);
        let ai_permission_service = permission_service.clone();
        Self {
            startup_config,
            permission_service,
            ai_service: Arc::new(crate::ai_service::AIService::new(
                Arc::new(super::sessions::ProjectSessions(project_service.clone())),
                project_service.history(),
                agent_config.launchers,
                move |remote| {
                    use aidesk_agent::provider::Access;
                    // Recheck live membership even on an already authorized stream.
                    match remote {
                        None => Access::Local,
                        Some(peer)
                            if account_codex
                                && ai_permission_service.check(PermissionRequest::new(
                                    &Subject::Remote(peer),
                                    Permission::AiUseLocalIdentity,
                                )) =>
                        {
                            Access::Account
                        }
                        Some(_) => Access::Isolated,
                    }
                },
            )),
            cursors: Default::default(),
            weak_rc_service,
            shutdown_notification: Default::default(),
            device_manager,
            project_service,
        }
    }
}

pub(crate) const VERSION: u32 = 1;
pub(crate) const METHODS: &[&str] = &[
    "ai.connect",
    "project.open",
    "project.list",
    "project.get",
    "project.rename",
    "project.remove",
    "project.session.create",
    "project.session.list",
    "project.session.get",
    "project.session.rename",
    "project.session.remove",
    "runtime.info",
    "runtime.config",
    "runtime.status",
    "runtime.stop",
    "device.identity",
    "auth.register",
    "auth.login",
    "auth.logout",
    "auth.restore",
    "auth.me",
    "device.code",
    "device.bind",
    "device.list",
    "device.directory",
    "device.get",
    "device.rename",
    "device.unbind",
    "device.heartbeat",
    "device.heartbeat.status",
];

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
            .and_then(|m| METHODS.iter().copied().find(|&known| known == m))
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
            if request.method.starts_with("project.") && METHODS.contains(&request.method.as_str())
            {
                return self
                    .route_project_request(request.method, request.params)
                    .await;
            }
            let action = match request.method.as_str() {
                "runtime.stop" => Permission::RuntimeManage,
                "runtime.status" | "runtime.info" | "runtime.config" => Permission::RuntimeRead,
                "auth.login" | "auth.logout" | "auth.register" | "auth.restore" | "device.bind"
                | "device.rename" | "device.unbind" | "device.heartbeat" => {
                    Permission::DeviceManage
                }
                _ => Permission::DeviceRead,
            };
            self.permission_service
                .require(PermissionRequest::new(&Subject::Local, action))?;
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
                Ok(json!({
                    "api_version": VERSION, "runtime_version": env!("CARGO_PKG_VERSION"),
                    "server_origin": self.device_manager.origin, "endpoint_id": self.device_manager.identity().endpoint_id,
                    "methods": METHODS.iter().copied().filter(|m| *m != "runtime.config" || self.startup_config.is_some()).collect::<Vec<_>>(),
                    "heartbeat": self.device_manager.heartbeat_status(),
                }))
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
