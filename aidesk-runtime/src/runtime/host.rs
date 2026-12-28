//! Host 统一管理本地 IPC、远控节点和后台任务的生命周期。
use super::{
    api::RuntimeApi,
    initialize_permission_service,
    project_routing::handle_remote_project_request,
    transport::{ai_stream::handle_remote_ai_stream, ipc::LocalIpcServer},
};
use crate::{
    AgentConfig,
    ai_service::AIService,
    device_service::{Devices, heartbeat::Heartbeat},
    permission_service::{PermissionRequest, PermissionService, Subject},
};
use aidesk_device::DeviceService;
use aidesk_rc::{NodeIdentity, RcService, embedded::RelayOptions};
use anyhow::{Result, ensure};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{Notify, RwLock},
    task::JoinHandle,
};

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
        Ok(Self {
            relay: None,
            agent: AgentConfig::load_from_environment()?,
            startup_config: None,
        })
    }
}

pub(super) type RemoteProjectApi = Arc<RwLock<Option<Arc<RuntimeApi>>>>;

pub struct Host {
    remote_project_api: RemoteProjectApi,
    ai_service: Arc<AIService>,
    rc_service: Arc<RcService>,
    device_manager: Arc<Devices>,
    shutdown_notification: Arc<Notify>,
    local_ipc_server: LocalIpcServer,
    heartbeat_task: Heartbeat,
    account_peer_refresh_task: JoinHandle<()>,
}

impl Host {
    /// 启动完整的 Runtime Host。节点先持有身份锁，随后才能发布本机 IPC 地址。
    pub async fn start_runtime_host(
        mut device_service: DeviceService,
        host_startup_options: HostStartupOptions,
    ) -> Result<Self> {
        // 设备码是启动前置条件。先完成注册，再创建共享快照、启动节点和发布 IPC。
        device_service.get_host_device_code().await?;

        // 1. 设备目录是授权判断的依据，节点和业务 API 共享同一套权限服务。
        let device_manager = Arc::new(Devices::initialize_from_device_service(device_service));
        let permission_service = initialize_permission_service(&device_manager);

        // 2. 启动跨设备 QUIC 监听，再装配本机与远端共用的业务服务。
        let rc_service =
            start_remote_control_node(&device_manager, permission_service.clone(), host_startup_options.relay).await?;
        let runtime_api = Arc::new(RuntimeApi::initialize_with_rc_node(
            device_manager.clone(),
            permission_service,
            Arc::downgrade(&rc_service),
            host_startup_options.agent,
            host_startup_options.startup_config,
        ));

        // 3. 在已有 QUIC 端点注册项目和 AI 回调，接入账号成员同步。
        let remote_project_api = register_remote_request_handlers(&rc_service, &runtime_api)?;
        device_manager.set_peer_sync(Some(rc_service.account_peer_sync()));

        // 4. 本地 TCP 从这里开始监听，首帧分流见 dispatch_local_ipc_request。
        let local_ipc_server = start_local_ipc_server(&rc_service, &runtime_api).await?;

        // 5. 两个后台任务独立运行，心跳负责本机在线状态，成员刷新负责远端访问关系。
        let heartbeat_task = Heartbeat::start_background_task(device_manager.clone());
        let account_peer_refresh_task = start_account_peer_refresh_task(device_manager.clone());
        tracing::info!(device_id=%crate::log_id(&rc_service.endpoint_id()), "host.ready");
        Ok(Self {
            ai_service: runtime_api.ai_service.clone(),
            shutdown_notification: runtime_api.shutdown_notification.clone(),
            remote_project_api,
            account_peer_refresh_task,
            rc_service,
            device_manager,
            local_ipc_server,
            heartbeat_task,
        })
    }

    pub fn endpoint_id(&self) -> String {
        self.rc_service.endpoint_id()
    }

    /// 等待通过本机鉴权的 runtime.stop 请求，由进程主循环统一触发关闭。
    pub async fn wait_for_shutdown_request(&self) {
        self.shutdown_notification.notified().await;
    }

