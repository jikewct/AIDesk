use super::{PermissionRequest, PermissionService, Subject};

impl PermissionService {
    pub(super) fn allows(&self, request: &PermissionRequest<'_>) -> bool {
        // All actions and resources currently share the same account boundary.
        match request.subject {
            Subject::Local => true,
            Subject::Remote(peer) => request.permission != super::Permission::AiAccountManage && (self.is_account_peer)(peer),
        }
    }
}
