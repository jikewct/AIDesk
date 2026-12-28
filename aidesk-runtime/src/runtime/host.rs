//! Runtime owns the local IPC transport and the node it serves.
use crate::device_service::Devices;
use crate::permission_service::{Permission, PermissionRequest, Subject};
use aidesk_rc::{NodeIdentity, RcService};
use anyhow::Result;
use std::sync::Arc;

pub(super) type RemoteProjectApi = Arc<tokio::sync::RwLock<Option<Arc<crate::runtime::api::RuntimeApi>>>>;

pub struct Host {
    remote_projects: Arc<tokio::sync::RwLock<Option<Arc<crate::runtime::api::RuntimeApi>>>>,
    ai: Arc<crate::ai_service::AIService>,
    rc: Arc<RcService>,
    devices: Arc<Devices>,
    stop_requested: Arc<tokio::sync::Notify>,
    ipc: crate::runtime::transport::ipc::Server,
    heartbeat: crate::device_service::heartbeat::Heartbeat,
    peer_refresh: tokio::task::JoinHandle<()>,
}

impl Host {
    pub async fn start(service: aidesk_device::DeviceService, allowed: &[String]) -> Result<Self> {
        Self::start_with_projects(service, allowed, &[]).await
    }

    /// 兼容旧调用方，授权由同账号设备关系决定。
    pub async fn start_with_projects(
        service: aidesk_device::DeviceService,
        allowed: &[String],
        project_peers: &[String],
    ) -> Result<Self> {
        Self::start_with_ai(service, allowed, project_peers, &[]).await
    }

    pub async fn start_with_ai(
        service: aidesk_device::DeviceService,
        allowed: &[String],
        project_peers: &[String],
        ai_peers: &[String],
    ) -> Result<Self> {
        Self::start_configured(
            service,
            allowed,
            project_peers,
            ai_peers,
            None,
            crate::AgentConfig::load()?,
            None,
        )
        .await
    }

    pub async fn start_configured(
        service: aidesk_device::DeviceService,
        allowed: &[String],
        project_peers: &[String],
        ai_peers: &[String],
        relay: Option<aidesk_rc::embedded::RelayOptions>,
        agent: crate::AgentConfig,
        startup_config: Option<serde_json::Value>,
    ) -> Result<Self> {
        anyhow::ensure!(
            allowed.is_empty() && project_peers.is_empty() && ai_peers.is_empty(),
            "explicit grants are unsupported; bind both devices to the same account"
        );
        let devices = Arc::new(Devices::new(service));
        let permissions = super::initialize_permission_service(&devices);
        // Acquire the node identity lock before publishing the descriptor, so a
        // duplicate launch cannot overwrite another host's live IPC endpoint.
        let identity = devices.identity();
        let node_identity = NodeIdentity {
            key_path: identity.key_path.clone(),
            endpoint_id: identity.endpoint_id.clone(),
        };
        let policy = permissions.clone();
        let authorize: aidesk_rc::AuthorizeFn = Arc::new(move |peer, permission| {
            policy.check(PermissionRequest::new(&Subject::Remote(peer), permission))
        });
        let rc = Arc::new(RcService::start_with_authorization(&node_identity, relay, authorize).await?);
        let api = Arc::new(crate::runtime::api::RuntimeApi::initialize_with_rc_node(
            devices.clone(),
            permissions,
            Arc::downgrade(&rc),
            agent,
            startup_config,
        ));
        let ai = api.ai.clone();
        let stop_requested = api.stop_requested.clone();
        let remote_projects = Arc::new(tokio::sync::RwLock::new(Some(api.clone())));
        let incoming = remote_projects.clone();
        let stream_api = Arc::downgrade(&api);
        rc.serve_projects_with_ai(
            move |peer, bytes| crate::runtime::routing::handle_remote_project_request(incoming.clone(), peer, bytes),
            move |peer, stream| {
                let api = stream_api.upgrade();
                async move {
                    if let Some(api) = api {
                        let identity = Some(Arc::from(peer.as_str()));
                        let permissions = api.permissions.clone();
                        let auth = move || {
                            permissions.check(PermissionRequest::new(&Subject::Remote(&peer), Permission::AiHistory))
                        };
                        if crate::runtime::transport::ai_stream::serve(
                            stream,
                            api.clone(),
                            identity,
                            auth,
                        )
                        .await
                        .is_err()
                        {
                            tracing::debug!("ai.peer_stream.closed");
                        }
                    }
                }
            },
        )?;
        devices.set_peer_sync(Some(rc.account_peer_sync()));
        let ipc = match crate::runtime::transport::ipc::Server::start(
            rc.request_handler(),
            &node_identity.key_path,
            rc.endpoint_id(),
            api,
        )
        .await
        {
            Ok(ipc) => ipc,
            Err(error) => {
                tracing::error!("ipc.start_failed");
                rc.stop().await;
                return Err(error.context("start AIDesk local IPC"));
            }
        };
        let heartbeat = crate::device_service::heartbeat::Heartbeat::start(devices.clone());
        let peers = devices.clone();
        let peer_refresh = tokio::spawn(async move {
            loop {
                peers.refresh_account_peers().await;
                tokio::select! {
                    _ = peers.peers_changed.notified() => {},
                    _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {},
                }
            }
        });
        tracing::info!(device_id=%crate::log_id(&rc.endpoint_id()), "host.ready");
        Ok(Self {
            ai,
            stop_requested,
            remote_projects,
            peer_refresh,
            rc,
            devices,
            ipc,
            heartbeat,
        })
    }

    pub fn endpoint_id(&self) -> String {
        self.rc.endpoint_id()
    }

    /// Wait for an authenticated local shutdown request.
    pub async fn stop_requested(&self) {
        self.stop_requested.notified().await;
    }

    pub async fn stop(self) {
        tracing::info!("host.stopping");
        self.ai.stop();
        self.peer_refresh.abort();
        // Let accepted remote writes finish before releasing the node identity lock.
        self.remote_projects.write().await.take();
        tokio::join!(self.ipc.stop(), self.heartbeat.stop(), self.ai.drain());
        self.devices.set_peer_sync(None);
        self.rc.stop().await;
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.ai.stop();
        self.peer_refresh.abort();
    }
}
