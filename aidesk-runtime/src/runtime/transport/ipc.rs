#[cfg(test)]
use crate::device_service::Devices;
use crate::runtime::api::RuntimeApi;
use aidesk_rc::embedded::NodeRequest;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::TempPath;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream as LocalIpcStream},
    sync::{oneshot, watch},
    task::{JoinHandle, JoinSet},
};

const FILE: &str = "node-ipc.json";
pub(crate) const LIMIT: usize = 4 * 1024 * 1024;
const WAIT: Duration = Duration::from_secs(10);

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Client {
    address: SocketAddr,
    token: [u8; 32],
    endpoint_id: String,
}

pub(crate) struct LocalIpcServer(Mutex<Option<ListenerState>>);

struct ListenerState {
    shutdown_tx: oneshot::Sender<()>,
    listener_task: JoinHandle<()>,
    descriptor_file: TempPath,
}

impl LocalIpcServer {
    /// 在回环地址监听并发布连接信息。首帧通过鉴权和大小检查后，按协议选择处理入口。
    pub(crate) async fn bind_and_start_listening(
        rc_command_handler: NodeRequest,
        device_key_path: &Path,
        endpoint_id: String,
        runtime_api: Arc<RuntimeApi>,
    ) -> Result<Self> {
        // 绑定系统分配的回环端口，再通过 node-ipc.json 发布地址、令牌和端点 ID。
        let ipc_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let mut token = [0; 32];
        getrandom::fill(&mut token).context("generate local IPC token")?;
        let connection_info = Client {
            address: ipc_listener.local_addr()?,
            token,
            endpoint_id,
        };
        let descriptor_path = device_key_path.with_file_name(FILE);
        let descriptor_file = tokio::task::spawn_blocking(move || -> Result<TempPath> {
            let mut file =
                tempfile::NamedTempFile::new_in(descriptor_path.parent().context("missing data directory")?)?;
            serde_json::to_writer(&mut file, &connection_info)?;
            file.into_temp_path()
                .persist(&descriptor_path)
                .map_err(|error| error.error)?;
            Ok(TempPath::try_from_path(descriptor_path)?)
        })
        .await??;
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let listener_task = tokio::spawn(listen_for_local_ipc_connections(
            ipc_listener,
            token,
            runtime_api,
            rc_command_handler,
            shutdown_rx,
        ));
        Ok(Self(Mutex::new(Some(ListenerState {
            shutdown_tx,
            listener_task,
            descriptor_file,
        }))))
    }

    /// 通知监听任务停止，等待连接清理后再结束 IPC 服务。
    pub(crate) async fn stop(&self) {
        let state = self.0.lock().unwrap().take();
        if let Some(ListenerState {
            shutdown_tx,
            listener_task,
            descriptor_file,
        }) = state
        {
            let _ = shutdown_tx.send(());
            let _ = listener_task.await;
            if let Err(error) = descriptor_file.close() {
                tracing::warn!(kind=?error.kind(),"ipc.cleanup_failed");
            }
        }
    }
}

impl Drop for LocalIpcServer {
    fn drop(&mut self) {
        if let Some(ListenerState { shutdown_tx, .. }) = self.0.lock().unwrap().take() {
            let _ = shutdown_tx.send(());
        }
    }
}

/// 一条连接对应一个任务。停止接收后通知可取消的任务退出，等待在途写入完成。
async fn listen_for_local_ipc_connections(
    ipc_listener: TcpListener,
    token: [u8; 32],
    runtime_api: Arc<RuntimeApi>,
    rc_command_handler: NodeRequest,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    let mut connection_tasks = JoinSet::new();
    let (closing_tx, _) = watch::channel(false);
    loop {
        let accepted = tokio::select! {
            _ = &mut shutdown_rx => break,
            _ = connection_tasks.join_next(), if !connection_tasks.is_empty() => continue,
            result = ipc_listener.accept() => result,
        };
        let (ipc_stream, _) = match accepted {
            Ok(connection) => connection,
            Err(error) => {
                tracing::error!(kind=?error.kind(),"ipc.accept_failed");
                break;
            }
        };
        connection_tasks.spawn(handle_local_ipc_connection(
            ipc_stream,
            token,
            runtime_api.clone(),
            rc_command_handler.clone(),
            closing_tx.subscribe(),
        ));
    }
    drop(ipc_listener);
    let _ = closing_tx.send(true);
    while connection_tasks.join_next().await.is_some() {}
}

