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

/// 单字符前缀保留给 Windows 盘符。
fn remote_side(path: &str) -> Option<(&str, &str)> {
    path.split_once(':').filter(|(code, _)| code.chars().count() > 1)
}

async fn execute_remote_copy(client: aidesk_runtime::RuntimeClient, source: (&str, &str), target: (&str, &str), options: CopyOptions) -> Result<i32> {
    anyhow::ensure!(!options.admin, "remote-to-remote copy does not support --admin");
    let id = uuid::Uuid::new_v4();
    let mut status = match client
        .start_transfer(
            id,
            source.0,
            source.1,
            target.0,
            target.1,
            aidesk_runtime::TransferOptions { excludes: options.excludes, max_bytes: options.max_bytes },
        )
        .await
    {
        Ok(status) => status,
        Err(error) => client.get_transfer(source.0, id).await.map_err(|_| error)?,
    };
    let mut last_bytes = 0;
    loop {
        if status.transferred_bytes != last_bytes && status.state == "transferring" {
            eprintln!("{} / {} bytes ({})", status.transferred_bytes, status.total_bytes.unwrap_or_default(), status.connection);
            last_bytes = status.transferred_bytes;
        }
        match status.state.as_str() {
            "completed" => {
                eprintln!("{} files, {} bytes", status.completed_files, status.transferred_bytes);
                return Ok(0);
            }
            "failed" => bail!("{}", status.error.unwrap_or_default()),
            "cancelled" => bail!("copy cancelled"),
            _ => {}
        }
        status = tokio::select! {
            _ = tokio::signal::ctrl_c() => client.cancel_transfer(source.0, id).await?,
            _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => client.get_transfer(source.0, id).await?,
        };
    }
}

/// 两个远端只下发任务，单远端保留原有命令行上传下载行为。
pub(super) fn execute_copy(context: RemoteContext<'_>, args: CopyArgs) -> Result<i32> {
    let options = CopyOptions { excludes: args.exclude, max_bytes: args.max_size.saturating_mul(1024 * 1024), admin: args.admin };
    let (code, path, upload) = match (remote_side(&args.from), remote_side(&args.to)) {
        (Some(source), Some(target)) => {
            anyhow::ensure!(source.0 != target.0, "remote copy requires different devices");
            for code in [source.0, target.0] {
                anyhow::ensure!(code.len() == 10 && code.bytes().all(|b| b.is_ascii_digit()), "device code must contain exactly 10 digits");
            }
            return context.runtime.block_on(async {
                let client = aidesk_runtime::RuntimeClient::connect_to_local_host(context.data_dir).await?;
                execute_remote_copy(client, source, target, options).await
            });
        }
        (Some((code, path)), None) => (code, path, false),
        (None, Some((code, path))) => (code, path, true),
        _ => bail!("one side must be device_code:path"),
    };
    let (runtime_client, remote_device) = context.resolve(code)?;
    let remote = format!("{}:{path}", remote_device.endpoint_id);
    if upload {
        runtime_client.copy(&args.from, &remote, options)?;
    } else {
        runtime_client.copy(&remote, &args.to, options)?;
    }
    Ok(0)
}
