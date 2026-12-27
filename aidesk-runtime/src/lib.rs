//! Local Runtime host and clients. Starting a client never starts a node.
mod ai_service;
mod device_service;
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
pub use runtime::{Host, client::*};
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
