use crate::{
    device_service::Devices,
    runtime::{ApiError, api::device::validate_code},
};
use serde_json::Value;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RequestTarget {
    Local,
    Remote { endpoint_id: String },
}

/// 两种入口共用相同的校验顺序。缺省表示本机，显式 null 或无设备码的端点约束均非法。
pub(crate) async fn resolve_request_target(
    device_manager: &Devices,
    device_code: Option<&Value>,
    expected_endpoint_id: Option<&Value>,
) -> Result<RequestTarget, ApiError> {
    let invalid = || ApiError::new("invalid_params", "Invalid target device parameters");
    let Some(device_code) = device_code else {
        return if expected_endpoint_id.is_none() {
            Ok(RequestTarget::Local)
        } else {
            Err(invalid())
        };
    };
    let device_code = device_code.as_str().ok_or_else(invalid)?;
    validate_code(device_code)?;
    let expected = expected_endpoint_id
        .map(|value| value.as_str().ok_or_else(invalid))
        .transpose()?;

    // 每次都从当前账号目录重新解析。预期端点只用于核对身份，不能作为拨号地址。
    let endpoint_id = device_manager
        .resolve_endpoint(device_code.to_owned())
        .await?;
    if expected.is_some_and(|expected| expected != endpoint_id) {
        return Err(ApiError::new("conflict", "Device identity changed"));
    }
    if endpoint_id == device_manager.identity().endpoint_id {
        return Err(invalid());
    }
    Ok(RequestTarget::Remote { endpoint_id })
}
