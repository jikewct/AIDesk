use super::remote::RemoteContext;
use aidesk_rc::CopyOptions;
use anyhow::{Result, bail};
use clap::Args;

#[derive(Args)]
pub(crate) struct CopyArgs {
    /// Exclude file names or globs (repeatable).
    #[arg(long)]
    exclude: Vec<String>,
    /// Maximum bytes in MiB; 0 means unlimited.
    #[arg(long, default_value_t = 0)]
    max_size: u64,
    #[arg(long)]
    admin: bool,
    from: String,
    to: String,
}

impl CopyArgs {
    /// 要求恰有一端为设备码加路径。排除单字符前缀，避免把 Windows 盘符当成设备码。
    fn remote(&self) -> Result<(&str, &str, bool)> {
        fn remote_side(path: &str) -> Option<(&str, &str)> {
            path.split_once(':').filter(|(remote_device, _)| remote_device.chars().count() > 1)
        }
        match (remote_side(&self.from), remote_side(&self.to)) {
            (None, Some((remote_device, path))) => Ok((remote_device, path, true)),
            (Some((remote_device, path)), None) => Ok((remote_device, path, false)),
            (Some(_), Some(_)) => {
                bail!("both sides are remote paths; copy requires one local path")
            }
            (None, None) => bail!("one side must be device_code:path"),
        }
    }
}

/// cp 只替换远端设备码，保留路径和方向，将 MiB 上限换算为字节。
pub(super) fn execute_copy(context: RemoteContext<'_>, args: CopyArgs) -> Result<i32> {
    let (code, path, upload) = args.remote()?;
    let (runtime_client, remote_device) = context.resolve(code)?;
    let remote = format!("{}:{path}", remote_device.endpoint_id);
    let options = CopyOptions { excludes: args.exclude, max_bytes: args.max_size.saturating_mul(1024 * 1024), admin: args.admin };
    if upload {
        runtime_client.copy(&args.from, &remote, options)?;
    } else {
        runtime_client.copy(&remote, &args.to, options)?;
    }
    Ok(0)
}