    /// 先禁止新的 AI 任务，再等待已受理的项目请求、IPC 和轮次收尾，最后释放节点身份锁。
    pub async fn shutdown_runtime_host(self) {
        tracing::info!("host.stopping");
        self.ai_service.request_shutdown();
        self.account_peer_refresh_task.abort();
        // 取得写锁时在途项目请求均已结束，取走入口后新请求无法继续。
        self.remote_project_api.write().await.take();
        tokio::join!(
            self.local_ipc_server.stop(),
            self.heartbeat_task.stop(),
            self.ai_service.shutdown_and_wait_for_completion()
        );
        self.device_manager.set_peer_sync(None);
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
    let node_identity = NodeIdentity {
        key_path: device_identity.key_path.clone(),
        endpoint_id: device_identity.endpoint_id.clone(),
    };
    Ok(Arc::new(
        RcService::start_with_authorization(&node_identity, relay, authorize_peer).await?,
    ))
}

/// 项目读锁覆盖整个操作。AI 回调只保存弱引用，每次连接时才尝试取得业务服务。
fn register_remote_request_handlers(
    rc_service: &RcService,
    runtime_api: &Arc<RuntimeApi>,
) -> Result<RemoteProjectApi> {
    let remote_project_api = Arc::new(RwLock::new(Some(runtime_api.clone())));
    let project_api = remote_project_api.clone();
    let weak_runtime_api = Arc::downgrade(runtime_api);
    rc_service.register_project_and_ai_handlers(
        move |peer_endpoint_id, request_bytes| handle_remote_project_request(project_api.clone(), peer_endpoint_id, request_bytes),
        move |peer_endpoint_id, ai_stream| handle_remote_ai_stream(ai_stream, weak_runtime_api.upgrade(), peer_endpoint_id),
    )?;
    Ok(remote_project_api)
}

/// 只有本机 IPC 使用节点文本回调。启动失败时等待节点停止，允许同一身份立即重试。
async fn start_local_ipc_server(
    rc_service: &RcService,
    runtime_api: &Arc<RuntimeApi>,
) -> Result<LocalIpcServer> {
    match LocalIpcServer::bind_and_start_listening(
        rc_service.request_handler(),
        &runtime_api.device_manager.identity().key_path,
        rc_service.endpoint_id(),
        runtime_api.clone(),
    )
    .await
    {
        Ok(local_ipc_server) => Ok(local_ipc_server),
        Err(error) => {
            tracing::error!("ipc.start_failed");
            rc_service.stop().await;
            Err(error.context("start AIDesk local IPC"))
        }
    }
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

impl Drop for Host {
    fn drop(&mut self) {
        self.ai_service.request_shutdown();
        self.account_peer_refresh_task.abort();
    }
}

// 兼容旧调用方。所有入口均启动完整的 Host，权限统一依据当前账号设备关系。
impl Host {
    pub async fn start(device_service: DeviceService, allowed: &[String]) -> Result<Self> {
        Self::start_rejecting_explicit_grants(
            device_service,
            &[allowed],
            HostStartupOptions::load_defaults()?,
        )
        .await
    }

    pub async fn start_with_projects(
        device_service: DeviceService,
        allowed: &[String],
        project_peers: &[String],
    ) -> Result<Self> {
        Self::start_rejecting_explicit_grants(
            device_service,
            &[allowed, project_peers],
            HostStartupOptions::load_defaults()?,
        )
        .await
    }

    pub async fn start_with_ai(
        device_service: DeviceService,
        allowed: &[String],
        project_peers: &[String],
        ai_peers: &[String],
    ) -> Result<Self> {
        Self::start_rejecting_explicit_grants(
            device_service,
            &[allowed, project_peers, ai_peers],
            HostStartupOptions::load_defaults()?,
        )
        .await
    }

    pub async fn start_configured(
        device_service: DeviceService,
        allowed: &[String],
        project_peers: &[String],
        ai_peers: &[String],
        relay: Option<RelayOptions>,
        agent: AgentConfig,
        startup_config: Option<serde_json::Value>,
    ) -> Result<Self> {
        Self::start_rejecting_explicit_grants(
            device_service,
            &[allowed, project_peers, ai_peers],
            HostStartupOptions {
                relay,
                agent,
                startup_config,
            },
        )
        .await
    }

    async fn start_rejecting_explicit_grants(
        device_service: DeviceService,
        grants: &[&[String]],
        host_startup_options: HostStartupOptions,
    ) -> Result<Self> {
        ensure!(
            grants.iter().all(|list| list.is_empty()),
            "explicit grants are unsupported; bind both devices to the same account"
        );
        Self::start_runtime_host(device_service, host_startup_options).await
    }

    pub async fn stop_requested(&self) {
        self.wait_for_shutdown_request().await;
    }

    pub async fn stop(self) {
        self.shutdown_runtime_host().await;
    }
}
