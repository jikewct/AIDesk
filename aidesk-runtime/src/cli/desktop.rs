use super::remote::RemoteContext;
use aidesk_rc::ShotOptions;
use aidesk_runtime::UiAction;
use anyhow::Result;
use clap::Subcommand;
use std::path::PathBuf;

#[derive(Subcommand)]
pub(crate) enum DesktopCommand {
    /// List the remote monitors and visible windows.
    Windows {
        device_code: String,
        #[arg(long)]
        filter: Option<String>,
        #[arg(long, default_value_t = 0.0)]
        wait: f64,
        #[arg(long)]
        json: bool,
    },
    /// Save a remote screenshot locally.
    Shot(ShotArgs),
    /// Inspect or interact with the remote desktop.
    Ui {
        device_code: String,
        #[arg(long, global = true)]
        json: bool,
        #[command(subcommand)]
        action: UiAction,
    },
}

#[derive(clap::Args)]
pub(crate) struct ShotArgs {
    device_code: String,
    #[arg(long)]
    out: Option<PathBuf>,
    #[arg(long, default_value_t = 0)]
    hwnd: u64,
    #[arg(long)]
    monitor: Option<u8>,
    #[arg(long, allow_hyphen_values = true)]
    region: Option<String>,
    #[arg(long, default_value_t = 1280)]
    max_width: u32,
    #[arg(long)]
    vdisplay: bool,
    #[arg(long, value_parser = ["jpg", "png"])]
    format: Option<String>,
    #[arg(long, default_value_t = 82, value_parser = clap::value_parser!(u8).range(10..=100))]
    quality: u8,
    #[arg(long)]
    json: bool,
}

/// desktop 子命令分别处理窗口查询、截图和 UI 操作。
pub(super) fn execute_command(context: RemoteContext<'_>, command: DesktopCommand) -> Result<i32> {
    match command {
        DesktopCommand::Windows { device_code, filter, wait, json } => execute_windows(context, &device_code, filter.as_deref(), wait, json),
        DesktopCommand::Shot(args) => execute_shot(context, args),
        DesktopCommand::Ui { device_code, action, json } => execute_ui(context, &device_code, action, json),
    }?;
    Ok(0)
}

/// 查询窗口和显示器，保留过滤、等待与输出选项。
fn execute_windows(context: RemoteContext<'_>, code: &str, filter: Option<&str>, wait: f64, json: bool) -> Result<()> {
    let (runtime_client, remote_device) = context.resolve(code)?;
    runtime_client.windows(&remote_device.endpoint_id, filter, wait, json)
}

/// 将采集范围、编码参数和本地输出路径交给截图客户端。
fn execute_shot(context: RemoteContext<'_>, args: ShotArgs) -> Result<()> {
    let (runtime_client, remote_device) = context.resolve(&args.device_code)?;
    runtime_client.shot(
        &remote_device.endpoint_id,
        ShotOptions {
            out: args.out,
            hwnd: args.hwnd,
            monitor: args.monitor,
            region: args.region,
            max_width: args.max_width,
            vdisplay: args.vdisplay,
            format: args.format,
            quality: args.quality,
            json: args.json,
        },
    )
}

/// 将 CLI 的界面操作转换为 rc 请求。
fn execute_ui(context: RemoteContext<'_>, code: &str, action: UiAction, json: bool) -> Result<()> {
    let (runtime_client, remote_device) = context.resolve(code)?;
    runtime_client.ui(&remote_device.endpoint_id, action.into_request(), json)
}
