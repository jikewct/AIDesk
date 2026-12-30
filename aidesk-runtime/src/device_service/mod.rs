//! 协调前台账号操作、本机在线状态和同一账号下的设备成员。
pub(crate) mod heartbeat;
use crate::ServiceError;
use aidesk_device::{DeviceService, Error, LocalDeviceInfo};
type PeerSync = std::sync::Arc<dyn Fn(&[String]) -> anyhow::Result<()> + Send + Sync>;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;

struct Snapshot {
    user: Option<aidesk_device::User>,
    heartbeat: crate::HeartbeatStatus,
}

pub(crate) struct Devices {
    device_service: Mutex<DeviceService>,
    requests: Mutex<()>,
    pub(crate) peers_changed: tokio::sync::Notify,
    identity: LocalDeviceInfo,
    pub(crate) origin: String,
    snapshot: std::sync::RwLock<Snapshot>,
    account_peers: std::sync::RwLock<std::collections::HashSet<String>>,
    peer_sync: std::sync::RwLock<Option<PeerSync>>,
}

impl Devices {
    /// 从设备服务建立共享状态快照，后续账号操作与心跳共用该服务。
    pub(crate) fn initialize_from_device_service(device_service: DeviceService) -> Self {
        let identity = device_service.local_device_info();
        let origin = device_service.server_origin().to_owned();
        Self {
            snapshot: std::sync::RwLock::new(Snapshot {
                user: device_service.current_user().cloned(),
                heartbeat: crate::HeartbeatStatus {
                    device_code: device_service.local_device().map(|d| d.device_code.clone()),
                    ..Default::default()
                },
            }),
            device_service: Mutex::new(device_service),
            requests: Mutex::new(()),
            peers_changed: tokio::sync::Notify::new(),

            identity,
            origin,
            account_peers: Default::default(),
            peer_sync: std::sync::RwLock::new(None),
        }
    }

    pub(crate) fn snapshot(&self) -> (Option<aidesk_device::User>, crate::HeartbeatStatus) {
        let state = self.snapshot.read().unwrap();
        (state.user.clone(), state.heartbeat.clone())
    }
    pub(crate) fn identity(&self) -> &LocalDeviceInfo {
        &self.identity
    }