/// 首帧必须在短超时内通过鉴权。无效请求直接断开，不返回鉴权细节。
async fn handle_local_ipc_connection(
    mut ipc_stream: LocalIpcStream,
    token: [u8; 32],
    runtime_api: Arc<RuntimeApi>,
    rc_command_handler: NodeRequest,
    mut closing_rx: watch::Receiver<bool>,
) {
    let request = tokio::select! {
        _ = closing_rx.changed() => return,
        result = tokio::time::timeout(WAIT, read_authenticated_ipc_request(&mut ipc_stream, token)) => result,
    };
    let Ok(Ok(request)) = request else {
        tracing::debug!("ipc.rejected");
        return;
    };
    dispatch_local_ipc_request(ipc_stream, request, runtime_api, rc_command_handler, closing_rx).await;
}

async fn read_authenticated_ipc_request(
    ipc_stream: &mut LocalIpcStream,
    token: [u8; 32],
) -> Result<String> {
    let mut supplied_token = [0; 32];
    ipc_stream.read_exact(&mut supplied_token).await?;
    ensure!(supplied_token == token, "invalid local IPC token");
    let len = ipc_stream.read_u32().await? as usize;
    ensure!(len <= 64 * 1024, "local IPC request too large");
    let mut request_bytes = vec![0; len];
    ipc_stream.read_exact(&mut request_bytes).await?;
    let request = String::from_utf8(request_bytes)?;
    ensure!(
        is_json_request(&request) || is_allowed_rc_command(&request),
        "unsupported local IPC request"
    );
    Ok(request)
}

/// rc 文本和 AI 长连接可以随监听器关闭。已受理的普通 JSON 请求必须完成，避免中断账号或项目写入。
async fn dispatch_local_ipc_request(
    mut ipc_stream: LocalIpcStream,
    request: String,
    runtime_api: Arc<RuntimeApi>,
    rc_command_handler: NodeRequest,
    mut closing_rx: watch::Receiver<bool>,
) {
    if !is_json_request(&request) {
        tokio::select! {
            _ = closing_rx.changed() => {},
            _ = tokio::time::timeout(ipc_response_timeout(&request), handle_local_rc_command(ipc_stream, request, rc_command_handler)) => {},
        }
        return;
    }
    if let Ok(frame) = serde_json::from_str::<serde_json::Value>(&request)
        && frame["method"] == "ai.connect"
    {
        // 握手后由 AI 协议接管整条连接，后续帧无需再走普通 JSON 分派。
        tokio::select! {
            _ = closing_rx.changed() => {},
            result = super::ai_stream::handle_local_ai_connection(ipc_stream, runtime_api, frame) => {
                tracing::debug!(success=result.is_ok(),"ai.connection.closed");
            },
        }
        return;
    }
    let reply = runtime_api.handle_local_json_request(&request).await;
    let write = tokio::time::timeout(WAIT, write_ipc_reply(&mut ipc_stream, &reply)).await;
    if !matches!(write, Ok(Ok(()))) {
        tracing::warn!("ipc.reply_failed");
    }
}

/// 同步回调进入 Node::request。term-proxy 命令按需启动独立的本机 TCP 数据监听器。
async fn handle_local_rc_command(
    mut ipc_stream: LocalIpcStream,
    request: String,
    rc_command_handler: NodeRequest,
) -> Result<()> {
    let reply = tokio::task::spawn_blocking(move || rc_command_handler(&request)).await??;
    write_ipc_reply(&mut ipc_stream, &reply).await
}

async fn write_ipc_reply(ipc_stream: &mut LocalIpcStream, reply: &str) -> Result<()> {
    ensure!(reply.len() <= LIMIT, "local IPC reply too large");
    ipc_stream.write_u32(reply.len() as u32).await?;
    ipc_stream.write_all(reply.as_bytes()).await?;
    Ok(())
}

impl Client {
    #[cfg(test)]
    pub(crate) fn load(device_key_path: &Path, endpoint_id: &str) -> Result<Self> {
        let connection_info = Self::load_connection_info_from_descriptor(device_key_path)?;
        ensure!(
            connection_info.endpoint_id == endpoint_id,
            "local IPC identity mismatch"
        );
        Ok(connection_info)
    }

