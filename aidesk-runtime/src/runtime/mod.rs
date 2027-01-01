//! Host 装配服务，client 封装调用，transport 处理连接，api 校验并分派业务请求。
//! routing 负责目标解析和项目跨设备转发，sessions 将项目占用规则适配给 AI 服务。

pub(crate) mod api;
pub(crate) mod client;
mod error;
mod host;
pub(crate) use crate::ServiceError as ApiError;
mod accounts;
mod routing;
mod sessions;
pub(crate) mod transport;
pub use host::{Host, HostStartupOptions};

use crate::{device_service::Devices, permission_service::PermissionService};
use std::sync::Arc;

/// 通过弱引用查询当前账号的设备成员，设备服务释放后拒绝远端访问。
pub(crate) fn initialize_permission_service(device_manager: &Arc<Devices>) -> Arc<PermissionService> {
    let weak_device_manager = Arc::downgrade(device_manager);
    Arc::new(PermissionService::new(move |peer| {
        weak_device_manager
            .upgrade()
            .is_some_and(|device_manager| device_manager.is_account_peer(peer))
    }))
}