    /// 项目和 AI 路由共用设备查询，核对返回的设备码后才使用端点。
    pub(crate) async fn resolve_endpoint(
        &self,
        device_code: String,
    ) -> Result<String, ServiceError> {
        let device = self
            .execute(Operation::Get(Code {
                device_code: device_code.clone(),
            }))
            .await?;
        if device["device_code"] != device_code {
            return Err(ServiceError::new(
                "protocol_error",
                "Unexpected device code",
            ));
        }
        if device["extends"]["device_online"] != true || device["extends"]["account_logged_in"] != true {
            return Err(ServiceError::new("forbidden", "Device is not online with this account"));
        }
        device["endpoint_id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| ServiceError::new("protocol_error", "Missing endpoint ID"))
    }

    /// 身份与心跳状态直接读快照。其余操作串行访问设备服务，并在账号变化后同步成员。
    pub(crate) async fn execute(
        &self,
        operation: Operation,
    ) -> std::result::Result<Value, ServiceError> {
        match operation {
            Operation::Identity => return Ok(json!(self.identity)),
            Operation::HeartbeatStatus => return Ok(json!(self.heartbeat_status())),
            _ => {}
        }
        // 并发项目和 AI 请求都要查询设备，允许 device.get 排队。其余操作遇到竞争立即返回 busy。
        let _request = if matches!(operation, Operation::Get(_)) {
            self.requests.lock().await
        } else {
            self.requests.try_lock().map_err(|_| {
                ServiceError::new("busy", "Another account or device request is in progress")
            })?
        };
        let mut device_service = self.device_service.lock().await;
        match operation {
            Operation::DeviceCode => {
                let code = self.load_device_code(&mut device_service).await?;
                Ok(json!({"device_code": code}))
            }
            Operation::Heartbeat => Ok(json!(self.report_presence(&mut device_service).await?)),
            Operation::Register(p) => Ok(json!(device_service.register(&p.username, &p.password).await?)),
            _ => {
                let may_enroll = matches!(operation, Operation::Login(_) | Operation::BindDevice);
                let refresh = matches!(
                    operation,
                    Operation::List | Operation::Directory | Operation::Restore | Operation::Me
                );
                let result = self.account_request(&mut device_service, operation).await;
                self.update_account(&device_service, may_enroll);
                if may_enroll && result.is_ok() {
                    self.peers_changed.notify_one();
                }
                if device_service.current_user().is_none()
                    || (refresh && result.is_err())
                    || result
                        .as_ref()
                        .is_err_and(|e| e.code == "credential_store_error")
                {
                    self.sync_account_peers(&[])?;
                }
                result
            }
        }
    }

    /// 登录和登出直接处理凭据。其余操作先恢复或同步账号，会话切换时撤销旧成员。
    async fn account_request(
        &self,
        device_service: &mut DeviceService,
        operation: Operation,
    ) -> std::result::Result<Value, ServiceError> {
        let previous = device_service.current_user().map(|u| u.id.clone());
        if let Operation::Login(p) = operation {
            let result = device_service.login(&p.username, &p.password).await;
            if previous.as_deref() != device_service.current_user().map(|u| u.id.as_str()) {
                self.sync_account_peers(&[])?;
            }
            // 登录成功后绑定仍可能失败，分别返回账号信息与绑定结果。
            let login = result?;
            return Ok(json!({
                "user": login.user,
                "device_bound": login.binding.is_ok(),
                "binding_error": login.binding.err().map(ServiceError::from),
            }));
        }
        if matches!(operation, Operation::Logout) {
            device_service.logout().await?;
            return Ok(Value::Null);
        }
        let user = if matches!(operation, Operation::Restore | Operation::Me) {
            device_service.restore_session().await?
        } else {
            device_service.sync_session().await?
        };
        if previous.as_deref() != user.map(|u| u.id.as_str()) {
            self.sync_account_peers(&[])?;
        }
        match operation {
            Operation::Restore => Ok(json!({"authenticated": user.is_some(), "user": user})),
            _ if user.is_none() => Err(Error::NotAuthenticated.into()),
            Operation::Me => Ok(json!(user)),
            Operation::BindDevice => Ok(json!(device_service.bind_device().await?)),
            Operation::List | Operation::Directory => {
                let devices = device_service.list_devices().await?;
                self.sync_directory_peers(&devices)?;
                if matches!(operation, Operation::Directory) {
                    Ok(json!({"user": device_service.current_user(), "devices": devices}))
                } else {
                    Ok(json!(devices))
                }
            }
            Operation::Get(p) => Ok(json!(device_service.device(&p.device_code).await?)),
            Operation::Rename(p) => {
                Ok(json!(device_service.rename_device(&p.device_code, &p.name).await?))
            }
            Operation::Unbind(p) => {
                // 先清空成员再触发刷新，避免解绑后继续使用旧目录授权。
                device_service.unbind_device(&p.device_code).await?;
                self.sync_account_peers(&[])?;
                self.peers_changed.notify_one();
                Ok(Value::Null)
            }
            _ => unreachable!(),
        }
    }

    pub(crate) fn heartbeat_status(&self) -> heartbeat::Status {
        self.snapshot.read().unwrap().heartbeat.clone()
    }

    pub(crate) fn set_heartbeat_status(&self, status: heartbeat::Status) {
        let mut state = self.snapshot.write().unwrap();
        state.heartbeat = crate::HeartbeatStatus {
            device_code: state.heartbeat.device_code.clone().or(status.device_code),
            ..status
        };
    }

    async fn load_device_code(&self, device_service: &mut DeviceService) -> Result<String, ServiceError> {
        let code = device_service.get_device_code().await?;
        self.snapshot.write().unwrap().heartbeat.device_code = Some(code.clone());
        Ok(code)
    }

    /// 自动调度在设备失效后先恢复注册，手动心跳不触发注册。
    pub(crate) async fn heartbeat_tick(
        &self,
    ) -> std::result::Result<aidesk_device::Device, ServiceError> {
        let mut device_service = self.device_service.try_lock().map_err(|_| {
            ServiceError::new("busy", "Another account or device request is in progress")
        })?;
        if device_service.local_device().is_none() {
            self.load_device_code(&mut device_service).await?;
        }
        self.report_presence(&mut device_service).await
    }

    async fn report_presence(
        &self,
        device_service: &mut DeviceService,
    ) -> std::result::Result<aidesk_device::Device, ServiceError> {
        let result = device_service.heartbeat().await;
        self.snapshot.write().unwrap().heartbeat.device_code =
            device_service.local_device().map(|d| d.device_code.clone());
        result.map_err(Into::into)
    }

    fn update_account(&self, device_service: &DeviceService, may_enroll: bool) {
        let mut state = self.snapshot.write().unwrap();
        state.user = device_service.current_user().cloned();
        // Directory reads and session changes do not own the device identity.
        if may_enroll {
            state.heartbeat.device_code = device_service.local_device().map(|d| d.device_code.clone());
        }
    }

    /// Revalidate remote-control membership even when the lobby is closed.
    /// 后台更新账号设备成员，供远端授权和节点会话管理使用。
    pub(crate) async fn refresh_account_peers(&self) {
        let mut device_service = self.device_service.lock().await;
        let devices = match device_service.sync_session().await {
            Ok(Some(_)) => device_service.list_devices().await.ok(),
            _ => None,
        };
        self.update_account(&device_service, false);
        if let Err(e) = self.sync_directory_peers(devices.as_deref().unwrap_or_default()) {
            tracing::warn!(error_code = e.code, "device.peer_sync_failed");
        }
    }

    pub(crate) fn is_account_peer(&self, peer: &str) -> bool {
        self.account_peers.read().unwrap().contains(peer)
    }

    // Discovery and session teardown only. The node is not the source of authorization.
    pub(crate) fn set_peer_sync(&self, sync: Option<PeerSync>) {
        let mut current = self.peer_sync.write().unwrap();
        if let Some(previous) = current.take() {
            let _ = previous(&[]);
        }
        *current = sync;
    }

    fn sync_directory_peers(
        &self,
        devices: &[aidesk_device::Device],
    ) -> std::result::Result<(), ServiceError> {
        for device in devices {
            tracing::debug!(device_id=%crate::log_id(&device.endpoint_id),device_online=device.extends.device_online,"device.presence");
        }
        // 绑定本身不授予访问权限，双方都必须持有有效登录会话且设备心跳在线。
        let peers = if devices
            .iter()
            .any(|device| device.endpoint_id == self.identity.endpoint_id && device.account_online())
        {
            devices
                .iter()
                .filter(|device| device.endpoint_id != self.identity.endpoint_id && device.account_online())
                .map(|device| device.endpoint_id.clone())
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        self.sync_account_peers(&peers)
    }

    fn sync_account_peers(&self, peers: &[String]) -> std::result::Result<(), ServiceError> {
        // Never hold the membership lock while entering rc. Its admission callback
        // can query membership under the node lock.
        *self.account_peers.write().unwrap() = peers.iter().cloned().collect();
        if let Some(sync) = self.peer_sync.read().unwrap().as_ref()
            && sync(peers).is_err()
        {
            self.account_peers.write().unwrap().clear();
            let _ = sync(&[]);
            return Err(ServiceError::new(
                "identity_error",
                "Cannot update account peer discovery",
            ));
        }
        Ok(())
    }
}

// Deliberately no Debug implementation for credentials or requests.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Credentials {
    pub(crate) username: String,
    pub(crate) password: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Code {
    pub(crate) device_code: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Rename {
    pub(crate) device_code: String,
    pub(crate) name: String,
}

pub(crate) enum Operation {
    Identity,
    Register(Credentials),
    Login(Credentials),
    Logout,
    Restore,
    Me,
    BindDevice,
    DeviceCode,
    List,
    Directory,
    Get(Code),
    Rename(Rename),
    Unbind(Code),
    Heartbeat,
    HeartbeatStatus,
}

#[cfg(test)]
mod tests;
