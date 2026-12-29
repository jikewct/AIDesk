use crate::config::HostArgs;
use aidesk_runtime::RuntimeClient;
use anyhow::Result;
use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};
use std::path::PathBuf;
use tokio::runtime::Runtime;

mod account;
mod ai;
mod config;
mod copy;
mod desktop;
#[cfg(feature = "desktop")]
mod desktop_bridge;
mod device;
mod host;
mod platform;
mod project;
mod remote;
mod terminal;
mod view;
#[cfg(all(windows, feature = "desktop"))]
mod windows_service;

#[derive(Parser)]
#[command(about = "AIDesk device client and communication host")]
struct Cli {
    /// Account server for a new host. Business commands use the running Host's configuration.
    #[arg(
        long,
        env = "AIDESK_SERVER_URL",
        default_value = crate::config::DEFAULT_SERVER, global = true
    )]
    server: String,
    /// Disable proxy environment variables when starting a host.
    #[arg(long, global = true)]
    no_proxy: bool,
    /// Local device data directory; defaults to ~/.aidesk/aidesk.
    #[arg(long, env = "AIDESK_DATA_DIR", global = true)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum ConfigCommand {
    /// Query the running local Host's startup snapshot without launching it.
    Show,
    /// Preview the next Host startup without creating files or contacting a server.
    Preview(HostArgs),
}

#[derive(Subcommand)]
enum Command {
    /// Manage the privileged Windows desktop service; the Host keeps user permissions.
    #[cfg(all(windows, feature = "desktop"))]
    WindowsService(windows_service::ServiceArgs),
    /// Send messages, read events and cancel AI turns.
    Ai(ai::Args),
    /// Manage projects and their AI sessions on one device.
    Project(project::Args),
    // 展平模块命令，保留 login、devices 等顶层调用方式。
    #[command(flatten)]
    Account(account::Command),
    /// Initialize or show this Runtime's persistent device identity (no login required).
    Identity,
    /// Run the node. Verified same-account devices automatically receive full access.
    Host(HostArgs),
    /// Inspect resolved startup settings.
    #[command(subcommand)]
    Config(ConfigCommand),
    /// Check the local Host over IPC without contacting the account server.
    HostInfo,
    /// Read the last known node, account and heartbeat state.
    Status,
    /// Stop the Host for this data directory and wait for IPC cleanup.
    HostStop,
    #[command(flatten)]
    Remote(remote::Command),
    /// Open the native lobby and tray (requires a desktop build and a running host).
    Lobby,
    #[cfg(feature = "desktop")]
    #[command(name = "__rc-view", hide = true)]
    RcView {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        arguments: Vec<std::ffi::OsString>,
    },
    #[cfg(feature = "desktop")]
    #[command(name = "__rc-shell", hide = true)]
    RcShell {
        #[arg(long)]
        key: PathBuf,
        endpoint_id: String,
    },
    #[cfg(feature = "desktop")]
    #[command(name = "audio-agent", hide = true)]
    AudioAgent,
    #[cfg(all(feature = "desktop", target_os = "macos"))]
    #[command(name = "privacy-cover", hide = true)]
    PrivacyCover {
        #[arg(long, default_value = "", allow_hyphen_values = true)]
        name: String,
    },
    #[command(flatten)]
    Device(device::Command),
}

/// 离线预览和桌面内部命令在创建 Tokio 运行时之前执行。
pub(crate) fn run() -> Result<()> {
    let matches = Cli::command().get_matches();
    let cli = Cli::from_arg_matches(&matches).unwrap_or_else(|e| e.exit());
    #[cfg(all(windows, feature = "desktop"))]
    if let Command::WindowsService(args) = &cli.command {
        return windows_service::execute_command(args);
    }
    if let Command::Config(ConfigCommand::Preview(args)) = &cli.command {
        return config::execute_preview(&cli, &matches, args);
    }

    platform::prepare_command_environment(&cli.command)?;
    let runtime = create_async_runtime()?;
    match cli.command {
        Command::Lobby => platform::execute_lobby(&runtime, cli.data_dir.as_deref()),
        Command::Remote(command) => remote::execute_command(runtime, command, cli.data_dir.as_deref()),
        Command::Config(ConfigCommand::Show) => runtime.block_on(config::execute_show(&cli, &matches)),
        Command::HostStop => runtime.block_on(host::execute_stop(cli.data_dir)),
        Command::Host(ref args) => host::execute_start(runtime, &cli, &matches, args),
        Command::Identity => device::execute_identity(cli.data_dir.as_deref()),
        _ => runtime.block_on(execute_host_client_command(cli)),
    }
}

fn create_async_runtime() -> Result<Runtime> {
    Ok(tokio::runtime::Builder::new_multi_thread().enable_all().build()?)
}

/// 业务命令共用一次 Host 身份核验，登录与注册在连接成功后才读取密码。
async fn execute_host_client_command(cli: Cli) -> Result<()> {
    let runtime_client = RuntimeClient::connect_to_local_host(cli.data_dir.as_deref()).await?;
    match cli.command {
        Command::Project(args) => project::execute_command(&runtime_client, args).await,
        Command::Ai(args) => ai::execute_command(&runtime_client, args).await,
        Command::Account(command) => account::execute_command(&runtime_client, command).await,
        Command::Status => host::execute_runtime_status(&runtime_client).await,
        Command::HostInfo => host::execute_host_info(&runtime_client).await,
        Command::Device(command) => device::execute_command(&runtime_client, command).await,
        _ => unreachable!("command already handled before Host client dispatch"),
    }
}

/// 保留远端命令的退出码，客户端执行出错时统一返回 255。
fn exit_with_remote_command_result(result: Result<i32>) -> ! {
    std::process::exit(result.unwrap_or_else(|error| {
        eprintln!("{error:#}");
        255
    }))
}

fn print_json(value: impl serde::Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_commands_keep_top_level_syntax() {
        let parse = |args: &[&str]| Cli::try_parse_from(std::iter::once("aidesk-runtime").chain(args.iter().copied())).map(|cli| cli.command);
        assert!(matches!(parse(&["login"]), Ok(Command::Account(account::Command::Login { username: None }))));
        assert!(matches!(
            parse(&["rename-device", "123", "--name", "office"]),
            Ok(Command::Device(device::Command::RenameDevice { device_code, name })) if device_code == "123" && name == "office"
        ));
        assert!(matches!(parse(&["shell", "123"]), Ok(Command::Remote(remote::Command::Shell { .. }))));
        assert!(matches!(parse(&["identity"]), Ok(Command::Identity)));
        assert!(parse(&["account", "login"]).is_err());
        assert!(parse(&["device", "devices"]).is_err());
    }
}
