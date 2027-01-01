//! 方法清单和授权映射共用声明。只登记业务动作，调用身份及资源由执行端提供。
use crate::permission_service::Permission;

// 同时生成握手公布的方法名和权限查询，新增方法必须明确声明权限。
macro_rules! declare_methods {
    ($names:ident, $lookup:ident, { $($name:literal => $permission:ident),+ $(,)? }) => {
        pub(crate) const $names: &[&str] = &[$($name),+];

        pub(crate) fn $lookup(method: &str) -> Option<Permission> {
            match method {
                $($name => Some(Permission::$permission),)+
                _ => None,
            }
        }
    };
}

declare_methods!(IPC_METHODS, ipc_permission, {
    "ai.connect" => AiHistory,
    "file.transfer.start" => FileWrite,
    "file.transfer.get" => FileRead,
    "file.transfer.cancel" => FileWrite,
    "project.open" => ProjectCreate,
    "project.list" => ProjectRead,
    "project.get" => ProjectRead,
    "project.rename" => ProjectUpdate,
    "project.remove" => ProjectDelete,
    "project.session.create" => SessionCreate,
    "project.session.list" => SessionRead,
    "project.session.get" => SessionRead,
    "project.session.rename" => SessionUpdate,
    "project.session.remove" => SessionDelete,
    "runtime.info" => RuntimeRead,
    "runtime.config" => RuntimeRead,
    "runtime.status" => RuntimeRead,
    "runtime.stop" => RuntimeManage,
    "device.identity" => DeviceRead,
    "auth.register" => DeviceManage,
    "auth.login" => DeviceManage,
    "auth.logout" => DeviceManage,
    "auth.restore" => DeviceManage,
    "auth.me" => DeviceRead,
    "device.code" => DeviceRead,
    "device.bind" => DeviceManage,
    "device.list" => DeviceRead,
    "device.directory" => DeviceRead,
    "device.get" => DeviceRead,
    "device.rename" => DeviceManage,
    "device.unbind" => DeviceManage,
    "device.heartbeat" => DeviceManage,
    "device.heartbeat.status" => DeviceRead,
});

declare_methods!(AI_METHODS, ai_permission, {
    "ai.account.list" => AiAccountRead,
    "ai.account.get" => AiAccountRead,
    "ai.account.usage.get" => AiAccountRead,
    "ai.account.default.set" => AiAccountManage,
    "ai.account.login.start" => AiAccountManage,
    "ai.account.login.get" => AiAccountManage,
    "ai.account.login.cancel" => AiAccountManage,
    "ai.account.login.confirm" => AiAccountManage,
    "ai.account.rename" => AiAccountManage,
    "ai.account.logout" => AiAccountManage,
    "ai.account.remove" => AiAccountManage,
    "ai.provider.list" => AiHistory,
    "ai.provider.get" => AiHistory,
    "ai.usage.get" => AiHistory,
    "ai.model.list" => AiHistory,
    "ai.model.get" => AiHistory,
    "ai.session.create" => SessionCreate,
    "ai.session.get" => SessionRead,
    "ai.session.list" => SessionRead,
    "ai.session.update" => SessionUpdate,
    "ai.session.remove" => SessionDelete,
    "ai.session.history" => AiHistory,
    "ai.session.outline" => AiHistory,
    "ai.session.item.get" => AiHistory,
    "ai.session.send" => AiExecute,
    "ai.session.cancel" => AiCancel,
    "ai.session.subscribe" => AiHistory,
    "ai.session.unsubscribe" => AiHistory,
});

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn methods_are_unique_and_scoped_to_their_transport() {
        let mut seen = HashSet::new();
        for &method in IPC_METHODS {
            assert!(seen.insert(method), "{method}");
            assert!(ipc_permission(method).is_some());
            assert_eq!(ai_permission(method), None);
        }
        for &method in AI_METHODS {
            assert!(seen.insert(method), "{method}");
            assert!(ai_permission(method).is_some());
            assert_eq!(ipc_permission(method), None);
        }
        for method in [
            "",
            "device.unknown",
            "project.unknown",
            "ai.session.unknown",
        ] {
            assert_eq!(ipc_permission(method), None);
            assert_eq!(ai_permission(method), None);
        }
    }

    #[test]
    fn management_and_execution_never_use_read_permissions() {
        use Permission::*;
        for (method, permission) in [
            ("runtime.stop", RuntimeManage),
            ("auth.login", DeviceManage),
            ("device.unbind", DeviceManage),
            ("project.open", ProjectCreate),
            ("project.remove", ProjectDelete),
            ("project.session.rename", SessionUpdate),
            ("project.session.remove", SessionDelete),
        ] {
            assert_eq!(ipc_permission(method), Some(permission), "{method}");
        }
        for (method, permission) in [
            ("ai.session.create", SessionCreate),
            ("ai.session.update", SessionUpdate),
            ("ai.session.remove", SessionDelete),
            ("ai.session.send", AiExecute),
            ("ai.session.cancel", AiCancel),
        ] {
            assert_eq!(ai_permission(method), Some(permission), "{method}");
        }
    }
}
