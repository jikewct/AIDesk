use super::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

#[test]
fn every_action_uses_live_membership_without_a_grant_cache() {
    use Permission::*;
    let bound = Arc::new(AtomicBool::new(false));
    let state = bound.clone();
    let service =
        PermissionService::new(move |peer| peer == "member" && state.load(Ordering::SeqCst));
    for action in [
        DeviceRead,
        DeviceManage,
        DesktopView,
        DesktopControl,
        TerminalOpen,
        CommandExecute,
        FileRead,
        FileWrite,
        FileDelete,
        ProjectRead,
        ProjectCreate,
        ProjectUpdate,
        ProjectDelete,
        SessionRead,
        SessionCreate,
        SessionUpdate,
        SessionDelete,
        AiAccountRead,
        AiHistory,
        AiExecute,
        AiCancel,
        AiUseLocalIdentity,
        RuntimeRead,
        RuntimeManage,
        PermissionManage,
    ] {
        for resource in [
            Resource::Global,
            Resource::Project("p"),
            Resource::Session("s"),
            Resource::File(Path::new("f")),
        ] {
            for member in [false, true, false] {
                bound.store(member, Ordering::SeqCst);
                for (subject, allowed) in [
                    (Subject::Local, true),
                    (Subject::Remote("member"), member),
                    (Subject::Remote("other"), false),
                ] {
                    let request = || PermissionRequest::new(&subject, action).resource(resource);
                    assert_eq!(service.check(request()), allowed, "{action:?}");
                    assert_eq!(
                        service.require(request()),
                        if allowed {
                            Ok(())
                        } else {
                            Err(PermissionError::Forbidden)
                        }
                    );
                }
            }
        }
    }
}
#[test]
fn provider_account_management_is_local_even_for_a_trusted_peer() {
    let service = PermissionService::new(|_| true);
    assert!(service.check(PermissionRequest::new(&Subject::Local, Permission::AiAccountManage)));
    assert!(!service.check(PermissionRequest::new(&Subject::Remote("trusted"), Permission::AiAccountManage)));
    assert!(service.check(PermissionRequest::new(&Subject::Remote("trusted"), Permission::AiAccountRead)));
}
