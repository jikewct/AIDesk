mod common;
use aidesk_runtime::{Host, HostStartupOptions, RuntimeClient};
use anyhow::{Result, ensure};
use std::fs;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ipc_start_failure_releases_node_and_duplicate_host_keeps_descriptor() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let start = || async { Host::start_runtime_host(common::service(dir.path()).await?, HostStartupOptions::load_defaults()?).await };
    let descriptor = dir.path().join("node-ipc.json");
    fs::create_dir(&descriptor)?;
    let error = start().await.err().expect("publishing over a directory must fail");
    ensure!(error.to_string().contains("start AIDesk local IPC"));
    fs::remove_dir(&descriptor)?;
    let host = start().await?;
    let before = fs::read(&descriptor)?;
    let checks = async {
        ensure!(start().await.is_err());
        ensure!(fs::read(&descriptor)? == before);
        let client = RuntimeClient::connect_to_local_host(Some(dir.path())).await?;
        ensure!(client.get_host_info().await?.endpoint_id == host.endpoint_id());
        drop(client);
        ensure!(RuntimeClient::connect_to_local_host(Some(dir.path())).await?.get_host_info().await?.heartbeat.state != "stopped");
        Ok::<_, anyhow::Error>(())
    }
    .await;
    host.shutdown_runtime_host().await?;
    checks?;
    ensure!(!descriptor.exists());
    let restarted = start().await?;
    restarted.shutdown_runtime_host().await?;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn startup_options_expose_snapshot_and_stop_on_request() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data_dir = dir.path();
    let snapshot = serde_json::json!({"test":"startup"});
    let host = Host::start_runtime_host(
        common::service(data_dir).await?,
        HostStartupOptions { startup_config: Some(snapshot.clone()), ..HostStartupOptions::load_defaults()? },
    )
    .await?;
    let client = RuntimeClient::connect_using_device_key_path(data_dir.join("device.key"))?;
    ensure!(client.get_host_info().await?.heartbeat.device_code.as_deref() == Some("0123456789"));
    ensure!(client.config().await? == snapshot);
    client.request_stop().await?;
    tokio::time::timeout(std::time::Duration::from_secs(5), host.wait_for_shutdown_or_failure()).await??;
    host.shutdown_runtime_host().await?;
    ensure!(!data_dir.join("node-ipc.json").exists());
    Ok(())
}

/// 关闭父进程读取端，保留 stdin 写端。Host 必须因就绪通知失败退出并释放身份锁。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn broken_ready_pipe_rolls_back_managed_host() -> Result<()> {
    use std::process::Stdio;
    let dir = tempfile::tempdir()?;
    let device_service = common::service(dir.path()).await?;
    let (reader, writer) = std::io::pipe()?;
    drop(reader);
    let mut host_process = tokio::process::Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
        .arg("--data-dir")
        .arg(dir.path())
        .args(["host", "--managed", "--no-proxy", "--server", device_service.server_origin()])
        .stdin(Stdio::piped())
        .stdout(writer)
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let _parent_pipe = host_process.stdin.take().unwrap();
    let output = tokio::time::timeout(std::time::Duration::from_secs(15), host_process.wait_with_output()).await??;
    let stderr = String::from_utf8_lossy(&output.stderr);
    ensure!(!output.status.success() && stderr.contains("report Host readiness"), "{stderr}");
    ensure!(!dir.path().join("node-ipc.json").exists());
    let restarted = Host::start_runtime_host(device_service, HostStartupOptions::load_defaults()?).await?;
    restarted.shutdown_runtime_host().await
}

#[tokio::test]
async fn unavailable_device_registration_prevents_managed_host_readiness() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_aidesk-runtime"))
        .arg("--data-dir")
        .arg(dir.path())
        .args(["host", "--managed", "--no-proxy", "--server", "http://127.0.0.1:9"])
        .kill_on_drop(true)
        .output()
        .await?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    ensure!(!output.status.success() && stderr.contains("device_code"), "{stderr}");
    ensure!(!String::from_utf8_lossy(&output.stdout).contains("@host-ready"));
    ensure!(!dir.path().join("node-ipc.json").exists());
    Ok(())
}
