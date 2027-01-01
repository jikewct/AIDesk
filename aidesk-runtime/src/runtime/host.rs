//! Host 统一管理本地 IPC、远控节点和后台任务的生命周期。
use super::{
    api::RuntimeApi,
    initialize_permission_service,
    routing::handle_remote_project_request,
    transport::{ai_stream::handle_remote_ai_stream, ipc::LocalIpcServer},
};
use crate::{
    AgentConfig,
    device_service::{Devices, heartbeat::Heartbeat},
    permission_service::{PermissionRequest, PermissionService, Subject},
};
use aidesk_device::DeviceService;
use aidesk_rc::{NodeIdentity, RcService, embedded::RelayOptions};
use anyhow::{Context, Result};
use std::{sync::Arc, time::Duration};
use tokio::{sync::RwLock, task::JoinHandle};

/// Host 的启动配置。账号与设备身份由调用者创建的 DeviceService 提供。
pub struct HostStartupOptions {
    pub relay: Option<RelayOptions>,
    pub agent: AgentConfig,
    /// 供本机 runtime.config 查询的启动快照。嵌入方可不提供。
    pub startup_config: Option<serde_json::Value>,
}

impl HostStartupOptions {
    /// 加载默认 Agent 配置，使用节点默认中继设置，省略启动快照。
    pub fn load_defaults() -> Result<Self> {
        Ok(Self { relay: None, agent: AgentConfig::load_from_environment()?, startup_config: None })
    }
}

pub(super) type RemoteProjectApi = Arc<RwLock<Option<Arc<RuntimeApi>>>>;

/// 节点一旦启动就由这里负责回收。注册回调或发布 IPC 失败时，后台任务尚未启动。
struct HostServices {
    rc_service: Arc<RcService>,
    runtime_api: Arc<RuntimeApi>,
    remote_project_api: RemoteProjectApi,
}

pub struct Host {
    services: HostServices,
    local_ipc_server: LocalIpcServer,
    heartbeat_task: Heartbeat,
    account_peer_refresh_task: JoinHandle<()>,
}

impl Host {
    /// 启动完整的 Runtime Host。节点先持有身份锁，随后才能发布本机 IPC 地址。
    pub async fn start_runtime_host(mut device_service: DeviceService, host_startup_options: HostStartupOptions) -> Result<Self> {
        // 设备码是启动前置条件。先完成注册，再创建共享快照、启动节点和发布 IPC。
        device_service.get_host_device_code().await?;

        // 1. 设备目录是授权判断的依据，节点和业务 API 共享同一套权限服务。
        let device_manager = Arc::new(Devices::initialize_from_device_service(device_service));
        let permission_service = initialize_permission_service(&device_manager);

        // 2. 启动跨设备 QUIC 监听，再装配本机与远端共用的业务服务。
        let rc_service = start_remote_control_node(&device_manager, permission_service.clone(), host_startup_options.relay)
            .await
            .context("start remote control node")?;
        let runtime_api = Arc::new(RuntimeApi::initialize_with_rc_node(
            device_manager.clone(),
            permission_service,
            Arc::downgrade(&rc_service),
            host_startup_options.agent,
            host_startup_options.startup_config,
        ));

        // 3. 注册远端回调并发布本机 IPC。两个入口均就绪后才启动后台任务。
        let (services, local_ipc_server) = HostServices::start_request_listeners(rc_service, runtime_api).await?;

        // 4. 两个后台任务独立运行，心跳负责本机在线状态，成员刷新负责远端访问关系。
        let heartbeat_task = Heartbeat::start_background_task(device_manager.clone());
        let account_peer_refresh_task = start_account_peer_refresh_task(device_manager.clone());
        tracing::info!(device_id=%crate::log_id(&services.rc_service.endpoint_id()), "host.ready");
        Ok(Self { services, account_peer_refresh_task, local_ipc_server, heartbeat_task })
    }

    pub fn endpoint_id(&self) -> String {
        self.services.rc_service.endpoint_id()
    }

    /// IPC 故障立即通知，其他常驻任务按秒检查。故障与正常停止同时发生时优先报告故障。
    pub async fn wait_for_shutdown_or_failure(&self) -> Result<()> {
        tokio::select! {
            biased;
            error = self.local_ipc_server.wait_for_listener_failure() => Err(error),
            error = self.wait_for_background_failure() => Err(error),
            _ = self.services.runtime_api.shutdown_notification.notified() => Ok(()),
        }
    }

