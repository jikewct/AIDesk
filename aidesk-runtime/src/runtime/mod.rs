pub(crate) mod api;
pub(crate) mod client;
mod error;
mod host;
pub(crate) use crate::ServiceError as ApiError;
mod routing;
mod sessions;
pub(crate) mod transport;
pub use host::Host;

use crate::{device_service::Devices, permission_service::PermissionService};
use std::sync::Arc;

/// 通过弱引用查询当前账号的设备成员，设备服务释放后拒绝远端访问。
pub(crate) fn initialize_permission_service(devices: &Arc<Devices>) -> Arc<PermissionService> {
    let devices = Arc::downgrade(devices);
    Arc::new(PermissionService::new(move |peer| {
        devices
            .upgrade()
            .is_some_and(|devices| devices.is_account_peer(peer))
    }))
}
