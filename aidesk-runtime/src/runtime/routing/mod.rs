//! 统一解析项目和 AI 的目标设备。转发协议和响应处理由各入口负责。
mod project;
mod target;

pub(super) use project::handle_remote_project_request;
pub(super) use target::{RequestTarget, resolve_request_target};
