mod common;
use aidesk_runtime::{Host, HostStartupOptions, RuntimeClient};
use anyhow::{Result, ensure};
use std::fs;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ipc_start_failure_releases_node_and_duplicate_host_keeps_descriptor() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let start = || async {
        Host::start_runtime_host(
            common::service(dir.path()).await?,
            HostStartupOptions::load_defaults()?,
        )
        .await
    };
    let descriptor = dir.path().join("node-ipc.json");
    fs::create_dir(&descriptor)?;
    ensure!(start().await.is_err());
    fs::remove_dir(&descriptor)?;
    let host = start().await?;
    let before = fs::read(&descriptor)?;
    let checks = async {
        ensure!(start().await.is_err());
        ensure!(fs::read(&descriptor)? == before);
        let client = RuntimeClient::connect_to_local_host(Some(dir.path())).await?;
        ensure!(client.info().await?.endpoint_id == host.endpoint_id());
        drop(client);
        ensure!(
            RuntimeClient::connect_to_local_host(Some(dir.path()))
                .await?
                .info()
                .await?
                .heartbeat
                .state
                != "stopped"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    host.shutdown_runtime_host().await;
    checks?;
    ensure!(!descriptor.exists());
    let restarted = start().await?;
    restarted.shutdown_runtime_host().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn named_startup_options_expose_snapshot_and_preserve_legacy_grant_checks() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data_dir = dir.path();
    let grants = ["unsupported".to_owned()];
    let service = || common::service(data_dir);
    ensure!(
        Host::start_with_projects(service().await?, &[], &grants)
            .await
            .is_err()
    );
    ensure!(
        Host::start_with_ai(service().await?, &[], &[], &grants)
            .await
            .is_err()
    );
    ensure!(Host::start(service().await?, &grants).await.is_err());
    ensure!(!data_dir.join("node-ipc.json").exists());

    let snapshot = serde_json::json!({"test":"startup"});
    let host = Host::start_runtime_host(
        service().await?,
        HostStartupOptions {
            startup_config: Some(snapshot.clone()),
            ..HostStartupOptions::load_defaults()?
        },
    )
    .await?;
    let client = RuntimeClient::connect_using_device_key_path(data_dir.join("device.key"))?;
    ensure!(client.config().await? == snapshot);
    client.request_stop().await?;
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        host.wait_for_shutdown_request(),
    )
    .await?;
    host.shutdown_runtime_host().await;
    ensure!(!data_dir.join("node-ipc.json").exists());
    Ok(())
}
