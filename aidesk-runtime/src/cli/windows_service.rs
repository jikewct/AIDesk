//! Windows 桌面服务管理在启动 Runtime 和读取用户凭据之前分发。
use anyhow::Result;
use clap::{Args, Subcommand};
#[derive(Args)]
pub(super) struct ServiceArgs {
    #[command(subcommand)]
    command: ServiceCommand,
}
#[derive(Subcommand)]
enum ServiceCommand {
    /// Install/update and start the privileged desktop helper service (administrator required).
    Install,
    /// Uninstall the desktop helper service (administrator required).
    Uninstall,
    /// Start the desktop helper service.
    Start,
    /// Stop the desktop helper service.
    Stop,
    /// Query the desktop helper service.
    Status,
    #[command(hide = true)]
    Run,
    #[command(hide = true)]
    Helper,
}
pub(super) fn execute_command(args: &ServiceArgs) -> Result<()> {
    let command = match args.command {
        ServiceCommand::Install => "install",
        ServiceCommand::Uninstall => "uninstall",
        ServiceCommand::Start => "start",
        ServiceCommand::Stop => "stop",
        ServiceCommand::Status => "status",
        ServiceCommand::Run => "run",
        ServiceCommand::Helper => "helper",
    };
    aidesk_rc::embedded::execute_windows_service_command(command)
}
