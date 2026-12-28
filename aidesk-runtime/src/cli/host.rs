//! Host 进程启动、退出和运行状态查询。
use super::{Cli, config, print_json};
use crate::config::{HostArgs, RuntimeConfig, SessionBackend};
use aidesk_device::{DeviceService, FileSessionStore, KeyringSessionStore, SessionStore};
use aidesk_runtime::{Host, RuntimeClient};
use anyhow::Result;
use std::{path::PathBuf, sync::Arc};
use tokio::runtime::Runtime;

/// 解析启动配置，交给当前构建选择主线程和事件循环的运行方式。
pub(super) fn execute_start(runtime: Runtime, cli: &Cli, matches: &clap::ArgMatches, args: &HostArgs) -> Result<()> {
    let config = config::load_startup_config(cli, matches, args)?;
    run_host_for_platform(move || runtime.block_on(run_runtime_host_process(config)))
}

/// 桌面构建由 rc 初始化进程环境和主线程事件循环，无桌面构建直接执行。
fn run_host_for_platform(run: impl FnOnce() -> Result<()> + Send + 'static) -> Result<()> {
    #[cfg(feature = "desktop")]
    {
        aidesk_rc::host_process(run)
    }

    #[cfg(not(feature = "desktop"))]
    {
        run()
    }
}

/// status 读取节点、账号和心跳快照。
pub(super) async fn execute_runtime_status(client: &RuntimeClient) -> Result<()> {
    print_json(client.status().await?)
}

/// host-status 查询 Host 版本、支持的方法和心跳诊断。
pub(super) async fn execute_host_status(client: &RuntimeClient) -> Result<()> {
    print_json(client.info().await?)
}

/// 初始化日志、凭据存储和设备服务，装配 Host 后等待任一退出信号。
async fn run_runtime_host_process(config: RuntimeConfig) -> Result<()> {
    let snapshot = config.local_snapshot();
    let summary = config.log_snapshot(&snapshot);
    let console = crate::config::compact(&summary);
    let _guard = crate::logging::init(&config.dir.value, config.stderr.value, &config.filter.value, summary);
    tracing::info!(version = env!("CARGO_PKG_VERSION"), ai_protocol = 2, pid = std::process::id(), "host.starting");
    tracing::info!(name: "config.loaded", "{console}");
    if !config.stderr.value && _guard.is_some() {
        eprintln!("{console}");
    }
    let mut stage = "identity";
    let result = async {
        let store: Arc<dyn SessionStore> = match config.session_store.value {
            SessionBackend::File => Arc::new(FileSessionStore::new(&config.dir.value)),
            SessionBackend::Keyring => Arc::new(KeyringSessionStore),
        };
        let service = DeviceService::with_data_dir(config.client.value, store, config.dir.value).await?;
        stage = "shutdown_signal";
        let shutdown = host_shutdown_signal()?;
        stage = "node";
        // host 命令在此进入监听器装配流程，具体接收循环和处理函数见 Host::start_configured。
        // 返回后才向父进程报告就绪。下面的 select! 只等待退出信号，连接由后台任务接收。
        let host = Host::start_configured(
            service,
            &config.allow,
            &config.allow_projects,
            &config.allow_ai,
            Some(config.relay.value),
            config.agent,
            Some(snapshot),
        )
        .await?;
        let managed = config.managed.value;
        stage = "running";
        let (parent, closed) = tokio::sync::oneshot::channel();
        if managed {
            // 用独立线程监听父进程的输入管道，避免阻塞读取拖住 Tokio 退出。
            std::thread::spawn(move || {
                let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
                let _ = parent.send(());
            });
            use std::io::Write;
            let _ = writeln!(std::io::stdout(), "@host-ready");
        } else {
            eprintln!("AIDesk host ready: {} (Ctrl-C to stop)", host.endpoint_id());
        }
        // 系统信号、托管父进程关闭输入和本机停止请求共用同一套清理流程。
        let result = tokio::select! {
            result = shutdown => result,
            _ = closed, if managed => Ok(()),
            _ = host.stop_requested() => Ok(()),
        };
        host.stop().await;
        result
    }
    .await;
    if result.is_err() {
        tracing::error!(stage, "host.failed");
    } else {
        tracing::info!("host.stopped");
    }
    result
}

/// 没有 IPC 描述文件时直接成功，否则通知对应 Host 并等待身份可重新使用。
pub(super) async fn execute_stop(data_dir: Option<PathBuf>) -> Result<()> {
    let dir = aidesk_device::resolve_data_dir(data_dir.as_deref())?;
    let descriptor = dir.join("node-ipc.json");
    if !descriptor.try_exists()? {
        return Ok(());
    }
    let client = RuntimeClient::connect_to_local_host(Some(&dir)).await?;
    client.request_stop().await?;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    // IPC 先关闭，节点稍后才释放身份锁。两者都完成后才能立即重启。
    let lock = dir.join("device.key.online");
    while descriptor.try_exists()? || node_locked(&lock)? {
        anyhow::ensure!(tokio::time::Instant::now() < deadline, "Host shutdown timed out");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    Ok(())
}

/// 通过尝试加锁判断节点是否仍在运行，遗留的锁文件本身不能说明占用状态。
fn node_locked(path: &std::path::Path) -> Result<bool> {
    let file = match std::fs::OpenOptions::new().write(true).open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        #[cfg(windows)]
        Err(e) if e.raw_os_error() == Some(32) => return Ok(true), // sharing violation
        Err(e) => return Err(e.into()),
    };
    match file.try_lock() {
        Ok(()) => Ok(false),
        Err(std::fs::TryLockError::WouldBlock) => Ok(true),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

fn host_shutdown_signal() -> Result<impl std::future::Future<Output = Result<()>>> {
    #[cfg(unix)]
    {
        let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
        Ok(async move {
            tokio::select! { _ = interrupt.recv() => {}, _ = terminate.recv() => {} }
            Ok(())
        })
    }
    #[cfg(not(unix))]
    {
        Ok(async { Ok(tokio::signal::ctrl_c().await?) })
    }
}
