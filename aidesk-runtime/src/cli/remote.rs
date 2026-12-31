//! 远控命令共用设备发现流程，终端、文件和桌面数据由 rc 传输。
use super::{copy, desktop, exit_with_remote_command_result, terminal, view};
use aidesk_runtime::{RemoteTarget, RuntimeClient};
use anyhow::{Result, ensure};
use std::path::Path;
use tokio::runtime::Runtime;

#[derive(clap::Subcommand)]
pub(super) enum Command {
    /// Run a command on a device belonging to the current account.
    Exec(terminal::ExecArgs),
    /// Open an interactive remote shell in this terminal.
    Shell { device_code: String },
    /// Copy between devices using device_code:absolute_path, or between a device and this machine.
    Cp(copy::CopyArgs),
    #[command(subcommand)]
    Desktop(desktop::DesktopCommand),
    /// Open the remote desktop in a native window (requires a desktop build).
    View(view::ViewArgs),
}

/// 远控命令独占 CLI 运行时。解析一次目标后消费上下文，防止在 rc 内嵌套运行时。
pub(super) struct RemoteContext<'a> {
    pub(super) runtime: Runtime,
    pub(super) data_dir: Option<&'a Path>,
}

impl RemoteContext<'_> {
    pub(super) fn resolve(self, code: &str) -> Result<(RuntimeClient, RemoteTarget)> {
        ensure!(code.len() == 10 && code.bytes().all(|b| b.is_ascii_digit()), "device code must contain exactly 10 digits");
        let runtime_client = self.runtime.block_on(RuntimeClient::connect_to_local_host(self.data_dir))?;
        let remote_device = self.runtime.block_on(runtime_client.remote().resolve(code))?;
        drop(self.runtime);
        Ok((runtime_client, remote_device))
    }
}

/// 先分派命令，再统一保留远端退出码和客户端错误码。
pub(super) fn execute_command(runtime: Runtime, command: Command, data_dir: Option<&Path>) -> ! {
    let context = RemoteContext { runtime, data_dir };
    let result = match command {
        Command::Exec(args) => terminal::execute_remote_command(context, args),
        Command::Shell { device_code } => terminal::execute_shell(context, &device_code),
        Command::Cp(args) => copy::execute_copy(context, args),
        Command::Desktop(command) => desktop::execute_command(context, command),
        Command::View(args) => view::execute_view(context, args),
    };
    exit_with_remote_command_result(result)
}
