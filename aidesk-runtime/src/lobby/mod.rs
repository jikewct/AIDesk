//! 大厅连接独立启动的 Host，窗口生命周期由桌面端管理。
mod directory;
mod projects;

use crate::RuntimeClient;
use aidesk_rc::embedded::{self, LobbyOptions};
use anyhow::Result;
use std::sync::Arc;

fn options(
    runtime_client: RuntimeClient,
    directory: &directory::Directory,
    runtime: &tokio::runtime::Runtime,
) -> LobbyOptions {
    let state = directory.state.clone();
    let refresh = directory.refresh.clone();
    let connected = refresh.clone();
    LobbyOptions {
        panel: Some(projects::panel(
            runtime.handle().clone(),
            runtime_client.clone(),
            state.clone(),
        )),
        key: runtime_client.identity().key_path.clone(),
        connect: Arc::new(move || {
            connected.notify_one();
            Ok(runtime_client.create_rc_node_request_callback())
        }),
        // The embedded lobby requires a shutdown hook. Only the host owns the node.
        shutdown: Arc::new(|| {}),
        directory: Some(Arc::new(move || state.read().unwrap().clone())),
        refresh_directory: Some(Arc::new(move || refresh.notify_one())),
    }
}

/// The native event loop runs on the main thread, outside Tokio.
/// 复用已连接的 Host 启动设备目录和项目面板，将窗口事件循环交给桌面端。
pub fn run(runtime: &tokio::runtime::Runtime, runtime_client: RuntimeClient) -> Result<()> {
    let directory = directory::Directory::start(runtime, runtime_client.clone());
    embedded::lobby(options(runtime_client, &directory, runtime))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, HostStartupOptions};
    use std::fs;

    #[test]
    fn closing_lobby_leaves_the_host_and_heartbeat_running() -> Result<()> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()?;
        let dir = tempfile::tempdir()?;
        let device_service = runtime.block_on(crate::test_support::service(dir.path()))?;
        let host = runtime.block_on(Host::start_runtime_host(device_service, HostStartupOptions::load_defaults()?))?;
        let descriptor = dir.path().join("node-ipc.json");
        let before = fs::read(&descriptor)?;
        {
            let client =
                runtime.block_on(RuntimeClient::connect_to_local_host(Some(dir.path())))?;
            let directory = directory::Directory::start(&runtime, client.clone());
            let lobby = options(client, &directory, &runtime);
            let request = (lobby.connect)()?;
            embedded::check_node(&request)?;
            assert!(request("peek")?.contains(&host.endpoint_id()));
            (lobby.shutdown)();
            (lobby.shutdown)();
        }
        assert_eq!(before, fs::read(&descriptor)?);
        let client = runtime.block_on(RuntimeClient::connect_to_local_host(Some(dir.path())))?;
        assert_ne!(
            runtime.block_on(client.heartbeat_status())?.state,
            "stopped"
        );
        runtime.block_on(host.shutdown_runtime_host())?;
        assert!(!descriptor.exists());
        Ok(())
    }
}
