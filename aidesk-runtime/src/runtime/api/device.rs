//! 将已通过本机鉴权的账号和设备请求转换为业务操作。
use super::ApiError;
use crate::device_service::Operation;
use aidesk_device::Error;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;

impl From<Error> for ApiError {
    fn from(error: Error) -> Self {
        // Do not echo server bodies, error codes, credentials or submitted input.
        match error {
            Error::InvalidInput(message) => Self::new("invalid_params", message),
            Error::DeviceNotRegistered => Self::new("not_found", "Local device is not registered"),
            Error::NotAuthenticated => Self::new("not_authenticated", "Login is required"),
            Error::AlreadyAuthenticated => {
                Self::new("already_authenticated", "Log out before switching accounts")
            }
            Error::Storage(aidesk_device::StorageError::InvalidData) => Self::new(
                "credential_store_error",
                "Invalid stored session. Log out to remove the local session before signing in again",
            ),
            Error::Storage(_) => Self::new(
                "credential_store_error",
                "Cannot access the credential store",
            ),
            Error::Identity(_) => Self::new(
                "identity_error",
                "Cannot use the local device identity or challenge",
            ),
            Error::Transport(_) => Self::new("network_error", "Account server request failed"),
            Error::Protocol(_) => Self::new("protocol_error", "Unexpected account server response"),
            Error::Configuration(_) => Self::new(
                "configuration_error",
                "Invalid account client configuration",
            ),
            Error::Api { status, .. } => {
                let (code, message) = match status {
                    400 => (
                        "invalid_params",
                        "Account server rejected the request parameters",
                    ),
                    401 => (
                        "not_authenticated",
                        "Session is invalid or credentials were rejected",
                    ),
                    403 => ("forbidden", "Operation is not permitted"),
                    404 => ("not_found", "Requested resource was not found"),
                    409 => ("conflict", "Operation conflicts with existing state"),
                    429 => ("rate_limited", "Account server rate limit exceeded"),
                    _ => ("server_error", "Account server rejected the request"),
                };
                Self {
                    code,
                    message,
                    status: Some(status),
                }
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

pub(super) fn validate_empty(value: Value) -> Result<(), ApiError> {
    params::<Empty>(value).map(|_| ())
}

fn params<T: DeserializeOwned>(value: Value) -> std::result::Result<T, ApiError> {
    serde_json::from_value(value)
        .map_err(|_| ApiError::new("invalid_params", "Invalid or unexpected method parameters"))
}

pub(crate) fn validate_code(code: &str) -> std::result::Result<(), ApiError> {
    if code.len() != 10 || !code.bytes().all(|c| c.is_ascii_digit()) {
        return Err(ApiError::new(
            "invalid_params",
            "device_code must be a string of exactly 10 digits",
        ));
    }
    Ok(())
}

impl Operation {
    /// 按方法解析账号凭据、设备码或空参数，校验通过后才进入设备服务。
    pub(super) fn parse(method: &str, value: Value) -> std::result::Result<Self, ApiError> {
        let op = match method {
            "device.identity" => {
                let _: Empty = params(value)?;
                Self::Identity
            }
            "auth.register" => Self::Register(params(value)?),
            "auth.login" => Self::Login(params(value)?),
            "auth.logout" => {
                let _: Empty = params(value)?;
                Self::Logout
            }
            "auth.restore" => {
                let _: Empty = params(value)?;
                Self::Restore
            }
            "auth.me" => {
                let _: Empty = params(value)?;
                Self::Me
            }
            "device.bind" => {
                let _: Empty = params(value)?;
                Self::BindDevice
            }
            "device.code" => {
                let _: Empty = params(value)?;
                Self::DeviceCode
            }
            "device.list" => {
                let _: Empty = params(value)?;
                Self::List
            }
            "device.directory" => {
                let _: Empty = params(value)?;
                Self::Directory
            }
            "device.get" => Self::Get(params(value)?),
            "device.rename" => Self::Rename(params(value)?),
            "device.unbind" => Self::Unbind(params(value)?),
            "device.heartbeat" => {
                let _: Empty = params(value)?;
                Self::Heartbeat
            }
            "device.heartbeat.status" => {
                let _: Empty = params(value)?;
                Self::HeartbeatStatus
            }
            _ => {
                return Err(ApiError::new(
                    "method_not_found",
                    "Unknown Runtime API method",
                ));
            }
        };
        match &op {
            Self::Get(p) | Self::Unbind(p) => validate_code(&p.device_code)?,
            Self::Rename(p) => validate_code(&p.device_code)?,
            _ => {}
        }
        Ok(op)
    }
}
