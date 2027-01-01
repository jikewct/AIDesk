//! AIDesk's embedded remote-control node.

use anyhow::{Context, Result, ensure};
use remote_control::{Node, NodeOptions};
use std::{io::Read, path::PathBuf};
use zeroize::Zeroizing;

#[cfg(feature = "desktop")]
pub use embedded::{LobbyDevice, LobbyDirectory};
#[cfg(feature = "desktop")]
pub use remote_control::embedded::desktop_bridge;
pub use remote_control::embedded;
mod authorization;
pub use authorization::AuthorizeFn;
mod project;
pub use project::AiStream;
mod terminal;
#[cfg(all(feature = "desktop", target_os = "macos"))]
pub use remote_control::embedded::privacy_cover;
#[cfg(feature = "desktop")]
pub use remote_control::embedded::{audio_agent, host_process};
#[cfg(feature = "desktop")]
pub use embedded::{Viewer, ViewerDesktop, ViewerOptions};
pub use terminal::{CopyOptions, ExecOptions, GuiRequest, ShellKind, ShotOptions};

/// Verified account membership, separate from persisted remote-control grants.
pub type AccountPeerSync = std::sync::Arc<dyn Fn(&[String]) -> Result<()> + Send + Sync>;

pub struct RcService {
    node: Node,
}

/// An existing node identity supplied by the owning application.
/// RcService neither creates identities nor knows about account services.
pub struct NodeIdentity {
    pub key_path: PathBuf,
    pub endpoint_id: String,
}

impl RcService {
    /// 启动节点时必须注入 Runtime 授权回调，监听前完成安装。
    pub async fn start_with_authorization(
        identity: &NodeIdentity,
        relay: Option<embedded::RelayOptions>,
        authorize: AuthorizeFn,
    ) -> Result<Self> {
        // RC 读取失败时会尝试生成新密钥。先确认磁盘身份与 DeviceService 准备的身份一致。
        validate_device_key_before_node_start(identity).await?;

        let policy = authorization::adapt(authorize);
        // 进入 rc 的 node/lifecycle.rs，创建网络端点并启动 serve_endpoint。
        // 本机 IPC 由上层 Host 在注册应用协议后单独启动。
        let mut options = NodeOptions::headless(identity.key_path.clone());
        // 文件浏览、进度采样与复制不显示“正在控制”悬浮条，交互终端和桌面仍提示。
        options.show_command_bar = false;
        let node = Node::start_with_policy(options, relay, Some(policy))
            .await
            .context("start AIDesk node")?;
        // RC 会按路径重新读取密钥。若两次读取之间文件发生变化，立即停止身份不符的节点。
        if node.id().to_string() != identity.endpoint_id {
            node.stop().await;
            anyhow::bail!("node identity does not match the local device identity");
        }
        Ok(Self { node })
    }

    /// Supplies node requests to the owning application's transport.
    pub fn request_handler(&self) -> embedded::NodeRequest {
        let node = self.node.clone();
        // Host 把此闭包交给 IPC Server。只有通过本机鉴权和白名单检查的 rc 文本才进入 Node::request。
        std::sync::Arc::new(move |request| Ok(node.request(request)))
    }

    pub fn account_peer_sync(&self) -> AccountPeerSync {
        let node = self.node.clone();
        std::sync::Arc::new(move |peers| {
            let peers = peers
                .iter()
                .map(|id| id.parse())
                .collect::<Result<Vec<_>, _>>()?;
            node.set_account_peers(&peers);
            Ok(())
        })
    }

    pub fn endpoint_id(&self) -> String {
        self.node.id().to_string()
    }

    pub fn is_closed(&self) -> bool {
        self.node.is_closed()
    }

    pub async fn stop(&self) {
        self.node.stop().await;
    }
}

/// 只读校验设备密钥，拒绝符号链接、非普通文件、长度错误和身份不匹配。
async fn validate_device_key_before_node_start(identity: &NodeIdentity) -> Result<()> {
    let key_path = identity.key_path.clone();
    let disk_endpoint_id = tokio::task::spawn_blocking(move || {
        ensure!(
            std::fs::symlink_metadata(&key_path)?.file_type().is_file(),
            "node key must be a regular file"
        );
        // 多读一个字节即可识别超长文件，避免将整个文件读入内存。
        let mut bytes = Zeroizing::new(Vec::with_capacity(33));
        std::fs::File::open(key_path)?
            .take(33)
            .read_to_end(&mut bytes)?;
        let key = Zeroizing::new(
            <[u8; 32]>::try_from(bytes.as_slice())
                .context("node key must contain exactly 32 bytes")?,
        );
        Ok::<_, anyhow::Error>(rc_ident::SecretKey::from_bytes(&key).public().to_string())
    })
    .await
    .context("load node identity worker failed")??;
    ensure!(
        disk_endpoint_id == identity.endpoint_id,
        "local device identity changed"
    );
    Ok(())
}