    /// 根据密钥路径定位并校验 IPC 描述文件，不打开密钥，也不建立网络连接。
    pub(crate) fn load_connection_info_from_descriptor(device_key_path: &Path) -> Result<Self> {
        let file = std::fs::File::open(device_key_path.with_file_name(FILE))
            .context("AIDesk host is not running; run adrt host with the same data directory")?;
        let connection_info: Self = serde_json::from_reader(file.take(4096))?;
        ensure!(
            connection_info.address.ip().is_loopback()
                && connection_info.endpoint_id.len() == 64
                && connection_info.endpoint_id.bytes().all(|b| b.is_ascii_hexdigit()),
            "local IPC identity mismatch"
        );
        Ok(connection_info)
    }

    pub(crate) fn endpoint_id(&self) -> &str {
        &self.endpoint_id
    }

    /// 连接本机 IPC 并发送鉴权令牌，业务握手由调用方完成。
    pub(crate) async fn connect_authenticated_stream(&self) -> Result<tokio::net::TcpStream> {
        let mut ipc_stream = tokio::net::TcpStream::connect(self.address).await?;
        ipc_stream.set_nodelay(true)?;
        ipc_stream.write_all(&self.token).await?;
        Ok(ipc_stream)
    }
    pub(crate) fn request(&self, request: &str) -> Result<String> {
        ensure!(request.len() <= 64 * 1024, "local IPC request too large");
        let mut ipc_stream = TcpStream::connect_timeout(&self.address, WAIT)
            .context("cannot contact AIDesk host; run adrt host with the same data directory")?;
        ipc_stream.set_read_timeout(Some(ipc_response_timeout(request)))?;
        ipc_stream.set_write_timeout(Some(WAIT))?;
        ipc_stream.write_all(&self.token)?;
        ipc_stream.write_all(&(request.len() as u32).to_be_bytes())?;
        ipc_stream.write_all(request.as_bytes())?;
        let mut size = [0; 4];
        ipc_stream.read_exact(&mut size)?;
        let size = u32::from_be_bytes(size) as usize;
        ensure!(size <= LIMIT, "local IPC reply too large");
        let mut reply = vec![0; size];
        ipc_stream.read_exact(&mut reply)?;
        Ok(String::from_utf8(reply)?)
    }
}

// The lobby uses the same owner-authenticated channel as the CLI. Do not
// forward rc service, updater, plugin or driver management requests.
/// 限定本地客户端可调用的 rc 控制命令，节点生命周期由 Host 统一管理。
fn is_allowed_rc_command(request: &str) -> bool {
    let mut fields = request.split('\t');
    match fields.next().unwrap_or("") {
        "set" => matches!(
            fields.next(),
            Some("public" | "host-only" | "hide-trans-tip" | "ai-admin")
        ),
        "peek" | "snapshot" | "wait-snapshot" | "lobby-closed" | "ipc-version" | "version"
        | "dial" | "proof" | "dial-proof" | "term-proxy" | "dial-live-wan" | "dial-live-direct"
        | "direct-seen" | "file-action" | "file-text" | "set-file-save-dir"
        | "disconnect-files" | "code" | "batch-code" | "batch-code-reuse" | "batch-revoke"
        | "revoke" | "paste" | "rename" | "set-group" | "rename-group" | "reorder-groups"
        | "remove" | "revoke-device" | "auto" | "remember" | "agree" | "refuse"
        | "cancel-remember" | "retry" | "clear-addrs" | "hotkeys" | "set-hotkeys" | "set-name"
        | "set-language" | "set-theme" | "set-theme-axes" | "relay-probe" | "relay-claim"
        | "relay-use" | "relay-no-primary" | "relay-remove" | "disconnect" | "dismiss"
        | "unsuggest" => true,
        _ => false,
    }
}

fn ipc_response_timeout(request: &str) -> Duration {
    if is_json_request(request) {
        Duration::from_secs(60)
    } else {
        aidesk_rc::embedded::request_timeout(request, WAIT)
    }
}

