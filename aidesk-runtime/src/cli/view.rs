use super::remote::RemoteContext;
use anyhow::Result;
use clap::Args;
use std::{net::SocketAddr, path::PathBuf};

#[derive(Args)]
pub(crate) struct ViewArgs {
    pub(crate) device_code: String,
    /// Session log level (off, error, warn, info, debug, trace).
    #[arg(long)]
    viewer_log: Option<tracing::level_filters::LevelFilter>,
    /// Watch without sending keyboard or pointer input; use for same-Mac tests.
    #[arg(long)]
    view_only: bool,
    /// Direct address of the host (repeatable).
    #[arg(long)]
    addr: Vec<SocketAddr>,
    /// Disable public relay fallback.
    #[arg(long)]
    no_public: bool,
    #[arg(long)]
    display: Option<String>,
    /// Temporary Windows desktop size, restored on disconnect.
    #[arg(long, value_parser = ["1280x720", "1600x900", "1920x1080", "2560x1440", "3840x2160"], conflicts_with = "view_only")]
    desktop_resolution: Option<String>,
    #[arg(long)]
    fps: Option<u8>,
    #[arg(long)]
    mbps: Option<f64>,
    /// Close automatically after N seconds (for verification).
    #[arg(long)]
    seconds: Option<u64>,
    #[arg(long, hide = true)]
    csv: Option<PathBuf>,
    #[arg(long, hide = true)]
    script: Option<PathBuf>,
}

#[cfg(not(feature = "desktop"))]
pub(super) const VIEW_UNAVAILABLE: &str = "view requires a desktop build: cargo build -p aidesk-runtime --features desktop --locked";

/// 桌面构建先解析目标并释放 CLI 运行时，再打开 Viewer。
pub(super) fn execute_view(context: RemoteContext<'_>, args: ViewArgs) -> Result<i32> {
    #[cfg(feature = "desktop")]
    {
        let (runtime_client, remote_device) = context.resolve(&args.device_code)?;
        args.open_viewer(runtime_client, &remote_device.endpoint_id, &remote_device.name)
    }

    #[cfg(not(feature = "desktop"))]
    {
        let _ = (context, args);
        anyhow::bail!(VIEW_UNAVAILABLE)
    }
}

#[cfg(feature = "desktop")]
pub(super) use viewer::execute_internal_command;

#[cfg(feature = "desktop")]
mod viewer {
    use super::ViewArgs;
    use crate::cli::Command;
    use aidesk_runtime::RuntimeClient;
    use anyhow::Result;
    use clap::Parser;

    impl ViewArgs {
        /// 用目标名称、端点和本机身份构造 Viewer 参数，保留脚本及日志路径的原始编码。
        pub(super) fn open_viewer(self, runtime_client: RuntimeClient, endpoint_id: &str, name: &str) -> Result<i32> {
            let options = aidesk_runtime::ViewOptions {
                viewer_log: self.viewer_log,
                view_only: self.view_only,
                addr: self.addr,
                no_public: self.no_public,
                display: self.display,
                desktop_resolution: self.desktop_resolution,
                fps: self.fps,
                mbps: self.mbps,
                seconds: self.seconds,
                ..Default::default()
            };
            let mut args = vec![std::ffi::OsString::from("view")];
            args.extend(options.arguments(endpoint_id, name, &self.device_code, &runtime_client.identity().key_path));
            for (flag, path) in [("--csv", self.csv), ("--script", self.script)] {
                if let Some(path) = path {
                    args.extend([flag.into(), path.into_os_string()]);
                }
            }
            runtime_client.view(aidesk_rc::EmbeddedView::try_parse_from(args)?)?;
            Ok(0)
        }
    }

    /// 桌面内部入口已携带端点，直接核对本机身份，无需再次查询设备码。
    pub(in crate::cli) fn execute_internal_command(command: &Command) -> Option<Result<i32>> {
        match command {
            Command::RcView { arguments } => Some(execute_internal_view(arguments)),
            Command::RcShell { key, endpoint_id } => Some(execute_internal_shell(key, endpoint_id)),
            Command::AudioAgent => Some(execute_audio_agent()),
            #[cfg(target_os = "macos")]
            Command::PrivacyCover { name } => Some(execute_privacy_cover(name)),
            _ => None,
        }
    }

    /// 按桌面桥接传入的参数启动子窗口，托管时监听父进程退出。
    fn execute_internal_view(arguments: &[std::ffi::OsString]) -> Result<i32> {
        // 托管模式用标准输入感知父进程退出，不能同时从这里读取脚本。
        let managed = arguments.first().is_some_and(|a| a == "--managed");
        let arguments = &arguments[usize::from(managed)..];
        let command = aidesk_rc::EmbeddedView::try_parse_from(std::iter::once(std::ffi::OsString::from("view")).chain(arguments.iter().cloned()))?;
        anyhow::ensure!(!managed || !command.uses_stdin(), "managed viewer reserves stdin for parent lifetime");
        let runtime_client = RuntimeClient::connect_using_device_key_path(command.key()?.to_owned())?;
        if managed {
            aidesk_rc::embedded::watch_viewer_parent()?;
        }
        runtime_client.view(command)?;
        Ok(0)
    }

    /// 在已打开的终端中连接指定端点并返回远端退出码。
    fn execute_internal_shell(key: &std::path::Path, endpoint_id: &str) -> Result<i32> {
        RuntimeClient::connect_using_device_key_path(key.to_owned())?.shell(endpoint_id)
    }

    /// 在桌面用户会话中启动音频辅助进程。
    fn execute_audio_agent() -> Result<i32> {
        aidesk_rc::audio_agent()?;
        Ok(0)
    }

    /// 启动 macOS 的隐私遮罩窗口。
    #[cfg(target_os = "macos")]
    fn execute_privacy_cover(name: &str) -> Result<i32> {
        aidesk_rc::privacy_cover(name)?;
        Ok(0)
    }
}
