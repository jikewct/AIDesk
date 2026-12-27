use super::ApiError;
impl From<aidesk_storage::StorageError> for ApiError {
    fn from(e: aidesk_storage::StorageError) -> Self {
        Self::new(e.code, e.message)
    }
}