    async fn wait_for_background_failure(&self) -> anyhow::Error {
        loop {
            if self.heartbeat_task.is_finished() {
                return anyhow::anyhow!("Host heartbeat task exited unexpectedly");
            }
            if self.account_peer_refresh_task.is_finished() {
                return anyhow::anyhow!("Host account peer refresh task exited unexpectedly");
            }
            if self.services.rc_service.is_closed() {
                return anyhow::anyhow!("Host remote control node closed unexpectedly");
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }

    /// 先停止受理新任务，等待已受理的写入和后台任务结束，最后释放节点身份锁。
    pub async fn shutdown_runtime_host(mut self) -> Result<()> {
        tracing::info!("host.stopping");
        self.account_peer_refresh_task.abort();
        let (_, ipc_result, heartbeat_result, refresh_result) = tokio::join!(
            self.services.drain_requests(),
            self.local_ipc_server.stop(),
            self.heartbeat_task.stop(),
            &mut self.account_peer_refresh_task,
        );
        // 即使某项清理失败，也要先停止节点并释放身份锁，再返回错误。
        self.services.stop_remote_node().await;
        ipc_result?;
        heartbeat_result.context("join Host heartbeat task")?;
        if let Err(error) = refresh_result
            && !error.is_cancelled()
        {
            return Err(error).context("join Host account peer refresh task");
        }
        Ok(())
    }
}

impl HostServices {
    /// 节点已经持有身份锁。这里统一接管注册和 IPC 发布错误，避免中途返回留下半启动的节点。
    async fn start_request_listeners(rc_service: Arc<RcService>, runtime_api: Arc<RuntimeApi>) -> Result<(Self, LocalIpcServer)> {
        let services = Self { remote_project_api: Arc::new(RwLock::new(Some(runtime_api.clone()))), rc_service, runtime_api };
        let startup_result = async {
            register_remote_request_handlers(&services).context("register remote project and AI handlers")?;
            services.runtime_api.device_manager.set_peer_sync(Some(services.rc_service.account_peer_sync()));
            start_local_ipc_server(&services.rc_service, &services.runtime_api).await
        }
        .await;
        match startup_result {
            Ok(local_ipc_server) => Ok((services, local_ipc_server)),
            Err(error) => {
                // 注册后可能已有远端请求到达。必须等它们收尾并释放身份锁，再将启动错误交给调用方。
                services.drain_requests().await;
                services.stop_remote_node().await;
                Err(error)
            }
        }
    }

    async fn drain_requests(&self) {
        self.runtime_api.provider_accounts.request_shutdown();
        self.runtime_api.ai_service.request_shutdown();
        // 写锁会等待已经取得读锁的项目请求完成，撤下入口后新请求无法继续。
        self.remote_project_api.write().await.take();
        self.runtime_api.file_transfers.shutdown().await;
        self.runtime_api.provider_accounts.shutdown().await;
        self.runtime_api.ai_service.shutdown_and_wait_for_completion().await;
    }

    async fn stop_remote_node(&self) {
        self.runtime_api.device_manager.set_peer_sync(None);
        self.rc_service.stop().await;
    }
}

/// rc 的 serve_endpoint 启动 accept_loop，按 ALPN 分派协调、桌面、终端、文件和应用连接。
/// 启用 LAN 时 discovery::respond 另行应答 UDP 查询。节点授权回调使用连接认证的对端身份。
async fn start_remote_control_node(
    device_manager: &Devices,
    permission_service: Arc<PermissionService>,
    relay: Option<RelayOptions>,
) -> Result<Arc<RcService>> {
    let authorize_peer: aidesk_rc::AuthorizeFn = Arc::new(move |peer_endpoint_id, permission| {
        permission_service.check(PermissionRequest::new(&Subject::Remote(peer_endpoint_id), permission))
    });
    let device_identity = device_manager.identity();
    let node_identity = NodeIdentity { key_path: device_identity.key_path.clone(), endpoint_id: device_identity.endpoint_id.clone() };
    Ok(Arc::new(RcService::start_with_authorization(&node_identity, relay, authorize_peer).await?))
}

/// 项目读锁覆盖整个操作。AI 回调只保存弱引用，每次连接时才尝试取得业务服务。
fn register_remote_request_handlers(services: &HostServices) -> Result<()> {
    let project_api = services.remote_project_api.clone();
    let weak_runtime_api = Arc::downgrade(&services.runtime_api);
    services.rc_service.register_project_and_ai_handlers(
        move |peer_endpoint_id, request_bytes| handle_remote_project_request(project_api.clone(), peer_endpoint_id, request_bytes),
        move |peer_endpoint_id, ai_stream| handle_remote_ai_stream(ai_stream, weak_runtime_api.upgrade(), peer_endpoint_id),
    )
}

/// 只有本机 IPC 使用节点文本回调。首帧分流见 dispatch_local_ipc_request，失败由上层统一回滚。
async fn start_local_ipc_server(rc_service: &RcService, runtime_api: &Arc<RuntimeApi>) -> Result<LocalIpcServer> {
    LocalIpcServer::bind_and_start_listening(
        rc_service.request_handler(),
        &runtime_api.device_manager.identity().key_path,
        rc_service.endpoint_id(),
        runtime_api.clone(),
    )
    .await
    .inspect_err(|_| tracing::error!("ipc.start_failed"))
    .context("start AIDesk local IPC")
}

/// 先刷新一次，随后由成员变更通知或定时器唤醒。
fn start_account_peer_refresh_task(device_manager: Arc<Devices>) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            device_manager.refresh_account_peers().await;
            tokio::select! {
                _ = device_manager.peers_changed.notified() => {},
                _ = tokio::time::sleep(Duration::from_secs(30)) => {},
            }
        }
    })
}

