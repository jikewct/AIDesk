//! Local Runtime host and clients. Starting a client never starts a node.
#[path = "config/agent.rs"]
mod agent_config;
mod ai_service;
mod provider_account_service;

/// AI 双向流握手版本，客户端、服务端和启动日志共用。
pub const AI_PROTOCOL_VERSION: u32 = 2;
pub use agent_config::AgentConfig;

// Peer-supplied identifiers are opaque and may contain arbitrary text.
pub(crate) fn log_id(value: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(value.as_bytes());
    format!(
        "{:016x}",
        u64::from_be_bytes(digest[..8].try_into().unwrap())
    )
}
mod device_service;
mod file_transfer_service;
pub use file_transfer_service::{Options as TransferOptions,TransferStatus};
mod permission_service;
mod project_service;
mod remote_service;
mod runtime;
#[cfg(feature = "desktop")]
pub use aidesk_rc::desktop_bridge::SessionPhase;
pub use aidesk_rc::{
    CopyOptions, ShellKind,
    embedded::{ExecResult, MonitorInfo, UiNodeInfo, WindowInfo},
};
pub use device_service::heartbeat::Status as HeartbeatStatus;
pub use project_service::{AiSession, Project};
pub use remote_service::*;
pub use runtime::{Host, HostStartupOptions, client::*};
#[cfg(feature = "desktop")]
pub mod lobby;

use serde::Serialize;
#[derive(Debug, Serialize)]
pub(crate) struct ServiceError {
    pub(crate) code: &'static str,
    pub(crate) message: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) status: Option<u16>,
}

impl ServiceError {
    pub(crate) fn new(code: &'static str, message: &'static str) -> Self {
        Self {
            code,
            message,
            status: None,
        }
    }
}

#[cfg(test)]
#[path = "../tests/common/mod.rs"]
mod test_support;
