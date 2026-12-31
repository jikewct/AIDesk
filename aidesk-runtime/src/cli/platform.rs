//! CLI 环境准备和大厅入口。两种构建共用函数签名，在函数内选择实现。
use super::{Command, remote, view};
use anyhow::Result;
use std::path::Path;
use tokio::runtime::Runtime;

#[cfg(all(feature = "desktop", target_os = "macos"))]
mod dock_icon;

/// 创建 Tokio 运行时前处理桌面内部命令，或提前拒绝当前构建不支持的 Viewer。
pub(super) fn prepare_command_environment(command: &Command) -> Result<()> {
    #[cfg(feature = "desktop")]
    {
        if requires_desktop_bridge(command) {
            super::desktop_bridge::install()?;
            #[cfg(target_os = "macos")]
            dock_icon::schedule_install();
        }
        if let Some(result) = view::execute_internal_command(command) {
            super::exit_with_remote_command_result(result);
        }
    }

    #[cfg(not(feature = "desktop"))]
    {
        // 在连接 Host 和校验设备码之前返回原有的构建提示。
        if matches!(command, Command::Remote(remote::Command::View(_))) {
            anyhow::bail!(view::VIEW_UNAVAILABLE);
        }
    }
    Ok(())
}

/// 大厅、主查看器和分屏子进程都可能需要启动窗口或终端。
#[cfg(feature = "desktop")]
fn requires_desktop_bridge(command: &Command) -> bool {
    matches!(command, Command::Lobby | Command::Remote(remote::Command::View(_)) | Command::RcView { .. })
}

/// 大厅只连接现有 Host，窗口事件循环留在主线程。
pub(super) fn execute_lobby(runtime: &Runtime, data_dir: Option<&Path>) -> Result<()> {
    #[cfg(feature = "desktop")]
    {
        let runtime_client = runtime.block_on(super::RuntimeClient::connect_to_local_host(data_dir))?;
        aidesk_runtime::lobby::run(runtime, runtime_client)
    }

    #[cfg(not(feature = "desktop"))]
    {
        let _ = (runtime, data_dir);
        anyhow::bail!("lobby requires a desktop build: cargo build -p aidesk-runtime --features desktop --locked")
    }
}
