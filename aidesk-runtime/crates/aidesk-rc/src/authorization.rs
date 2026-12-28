//! Translate authenticated rc operations without depending on the Runtime.
use aidesk_types::Permission;
use remote_control::{AccessPolicy, PeerAccess};
use std::sync::Arc;

pub type AuthorizeFn = Arc<dyn Fn(&str, Permission) -> bool + Send + Sync>;

pub(super) fn adapt(authorize: AuthorizeFn) -> AccessPolicy {
    Arc::new(move |peer, action| {
        let permission = match action {
            PeerAccess::DesktopView => Permission::DesktopView,
            PeerAccess::Desktop => Permission::DesktopControl,
            PeerAccess::Shell => Permission::TerminalOpen,
            PeerAccess::Command => Permission::CommandExecute,
            PeerAccess::FileRead => Permission::FileRead,
            PeerAccess::FileWrite => Permission::FileWrite,
            PeerAccess::Admin => Permission::RuntimeManage,
        };
        authorize(&peer.to_string(), permission)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_each_action_and_propagates_the_decision_for_the_authenticated_peer() {
        let peer = rc_ident::SecretKey::generate().public();
        let other = rc_ident::SecretKey::generate().public();
        for (action, expected) in [
            (PeerAccess::DesktopView, Permission::DesktopView),
            (PeerAccess::Desktop, Permission::DesktopControl),
            (PeerAccess::Shell, Permission::TerminalOpen),
            (PeerAccess::Command, Permission::CommandExecute),
            (PeerAccess::FileRead, Permission::FileRead),
            (PeerAccess::FileWrite, Permission::FileWrite),
            (PeerAccess::Admin, Permission::RuntimeManage),
        ] {
            let policy = adapt(Arc::new(move |id, permission| {
                assert_eq!(permission, expected);
                id == peer.to_string()
            }));
            assert!(policy(&peer, action));
            assert!(!policy(&other, action));
        }
    }
}
