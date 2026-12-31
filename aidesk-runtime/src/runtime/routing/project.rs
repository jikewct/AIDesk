use super::{RequestTarget, resolve_request_target};
use crate::{
    permission_service::Subject,
    runtime::api::project::Operation,
    runtime::api::{ApiError, RuntimeApi},
};
use serde_json::{Value, json};

fn invalid() -> ApiError {
    ApiError::new("invalid_params", "Invalid project request")
}
fn network() -> ApiError {
    ApiError::new("network_error", "Cannot reach remote project service")
}
fn protocol() -> ApiError {
    ApiError::new("protocol_error", "Invalid project response")
}

impl RuntimeApi {
    /// 先剥离路由字段，再解析项目操作。无设备码时本机执行，否则校验端点后只转发操作本身。
    pub(crate) async fn route_project_request(
        &self,
        method: String,
        mut params: Value,
    ) -> Result<Value, ApiError> {
        let fields = params.as_object_mut().ok_or_else(invalid)?;
        let device_code = fields.remove("device_code");
        let expected_endpoint_id = fields.remove("expected_endpoint_id");
        let operation: Operation = serde_json::from_value(json!({"method":method,"params":params}))
            .map_err(|_| invalid())?;
        let target = resolve_request_target(
            &self.device_manager,
            device_code.as_ref(),
            expected_endpoint_id.as_ref(),
        )
        .await?;
        let RequestTarget::Remote {
            endpoint_id: target_endpoint_id,
        } = target
        else {
            return operation
                .authorize_and_execute_project_operation(self, Subject::Local)
                .await;
        };
        // 路由字段已剥离，远端收到的操作不能再次指定目标。
        let request_bytes = serde_json::to_vec(&operation).map_err(|_| invalid())?;
        if request_bytes.len() > 64 * 1024 {
            return Err(invalid());
        }
        let rc_service = self.weak_rc_service.upgrade().ok_or_else(network)?;
        tracing::debug!(device_id=%crate::log_id(&target_endpoint_id),"project.remote_request");
        let response_bytes = rc_service
            .send_remote_project_request(&target_endpoint_id, &request_bytes)
            .await
            .map_err(|_| network())?;
        // 远端只返回业务结果或错误码，由本机重建面向客户端的错误信息。
        let reply: Value = serde_json::from_slice(&response_bytes).map_err(|_| protocol())?;
        match (
            reply.get("result"),
            reply.get("error").and_then(Value::as_str),
        ) {
            (Some(value), None) => Ok(value.clone()),
            (None, Some(code)) => Err(match code {
                "forbidden" => ApiError::new("forbidden", "Remote project access denied"),
                "invalid_params" => invalid(),
                "project_dir_missing" => ApiError::new("project_dir_missing", "Project directory not found"),
                "project_not_directory" => ApiError::new("project_not_directory", "Project path is not a directory"),
                "project_access_denied" => ApiError::new("project_access_denied", "Project directory access denied"),
                "transcript_dir_invalid" => ApiError::new("transcript_dir_invalid", "Invalid session directory"),
                "transcript_create_failed" => ApiError::new("transcript_create_failed", "Cannot create session transcript"),
                "path_unavailable" => {
                    ApiError::new("path_unavailable", "Remote directory unavailable")
                }
                "not_found" => ApiError::new("not_found", "Project or AI session not found"),
                "project_store_error" => {
                    ApiError::new("project_store_error", "Remote project index unavailable")
                }
                "response_too_large" => {
                    ApiError::new("response_too_large", "Remote response too large")
                }
                "busy" => ApiError::new("busy", "Remote project is busy"),
                _ => protocol(),
            }),
            _ => Err(protocol()),
        }
    }
}

/// 用连接提供的对端身份执行项目操作。报文类型不包含二次转发、设备管理或终端命令。
pub(in crate::runtime) async fn handle_remote_project_request(
    remote_project_api: crate::runtime::host::RemoteProjectApi,
    remote_endpoint_id: String,
    request_bytes: Vec<u8>,
) -> Vec<u8> {
    // 持有读锁直到操作结束并生成应答，关闭流程取得写锁后会撤下入口。
    let project_api_guard = remote_project_api.read().await;
    let result = async {
        let runtime_api = project_api_guard.as_ref().ok_or_else(network)?;
        // 文件任务使用独立前缀，报文不含源端路由，禁止收到请求后再次转发。
        if let Some(bytes) = request_bytes.strip_prefix(super::transfer::PREFIX) {
            return runtime_api.execute_remote_transfer(&remote_endpoint_id, bytes);
        }
        let project_operation: Operation =
            serde_json::from_slice(&request_bytes).map_err(|_| invalid())?;
        project_operation
            .authorize_and_execute_project_operation(
                runtime_api,
                Subject::Remote(&remote_endpoint_id),
            )
            .await
    }
    .await;
    let reply = match result {
        Ok(value) => json!({"result":value}),
        Err(error) => json!({"error":error.code}),
    };
    let response_bytes = reply.to_string().into_bytes();
    if response_bytes.len() > crate::runtime::transport::ipc::LIMIT {
        br#"{"error":"response_too_large"}"#.to_vec()
    } else {
        response_bytes
    }
}
