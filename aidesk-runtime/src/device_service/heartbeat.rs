//! One presence worker per owning Host; attached lobbies only read its state.
use super::Devices;
use serde::Serialize;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{sync::watch, task::JoinHandle};

const PERIOD: Duration = Duration::from_secs(30);
const RETRY: Duration = Duration::from_secs(5);
const MAX_RETRY: Duration = Duration::from_secs(60);

#[derive(Clone, Serialize, serde::Deserialize)]
pub struct Status {
    pub state: String,
    pub device_code: Option<String>,
    /// Unix seconds of the last successful automatic heartbeat, not an online flag.
    pub last_success_at: Option<u64>,
    pub error: Option<String>,
}

impl Default for Status {
    fn default() -> Self {
        Self { state: "stopped".into(), device_code: None, last_success_at: None, error: None }
    }
}

pub(crate) struct Heartbeat(Mutex<Option<(watch::Sender<bool>, JoinHandle<()>)>>);

impl Heartbeat {
    /// 启动心跳循环，立即上报一次，后续根据上报结果选择正常间隔或退避重试。
    pub(crate) fn start_background_task(device_manager: Arc<Devices>) -> Self {
        Self::start_background_task_with_intervals(device_manager, PERIOD, RETRY)
    }

    pub(super) fn start_background_task_with_intervals(device_manager: Arc<Devices>, period: Duration, retry: Duration) -> Self {
        device_manager.set_heartbeat_status(Status { state: "starting".into(), ..Default::default() });
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let heartbeat_task = tokio::spawn(async move {
            let mut backoff = retry;
            while !*shutdown_rx.borrow() {
                let result = device_manager.heartbeat_tick().await;
                let previous = device_manager.heartbeat_status();
                let mut status = Status {
                    last_success_at: previous.last_success_at,
                    // The service updates the device code under its own lock.
                    ..Default::default()
                };
                let delay = match result {
                    Ok(_) => {
                        status.state = "online".into();
                        status.last_success_at = SystemTime::now().duration_since(UNIX_EPOCH).ok().map(|time| time.as_secs());
                        backoff = retry;
                        period
                    }
                    Err(error) => {
                        status.error = Some(error.code.into());
                        match error.code {
                            "busy" => {
                                status.state = "busy".into();
                                retry
                            }
                            "network_error" | "rate_limited" | "server_error" => {
                                status.state = "retrying".into();
                                let delay = backoff;
                                backoff = (backoff * 2).min(MAX_RETRY);
                                delay
                            }
                            _ => {
                                status.state = "error".into();
                                backoff = retry;
                                period
                            }
                        }
                    }
                };
                if previous.state != status.state || previous.error != status.error {
                    if let Some(code) = &status.error {
                        tracing::warn!(state=%status.state, error_code=%code, retry_secs=delay.as_secs(), "device.heartbeat");
                    } else {
                        tracing::info!(state=%status.state, "device.heartbeat");
                        // 首次报到或断线恢复后重新核验账号目录。
                        device_manager.peers_changed.notify_one();
                    }
                }
                device_manager.set_heartbeat_status(status);
                if *shutdown_rx.borrow() {
                    break;
                }
                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    _ = tokio::time::sleep(delay) => {},
                }
            }
            let mut status = device_manager.heartbeat_status();
            status.state = "stopped".into();
            status.device_code = None;
            device_manager.set_heartbeat_status(status);
        });
        Self(Mutex::new(Some((shutdown_tx, heartbeat_task))))
    }

    /// 网络失败由心跳循环退避重试。只有任务本身退出才视为 Host 故障。
    pub(crate) fn is_finished(&self) -> bool {
        self.0.lock().unwrap().as_ref().is_none_or(|(_, task)| task.is_finished())
    }

    pub(crate) async fn stop(&self) -> Result<(), tokio::task::JoinError> {
        let worker = self.0.lock().unwrap().take();
        if let Some((shutdown_tx, heartbeat_task)) = worker {
            let _ = shutdown_tx.send(true);
            heartbeat_task.await?;
        }
        Ok(())
    }
}

impl Drop for Heartbeat {
    fn drop(&mut self) {
        if let Some((shutdown_tx, _)) = self.0.lock().unwrap().take() {
            let _ = shutdown_tx.send(true);
        }
    }
}
