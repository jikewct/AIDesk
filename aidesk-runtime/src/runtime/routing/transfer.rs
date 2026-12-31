use crate::{
    file_transfer_service::{Options, Upload},
    permission_service::{Permission, PermissionRequest, Subject},
    runtime::{
        ApiError,
        api::{RuntimeApi, device::validate_code},
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;
pub(super) const PREFIX: &[u8] = b"file.transfer/1\n";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Location {
    device_code: String,
    endpoint_id: Option<String>,
    path: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Start {
    task_id: Uuid,
    source: Location,
    target: Location,
    #[serde(default)]
    options: Options,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Query {
    task_id: Uuid,
    source_device_code: String,
    source_endpoint_id: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
enum Operation {
    Start(Upload),
    Get(Uuid),
    Cancel(Uuid),
}
fn invalid() -> ApiError {
    ApiError::new("invalid_params", "Invalid transfer request")
}
fn denied() -> ApiError {
    ApiError::new("forbidden", "Transfer access denied")
}
fn network() -> ApiError {
    ApiError::new("network_error", "Cannot reach source device")
}
impl RuntimeApi {
    fn transfer_endpoint(&self, code: &str, expected: Option<&str>) -> Result<String, ApiError> {
        validate_code(code)?;
        let endpoint = self.device_manager.verified_endpoint(code).ok_or_else(denied)?;
        if expected.is_some_and(|id| id != endpoint) {
            return Err(ApiError::new("conflict", "Device identity changed"));
        }
        Ok(endpoint)
    }

    /// 本机先核对两台设备，发给源端的请求只携带目标设备和两端路径。
    pub(crate) async fn route_file_transfer(&self, method: &str, params: Value) -> Result<Value, ApiError> {
        let (source, operation) = if method == "file.transfer.start" {
            let start: Start = serde_json::from_value(params).map_err(|_| invalid())?;
            let source = self.transfer_endpoint(&start.source.device_code, start.source.endpoint_id.as_deref())?;
            let target = self.transfer_endpoint(&start.target.device_code, start.target.endpoint_id.as_deref())?;
            if source == target {
                return Err(invalid());
            }
            (
                source,
                Operation::Start(Upload {
                    task_id: start.task_id,
                    source_path: start.source.path,
                    target_path: start.target.path,
                    target_code: start.target.device_code,
                    target_endpoint: target,
                    options: start.options,
                }),
            )
        } else {
            let query: Query = serde_json::from_value(params).map_err(|_| invalid())?;
            let source = self.transfer_endpoint(&query.source_device_code, query.source_endpoint_id.as_deref())?;
            (source, if method == "file.transfer.get" { Operation::Get(query.task_id) } else { Operation::Cancel(query.task_id) })
        };
        let mut bytes = PREFIX.to_vec();
        serde_json::to_writer(&mut bytes, &operation).map_err(|_| invalid())?;
        if bytes.len() > 65536 {
            return Err(invalid());
        }
        let rc = self.weak_rc_service.upgrade().ok_or_else(network)?;
        let reply = rc.send_remote_project_request(&source, &bytes).await.map_err(|_| network())?;
        let mut response: Value = serde_json::from_slice(&reply).map_err(|_| network())?;
        match response["error"].as_str() {
            Some("forbidden") => Err(denied()),
            Some("not_found") => Err(ApiError::new("not_found", "Transfer not found")),
            Some("conflict") => Err(ApiError::new("conflict", "Transfer or device changed")),
            Some("busy") => Err(ApiError::new("busy", "Source device busy")),
            Some("invalid_params") => Err(invalid()),
            None if response["result"]["taskId"].is_string() => Ok(response["result"].take()),
            _ => Err(ApiError::new("protocol_error", "Unsupported transfer response")),
        }
    }

    /// 源设备用连接身份限定任务所有者。账号撤权与显式取消均关闭数据流。
    pub(super) fn execute_remote_transfer(&self, owner: &str, bytes: &[u8]) -> Result<Value, ApiError> {
        let operation: Operation = serde_json::from_slice(bytes).map_err(|_| invalid())?;
        let subject = Subject::Remote(owner);
        self.permission_service.require(PermissionRequest::new(&subject, Permission::FileRead))?;
        let status = match operation {
            Operation::Get(id) => self.file_transfers.transfer_status(owner, id, false)?,
            Operation::Cancel(id) => {
                self.permission_service.require(PermissionRequest::new(&subject, Permission::FileWrite))?;
                self.file_transfers.transfer_status(owner, id, true)?
            }
            Operation::Start(upload) => {
                self.permission_service.require(PermissionRequest::new(&subject, Permission::FileWrite))?;
                let target = self.transfer_endpoint(&upload.target_code, Some(&upload.target_endpoint))?;
                if owner == target {
                    return Err(invalid());
                }
                let owner_revoked = self.device_manager.account_revocation(owner).ok_or_else(denied)?;
                let target_revoked = self.device_manager.account_revocation(&target).ok_or_else(denied)?;
                let path = std::path::PathBuf::from(&upload.source_path);
                if !path.is_absolute() || upload.source_path.contains('\0') || upload.target_path.contains('\0') {
                    return Err(invalid());
                }
                let remote = upload.target_path.clone();
                let windows = self.device_manager.verified_windows_platform(&target).ok_or_else(denied)?;
                let absolute = if windows { crate::remote_service::windows_absolute(&remote) } else { remote.starts_with('/') };
                if !absolute {
                    return Err(invalid());
                }
                let endpoint = target.parse().map_err(|_| invalid())?;
                let rc = self.weak_rc_service.upgrade().ok_or_else(network)?;
                let options = crate::CopyOptions { excludes: upload.options.excludes.clone(), max_bytes: upload.options.max_bytes, admin: false };
                self.file_transfers.start_transfer(owner, upload, aidesk_rc::embedded::matches_exclude, move |cancel, progress| async move {
                    let stop = async {
                        tokio::select! {
                            _ = cancel.cancelled() => {},
                            _ = owner_revoked.cancelled() => {},
                            _ = target_revoked.cancelled() => {},
                        }
                    };
                    rc.upload_with_progress(endpoint, path, remote, options, stop, progress).await
                })?
            }
        };
        serde_json::to_value(status).map_err(|_| invalid())
    }
}