impl Drop for HostServices {
    fn drop(&mut self) {
        // 启动或关闭 future 被取消时也要断开设备目录 → 节点 → 项目回调 → 设备目录的强引用环。
        // Drop 无法等待在途请求和节点停机，正常退出仍须调用 shutdown_runtime_host。
        self.runtime_api.provider_accounts.request_shutdown();
        self.runtime_api.ai_service.request_shutdown();
        self.runtime_api.device_manager.set_peer_sync(None);
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.account_peer_refresh_task.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::service as test_device_service;
    use std::path::Path;
    use tokio::time::timeout;

    async fn restart_and_stop(data_dir: &Path) -> Result<()> {
        assert!(!data_dir.join("node-ipc.json").exists());
        let host = Host::start_runtime_host(test_device_service(data_dir).await?, HostStartupOptions::load_defaults()?).await?;
        host.shutdown_runtime_host().await?;
        assert!(!data_dir.join("node-ipc.json").exists());
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn duplicate_handler_registration_rolls_back_before_returning() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let device_manager = Arc::new(Devices::initialize_from_device_service(test_device_service(dir.path()).await?));
        let permission_service = initialize_permission_service(&device_manager);
        let rc_service = start_remote_control_node(&device_manager, permission_service.clone(), None).await?;
        // 节点只能注册一次应用回调，预先占用入口以触发真实的注册错误。
        rc_service.register_project_and_ai_handlers(|_, _| async { Vec::new() }, |_, _| async {})?;
        let runtime_api = Arc::new(RuntimeApi::initialize_with_rc_node(
            device_manager,
            permission_service,
            Arc::downgrade(&rc_service),
            AgentConfig::load_from_environment()?,
            None,
        ));
        let result = HostServices::start_request_listeners(rc_service.clone(), runtime_api).await;
        assert!(result.err().unwrap().to_string().contains("register remote"));
        // 保留节点引用，确保释放锁靠的是主动停机。
        restart_and_stop(dir.path()).await?;
        drop(rc_service);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn lost_listener_wakes_host_and_allows_immediate_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = Host::start_runtime_host(test_device_service(dir.path()).await?, HostStartupOptions::load_defaults()?).await?;
        host.local_ipc_server.abort_listener_for_test();
        let error = timeout(Duration::from_secs(5), host.wait_for_shutdown_or_failure()).await?.unwrap_err();
        assert!(error.to_string().contains("IPC listener"));
        // 故障状态不会因首次读取而丢失。
        assert!(timeout(Duration::from_secs(5), host.wait_for_shutdown_or_failure()).await?.is_err());
        assert!(host.shutdown_runtime_host().await.is_err());
        restart_and_stop(dir.path()).await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn background_task_exit_wakes_host_and_allows_restart() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = Host::start_runtime_host(test_device_service(dir.path()).await?, HostStartupOptions::load_defaults()?).await?;
        host.account_peer_refresh_task.abort();
        let error = timeout(Duration::from_secs(5), host.wait_for_shutdown_or_failure()).await?.unwrap_err();
        assert!(error.to_string().contains("peer refresh"));
        host.shutdown_runtime_host().await?;
        restart_and_stop(dir.path()).await
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopped_heartbeat_takes_priority_over_stop_request() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = Host::start_runtime_host(test_device_service(dir.path()).await?, HostStartupOptions::load_defaults()?).await?;
        host.heartbeat_task.stop().await?;
        host.services.runtime_api.shutdown_notification.notify_one();
        let error = host.wait_for_shutdown_or_failure().await.unwrap_err();
        assert!(error.to_string().contains("heartbeat"));
        host.shutdown_runtime_host().await
    }
}