fn is_json_request(request: &str) -> bool {
    request.trim_start().starts_with('{')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn runtime_transport_authenticates_without_a_node_and_cleans_up() -> Result<()> {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let dir = tempfile::tempdir()?;
        let key = dir.path().join("device.key");
        let client =
            aidesk_device::AuthClient::new(aidesk_device::ClientConfig::new("http://127.0.0.1:9"))?;
        let service = aidesk_device::DeviceService::initialize_from_data_dir(
            client,
            Arc::new(aidesk_device::MemorySessionStore::default()),
            dir.path(),
        )
        .await?;
        let identity = service.local_device_info();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let server = LocalIpcServer::bind_and_start_listening(
            Arc::new(move |request| {
                count.fetch_add(1, Ordering::SeqCst);
                Ok(format!("ok\t{request}"))
            }),
            &key,
            identity.endpoint_id.clone(),
            Arc::new(RuntimeApi::new(Arc::new(Devices::initialize_from_device_service(service)))),
        )
        .await?;
        assert!(Client::load(&key, "other-identity").is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(key.with_file_name(FILE))?
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        tokio::task::spawn_blocking(move || -> Result<()> {
            let mut client = Client::load(&key, &identity.endpoint_id)?;
            assert_eq!(client.request("peek")?, "ok\tpeek");
            let info = r#"{"version":1,"id":"info","method":"runtime.info"}"#;
            let reply: serde_json::Value = serde_json::from_str(&client.request(info)?)?;
            assert_eq!(reply["result"]["api_version"], 1);
            assert!(client.request("prepare-update").is_err());
            client.token[0] ^= 1;
            assert!(client.request("peek").is_err());
            assert!(client.request(info).is_err());
            Ok(())
        })
        .await??;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        server.stop().await;
        server.stop().await;
        assert!(!dir.path().join(FILE).exists());
        Ok(())
    }

    #[test]
    fn lobby_requests_allow_ui_operations_but_not_rc_lifecycle_management() {
        for line in [
            "snapshot\t42-0\tfile-text",
            "ipc-version",
            "paste\trc1-test",
            "set\tpublic\t0",
            "set-name\tWorkstation",
        ] {
            assert!(is_allowed_rc_command(line), "{line}");
        }
        for line in [
            "prepare-update",
            "admin-trigger-update\tpeer",
            "easytier-install",
            "vdisplay-add\t1920\t1080",
            "set\tboot\t1",
            "set\tlan\t1",
            "set\tlock\t1",
        ] {
            assert!(!is_allowed_rc_command(line), "{line}");
        }
        assert!(
            ipc_response_timeout("wait-snapshot\t1\t42-0\tfile-text\ttray")
                > Duration::from_secs(30)
        );
        assert_eq!(ipc_response_timeout("peek"), WAIT);
        assert_eq!(ipc_response_timeout("code"), Duration::from_secs(60));
        assert_eq!(
            ipc_response_timeout("relay-claim\tcode"),
            Duration::from_secs(60)
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stopping_does_not_wait_for_a_legacy_lobby_long_poll() -> Result<()> {
        use std::sync::Condvar;
        let dir = tempfile::tempdir()?;
        let client =
            aidesk_device::AuthClient::new(aidesk_device::ClientConfig::new("http://127.0.0.1:9"))?;
        let service = aidesk_device::DeviceService::initialize_from_data_dir(
            client,
            Arc::new(aidesk_device::MemorySessionStore::default()),
            dir.path(),
        )
        .await?;
        let identity = service.local_device_info();
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let wait_gate = gate.clone();
        let entered = Arc::new(tokio::sync::Notify::new());
        let signal = entered.clone();
        let server = LocalIpcServer::bind_and_start_listening(
            Arc::new(move |_| {
                signal.notify_one();
                let (lock, condition) = &*wait_gate;
                let mut released = lock.lock().unwrap();
                while !*released {
                    released = condition.wait(released).unwrap();
                }
                Ok("ok\t".into())
            }),
            &identity.key_path,
            identity.endpoint_id.clone(),
            Arc::new(RuntimeApi::new(Arc::new(Devices::initialize_from_device_service(service)))),
        )
        .await?;
        let request = tokio::task::spawn_blocking(move || {
            Client::load(&identity.key_path, &identity.endpoint_id)?
                .request("wait-snapshot\t1\t42-0\tfile-text\ttray")
        });
        let started = tokio::time::timeout(Duration::from_secs(2), entered.notified()).await;
        let stopped = tokio::time::timeout(Duration::from_secs(2), server.stop()).await;
        *gate.0.lock().unwrap() = true;
        gate.1.notify_one();
        started?;
        stopped?;
        assert!(request.await?.is_err());
        Ok(())
    }
}
