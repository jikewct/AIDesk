use super::ApiError;
impl From<aidesk_storage::StorageError> for ApiError {
    fn from(e: aidesk_storage::StorageError) -> Self {
        Self::new(e.code, e.message)
    }
}

impl From<crate::permission_service::PermissionError> for ApiError {
    fn from(_: crate::permission_service::PermissionError) -> Self {
        Self::new("forbidden", "Operation is not permitted")
    }
}
