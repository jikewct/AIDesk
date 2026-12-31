//! 每个源节点独立保存任务，控制端身份只取自已认证的连接。
use crate::ServiceError;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Options {
    pub excludes: Vec<String>,
    pub max_bytes: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Upload {
    pub task_id: Uuid,
    pub source_path: String,
    pub target_path: String,
    pub target_code: String,
    pub target_endpoint: String,
    pub options: Options,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransferStatus {
    pub task_id: Uuid,
    pub state: String,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub total_files: Option<u64>,
    pub total_bytes: Option<u64>,
    pub transferred_bytes: u64,
    pub completed_files: u64,
    pub current_file: Option<String>,
    pub connection: String,
    pub error: Option<String>,
}

struct Task {
    upload: Upload,
    status: TransferStatus,
    cancel: CancellationToken,
    finished: Option<Instant>,
    remaining: u64,
}

#[derive(Default)]
pub(crate) struct FileTransferService {
    tasks: Mutex<HashMap<(String, Uuid), Arc<Mutex<Task>>>>,
    workers: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    shutdown: CancellationToken,
}

pub(crate) type Progress = Box<dyn FnMut(Option<(String, u64)>, u64, &'static str) + Send>;
impl FileTransferService {
    pub fn start_transfer<F: Future<Output = anyhow::Result<Option<(u64, u64)>>> + Send + 'static>(
        &self,
        owner: &str,
        upload: Upload,
        exclude: fn(&str, &str, &[String]) -> bool,
        run: impl FnOnce(CancellationToken, Progress) -> F + Send + 'static,
    ) -> Result<TransferStatus, ServiceError> {
        let mut tasks = self.tasks.lock().unwrap();
        tasks.retain(|_, task| task.lock().unwrap().finished.is_none_or(|at| at.elapsed() < Duration::from_secs(3600)));
        let key = (owner.to_owned(), upload.task_id);
        if let Some(existing) = tasks.get(&key) {
            let task = existing.lock().unwrap();
            return if task.upload == upload { Ok(task.status.clone()) } else { Err(ServiceError::new("conflict", "Transfer ID already used")) };
        }
        let mut workers = self.workers.lock().unwrap();
        workers.retain(|worker| !worker.is_finished());
        if self.shutdown.is_cancelled() || workers.len() >= 8 || tasks.len() >= 4096 {
            return Err(ServiceError::new("busy", "Transfer queue full"));
        }
        let status = TransferStatus {
            task_id: upload.task_id,
            state: "queued".into(),
            started_at: now_ms(),
            finished_at: None,
            total_files: None,
            total_bytes: None,
            transferred_bytes: 0,
            completed_files: 0,
            current_file: None,
            connection: "unknown".into(),
            error: None,
        };
        let cancel = self.shutdown.child_token();
        let source = upload.clone();
        let task = Arc::new(Mutex::new(Task { upload, status: status.clone(), cancel: cancel.clone(), finished: None, remaining: 0 }));
        tasks.insert(key, task.clone());
        // 每个任务独立占用一条数据流，取消后等待传输层退出再发布终态。
        workers.push(tokio::spawn(async move {
            let progress_task = task.clone();
            let progress = Box::new(move |file: Option<(String, u64)>, bytes: u64, connection: &'static str| {
                let mut task = progress_task.lock().unwrap();
                if task.cancel.is_cancelled() {
                    return;
                }
                task.status.state = "transferring".into();
                task.status.connection = connection.into();
                if let Some((name, size)) = file {
                    task.status.current_file = Some(name);
                    task.remaining = size;
                }
                task.remaining = task.remaining.saturating_sub(bytes);
                if task.remaining == 0 {
                    task.status.completed_files += 1;
                }
                task.status.transferred_bytes += bytes;
            });
            let result = async {
                let scan_cancel = cancel.clone();
                {
                    let mut task = task.lock().unwrap();
                    if !cancel.is_cancelled() {
                        task.status.state = "preparing".into();
                    }
                }
                let (files, bytes) = tokio::task::spawn_blocking(move || measure_source(&source, exclude, &scan_cancel)).await??;
                {
                    let mut task = task.lock().unwrap();
                    if cancel.is_cancelled() {
                        return Ok(None);
                    }
                    task.status.total_files = Some(files);
                    task.status.total_bytes = Some(bytes);
                    task.status.state = "connecting".into();
                }
                let result = run(cancel.clone(), progress).await?;
                if let Some(actual) = result {
                    anyhow::ensure!(actual == (files, bytes), "传输期间源文件数量或大小发生变化");
                }
                Ok::<_, anyhow::Error>(result)
            }
            .await;
            let mut task = task.lock().unwrap();
            task.status.state = match result {
                _ if cancel.is_cancelled() => "cancelled",
                Ok(Some((files, bytes))) => {
                    task.status.completed_files = files;
                    task.status.transferred_bytes = bytes;
                    "completed"
                }
                Ok(None) => "cancelled",
                Err(error) => {
                    task.status.error = Some(error.to_string().chars().take(1024).collect());
                    "failed"
                }
            }
            .into();
            task.status.finished_at = Some(now_ms());
            task.finished = Some(Instant::now());
        }));
        Ok(status)
    }

    pub fn transfer_status(&self, owner: &str, id: Uuid, cancel: bool) -> Result<TransferStatus, ServiceError> {
        let tasks = self.tasks.lock().unwrap();
        let mut task = tasks.get(&(owner.to_owned(), id)).ok_or_else(|| ServiceError::new("not_found", "Transfer not found"))?.lock().unwrap();
        if cancel && task.finished.is_none() {
            task.cancel.cancel();
            task.status.state = "cancelling".into();
        }
        Ok(task.status.clone())
    }

    pub async fn shutdown(&self) {
        self.shutdown.cancel();
        let workers = std::mem::take(&mut *self.workers.lock().unwrap());
        for worker in workers {
            let _ = worker.await;
        }
    }
}
impl Drop for FileTransferService {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

// 统计与发送共用排除规则。提前拒绝特殊文件，避免读命名管道或在目标已有写入后才发现超限。
fn measure_source(upload: &Upload, exclude: fn(&str, &str, &[String]) -> bool, cancel: &CancellationToken) -> anyhow::Result<(u64, u64)> {
    use anyhow::ensure;
    let root = std::path::PathBuf::from(&upload.source_path);
    let name = root.file_name().and_then(|name| name.to_str()).ok_or_else(|| anyhow::anyhow!("无效源文件名"))?.to_owned();
    let mut pending = vec![(root, name, 0)];
    let (mut files, mut bytes) = (0u64, 0u64);
    while let Some((path, relative, depth)) = pending.pop() {
        ensure!(!cancel.is_cancelled(), "传输已取消");
        ensure!(depth <= 64, "目录超过 64 层");
        let info = std::fs::symlink_metadata(&path)?;
        if info.is_dir() {
            for child in std::fs::read_dir(path)? {
                ensure!(!cancel.is_cancelled(), "传输已取消");
                let child = child?;
                let name = child.file_name().into_string().map_err(|_| anyhow::anyhow!("无效文件名"))?;
                let rel = format!("{relative}/{name}");
                if !exclude(&rel, &name, &upload.options.excludes) {
                    pending.push((child.path(), rel, depth + 1));
                }
            }
        } else {
            ensure!(info.is_file(), "不支持复制链接或特殊文件");
            files += 1;
            bytes = bytes.checked_add(info.len()).ok_or_else(|| anyhow::anyhow!("源文件过大"))?;
            ensure!(upload.options.max_bytes == 0 || bytes <= upload.options.max_bytes, "传输超过大小限制");
        }
    }
    Ok((files, bytes))
}
