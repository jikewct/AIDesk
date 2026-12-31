//! 只有完整目录能新增授权。核验中断时保留原连接，停止接受新业务。
use super::{Devices, PeerSync};
use crate::ServiceError;
use aidesk_device::Device;
use std::collections::HashMap;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(super) struct AccountPeers {
    local_code: Option<String>,
    // 仅记录曾核验通过且尚未撤权的端点。移除即撤权。
    members: HashMap<String, Member>,
}

struct Member {
    code: String,
    windows: bool,
    verified: bool,
    revoked: CancellationToken,
}

impl Devices {
    // 高频进度查询只使用当前已核验的完整目录，避免每秒请求账号服务器。
    pub(crate) fn verified_endpoint(&self, code: &str) -> Option<String> {
        self.account_peers.read().unwrap().members.iter()
            .find(|(_, member)| member.verified && member.code == code)
            .map(|(endpoint, _)| endpoint.clone())
    }

    pub(crate) fn verified_windows_platform(&self, endpoint: &str) -> Option<bool> {
        self.account_peers.read().unwrap().members.get(endpoint).filter(|m| m.verified).map(|m| m.windows)
    }

    pub(crate) fn is_account_peer(&self, peer: &str) -> bool {
        self.account_peers.read().unwrap().members.get(peer).is_some_and(|m| m.verified)
    }

    /// 握手时绑定本次授权，撤权后即使重新登录也不能复活旧订阅。
    pub(crate) fn account_revocation(&self, peer: &str) -> Option<CancellationToken> {
        self.account_peers.read().unwrap().members.get(peer).filter(|m| m.verified).map(|m| m.revoked.clone())
    }

    pub(crate) fn set_peer_sync(&self, sync: Option<PeerSync>) {
        let mut current = self.peer_sync.write().unwrap();
        if let Some(previous) = current.take() {
            let _ = previous(&[]);
        }
        *current = sync;
    }

    pub(super) fn pause_admission(&self) {
        for member in self.account_peers.write().unwrap().members.values_mut() {
            member.verified = false;
        }
    }

    pub(super) fn pause_device_admission(&self, endpoint: &str) {
        if endpoint == self.identity.endpoint_id {
            self.pause_admission();
        } else if let Some(member) = self.account_peers.write().unwrap().members.get_mut(endpoint) {
            member.verified = false;
        }
    }

    pub(super) fn revoke_account_peers(&self, code: Option<&str>) -> Result<(), ServiceError> {
        self.update_peers(|state| {
            let all = code.is_none() || code == state.local_code.as_deref();
            state.members.retain(|_, member| {
                let remove = all || Some(member.code.as_str()) == code;
                if remove {
                    member.revoked.cancel();
                }
                !remove
            });
            if all {
                state.local_code = None;
            }
        })
    }

    pub(super) fn sync_directory_peers(&self, devices: &[Device]) -> Result<(), ServiceError> {
        let Some(local) = devices.iter().find(|d| d.endpoint_id == self.identity.endpoint_id) else {
            return self.revoke_account_peers(None);
        };
        if local.extends.account_logged_in == Some(false) {
            return self.revoke_account_peers(None);
        }
        self.update_peers(|state| {
            state.local_code = Some(local.device_code.clone());
            let mut previous = std::mem::take(&mut state.members);
            for device in devices {
                if device.endpoint_id == local.endpoint_id || device.extends.account_logged_in == Some(false) {
                    continue;
                }
                let verified = local.account_online() && device.account_online();
                let mut member = match previous.remove(&device.endpoint_id) {
                    Some(member) => member,
                    None if verified => Member {
                        code: device.device_code.clone(),
                        windows: device.platform.eq_ignore_ascii_case("windows"),
                        verified,
                        revoked: CancellationToken::new(),
                    },
                    None => continue,
                };
                member.code.clone_from(&device.device_code);
                member.windows = device.platform.eq_ignore_ascii_case("windows");
                member.verified = verified;
                state.members.insert(device.endpoint_id.clone(), member);
            }
            // 完整目录中已消失或明确退出的对端才需要清理。
            for member in previous.into_values() {
                member.revoked.cancel();
            }
        })
    }

    fn update_peers(&self, update: impl FnOnce(&mut AccountPeers)) -> Result<(), ServiceError> {
        let peers = {
            let mut state = self.account_peers.write().unwrap();
            update(&mut state);
            state.members.keys().cloned().collect::<Vec<_>>()
        };
        // 释放成员锁后再通知节点，避免与节点内的准入回调互锁。
        if let Some(sync) = self.peer_sync.read().unwrap().as_ref()
            && sync(&peers).is_err()
        {
            self.pause_admission();
            return Err(ServiceError::new("identity_error", "Cannot update account peer discovery"));
        }
        Ok(())
    }
}
