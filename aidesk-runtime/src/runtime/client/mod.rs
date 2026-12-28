//! Business clients attach to the owning Host.
mod ai;
mod command;
mod device;
mod project;
mod remote;
pub(crate) mod subscription;
use crate::runtime::transport::ipc;
pub use ai::*;
use aidesk_device::{Device, LocalDeviceInfo, User};
use anyhow::{Context, Result, ensure};
pub use project::ProjectClient;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
pub use subscription::{AiStreamEvent, AiSubscription};

static REQUEST_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Deserialize)]
pub struct RuntimeStatus {
    pub version: String,
    pub endpoint_id: String,
    pub device_code: Option<String>,
    pub user: Option<User>,
    pub heartbeat: crate::HeartbeatStatus,
    pub node_running: bool,
}

#[derive(Serialize, Deserialize)]
pub struct RuntimeInfo {
    pub api_version: u32,
    pub runtime_version: String,
    pub endpoint_id: String,
    pub server_origin: String,
    pub methods: Vec<String>,
    pub heartbeat: crate::HeartbeatStatus,
}

#[derive(Deserialize)]
pub struct AccountDirectory {
    pub user: User,
    pub devices: Vec<Device>,
}

#[derive(Serialize, Deserialize)]
pub struct Login {
    pub user: User,
    pub device_bound: bool,
    pub binding_error: Option<RemoteError>,
}

#[derive(Deserialize)]
pub struct RestoredSession {
    pub authenticated: bool,
    pub user: Option<User>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct RemoteError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
}

impl std::fmt::Display for RemoteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for RemoteError {}

#[derive(Clone)]
pub struct RuntimeClient {
    pub(crate) connections: crate::runtime::client::subscription::Connections,
    ipc: ipc::Client,
    identity: LocalDeviceInfo,
    origin: String,
}

impl RuntimeClient {
    /// 在阻塞线程中从数据目录发现并核验已有 Host，连接失败不会启动新实例。
    pub async fn connect_to_local_host(data_dir: Option<&Path>) -> Result<Self> {
        let dir = aidesk_device::resolve_data_dir(data_dir)?;
        tokio::task::spawn_blocking(move || Self::connect_using_device_key_path(dir.join("device.key"))).await?
    }

    /// 兼容已有调用方。
    pub async fn connect(data_dir: Option<&Path>) -> Result<Self> {
        Self::connect_to_local_host(data_dir).await
    }

    pub fn from_key(key: PathBuf) -> Result<Self> {
        Self::connect_using_device_key_path(key)
    }

    /// 对照 IPC 描述文件、运行信息和设备身份，确认端点及密钥路径属于同一实例。
    pub fn connect_using_device_key_path(key: PathBuf) -> Result<Self> {
        let key = std::path::absolute(key)?;
        let ipc = ipc::Client::discover(&key)?;
        let info: RuntimeInfo = serde_json::from_value(call(&ipc, "runtime.info", json!({}))?)?;
        ensure!(
            info.endpoint_id == ipc.endpoint_id(),
            "Runtime identity mismatch"
        );
        let identity: LocalDeviceInfo =
            serde_json::from_value(call(&ipc, "device.identity", json!({}))?)?;
        ensure!(
            identity.endpoint_id == ipc.endpoint_id(),
            "Runtime identity mismatch"
        );
        // Canonicalization follows the directory, without reading key contents.
        ensure!(
            std::fs::canonicalize(&identity.key_path)? == std::fs::canonicalize(&key)?,
            "Runtime data directory mismatch"
        );
        let origin = info.server_origin;
        Ok(Self {
            ipc,
            connections: Default::default(),
            identity,
            origin,
        })
    }

    pub fn identity(&self) -> &LocalDeviceInfo {
        &self.identity
    }

    pub fn server_origin(&self) -> &str {
        &self.origin
    }

    pub(crate) fn node_request(&self) -> aidesk_rc::embedded::NodeRequest {
        let ipc = self.ipc.clone();
        std::sync::Arc::new(move |request| ipc.request(request))
    }

    /// Ask the Host owner to shut down. The acknowledgement precedes cleanup.
    pub async fn request_stop(&self) -> Result<()> {
        self.request("runtime.stop", json!({})).await
    }

    /// Last known Host state. Does not revalidate the account or contact the network.
    pub async fn status(&self) -> Result<RuntimeStatus> {
        self.request("runtime.status", json!({})).await
    }

    /// Read the authenticated local Host's immutable startup snapshot.
    pub async fn config(&self) -> Result<Value> {
        self.request("runtime.config", json!({})).await
    }

    pub async fn info(&self) -> Result<RuntimeInfo> {
        self.request("runtime.info", json!({})).await
    }

    pub(crate) async fn request<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
    ) -> Result<T> {
        let ipc = self.ipc.clone();
        let method = method.to_owned();
        // Transport failures are never automatically retried: a write may have committed.
        let value = tokio::task::spawn_blocking(move || call(&ipc, &method, params)).await??;
        Ok(serde_json::from_value(value)?)
    }
}

fn call(ipc: &ipc::Client, method: &str, params: Value) -> Result<Value> {
    let id = format!(
        "cli-{}-{}",
        std::process::id(),
        REQUEST_ID.fetch_add(1, Ordering::Relaxed)
    );
    let response =
        ipc.request(&json!({"version":1,"id":id,"method":method,"params":params}).to_string())?;
    let response: Value =
        serde_json::from_str(&response).context("invalid Runtime API response")?;
    ensure!(
        response["version"] == 1 && response["id"] == id,
        "Runtime API version or request ID mismatch"
    );
    match (response.get("result"), response.get("error")) {
        (Some(result), None) => Ok(result.clone()),
        (None, Some(error)) => Err(serde_json::from_value::<RemoteError>(error.clone())?.into()),
        _ => anyhow::bail!("invalid Runtime API response envelope"),
    }
}
