//! 解析项目、AI 和文件任务的目标设备。转发协议和响应处理由各入口负责。
mod project;
mod transfer;
mod target;

pub(super) use project::handle_remote_project_request;
pub(super) use target::{RequestTarget, resolve_request_target};
