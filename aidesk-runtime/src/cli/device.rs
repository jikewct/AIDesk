//! 离线身份初始化和通过 Host 执行的设备命令。
use super::{RuntimeClient, print_json};
use anyhow::Result;
use std::path::Path;

#[derive(clap::Subcommand)]
pub(super) enum Command {
    // 保持 devices 在顶层帮助中的原有位置。
    #[command(display_order = 9)]
    Devices,
    /// Send one immediate heartbeat for this host.
    Heartbeat,
    /// Obtain this host's stable device code without signing in.
    DeviceCode,
    /// Bind this host to the current account.
    BindDevice,
    ShowDevice {
        device_code: String,
    },
    RenameDevice {
        device_code: String,
        #[arg(long)]
        name: String,
    },
    UnbindDevice {
        device_code: String,
    },
}

/// 分派依赖 Host 的设备命令。离线 identity 由 cli::run 直接调用。
pub(super) async fn execute_command(runtime_client: &RuntimeClient, command: Command) -> Result<()> {
    match command {
        Command::Devices => execute_list(runtime_client).await,
        Command::DeviceCode => execute_get_code(runtime_client).await,
        Command::BindDevice => execute_bind(runtime_client).await,
        Command::ShowDevice { device_code } => execute_show(runtime_client, &device_code).await,
        Command::RenameDevice { device_code, name } => execute_rename(runtime_client, &device_code, &name).await,
        Command::UnbindDevice { device_code } => execute_unbind(runtime_client, &device_code).await,
        Command::Heartbeat => execute_heartbeat(runtime_client).await,
    }
}

/// 离线读取或创建密钥，只输出路径和公开端点标识。
pub(super) fn execute_identity(data_dir: Option<&Path>) -> Result<()> {
    let resolved_data_dir = aidesk_device::resolve_data_dir(data_dir)?;
    let key_path = std::path::absolute(resolved_data_dir.join("device.key"))?;
    let device_identity = aidesk_device::DeviceIdentity::load_or_create(&key_path)?;
    print_json(aidesk_device::LocalDeviceInfo { key_path, endpoint_id: device_identity.endpoint_id() })
}

/// 列出当前账号的设备。
async fn execute_list(runtime_client: &RuntimeClient) -> Result<()> {
    print_json(runtime_client.list_devices().await?)
}

/// 用本机身份获取设备码，保留 CLI 的 JSON 对象格式。
async fn execute_get_code(runtime_client: &RuntimeClient) -> Result<()> {
    print_json(serde_json::json!({"device_code":runtime_client.get_device_code().await?}))
}

/// 将本机绑定到当前账号。
async fn execute_bind(runtime_client: &RuntimeClient) -> Result<()> {
    print_json(runtime_client.bind_device().await?)
}

/// 按设备码查询设备和端点信息。
async fn execute_show(runtime_client: &RuntimeClient, device_code: &str) -> Result<()> {
    print_json(runtime_client.device(device_code).await?)
}

/// 更新当前账号下的设备名称。
async fn execute_rename(runtime_client: &RuntimeClient, device_code: &str, name: &str) -> Result<()> {
    print_json(runtime_client.rename_device(device_code, name).await?)
}

/// 解除设备与账号的绑定，成功时不输出内容。
async fn execute_unbind(runtime_client: &RuntimeClient, device_code: &str) -> Result<()> {
    runtime_client.unbind_device(device_code).await
}

/// 立即上报一次签名心跳，后台心跳仍由 Host 调度。
async fn execute_heartbeat(runtime_client: &RuntimeClient) -> Result<()> {
    print_json(runtime_client.heartbeat().await?)
}
