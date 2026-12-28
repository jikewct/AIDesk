use super::remote::RemoteContext;
use aidesk_rc::{ExecOptions, ShellKind};
use anyhow::{Result, ensure};
use clap::Args;
use std::path::PathBuf;

#[derive(Args)]
pub(crate) struct ExecArgs {
    device_code: String,
    #[arg(long)]
    cwd: Option<String>,
    #[arg(long, default_value = "default")]
    shell: String,
    /// Read the script from stdin.
    #[arg(long, conflicts_with = "file")]
    stdin: bool,
    /// Read the script from a UTF-8 file.
    #[arg(short = 'f', long)]
    file: Option<PathBuf>,
    /// Remote timeout in seconds; 0 means unlimited.
    #[arg(long, default_value_t = 120)]
    timeout: u64,
    #[arg(long)]
    detach: bool,
    #[arg(long)]
    admin: bool,
    /// Output limit per stream; 0 means unlimited.
    #[arg(long, default_value_t = 0)]
    max_output: usize,
    #[arg(long)]
    json: bool,
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    command: Vec<String>,
}

impl ExecArgs {
    /// 解析远端 shell 并检查脚本来源。文件和标准输入交给 rc 读取，保留命令行尾部参数。
    fn parse(self) -> Result<(String, String, ExecOptions)> {
        let shell = ShellKind::parse(&self.shell)?;
        let command = self.command.join(" ");
        ensure!(self.stdin || self.file.is_some() || !command.trim().is_empty(), "provide a command, or pass a script via --stdin / --file");
        Ok((
            self.device_code,
            command,
            ExecOptions {
                cwd: self.cwd,
                shell,
                stdin_script: self.stdin,
                script_file: self.file,
                timeout_secs: self.timeout,
                detach: self.detach,
                admin: self.admin,
                max_output: self.max_output,
                json: self.json,
            },
        ))
    }
}

/// exec 先校验脚本来源和 shell 参数，再将命令交给目标端点。
pub(super) fn execute_remote_command(context: RemoteContext<'_>, args: ExecArgs) -> Result<i32> {
    let (code, command, options) = args.parse()?;
    let (runtime_client, remote_device) = context.resolve(&code)?;
    runtime_client.exec(&remote_device.endpoint_id, &command, options)
}

/// shell 在原终端中接管标准输入输出，保留远端退出码。
pub(super) fn execute_shell(context: RemoteContext<'_>, code: &str) -> Result<i32> {
    let (runtime_client, remote_device) = context.resolve(code)?;
    runtime_client.shell(&remote_device.endpoint_id)
}
