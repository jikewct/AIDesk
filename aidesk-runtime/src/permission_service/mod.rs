//! Business authorization. The authenticated transport supplies the subject.
//! Membership is queried on every check and never cached here.
mod policy;
#[cfg(test)]
mod tests;

use std::path::Path;

pub(crate) use aidesk_types::Permission;

pub(crate) enum Subject<'a> {
    Local,
    Remote(&'a str),
}
impl<'a> Subject<'a> {
    pub fn from_peer(peer: Option<&'a str>) -> Self {
        peer.map_or(Self::Local, Self::Remote)
    }
}

#[allow(dead_code)] // Resource scoping is reserved for per-resource policies.
#[derive(Clone, Copy)]
pub(crate) enum Resource<'a> {
    Global,
    Project(&'a str),
    Session(&'a str),
    File(&'a Path),
}

pub(crate) struct PermissionRequest<'a> {
    subject: &'a Subject<'a>,
    permission: Permission,
    resource: Resource<'a>,
}
impl<'a> PermissionRequest<'a> {
    pub fn new(subject: &'a Subject<'a>, permission: Permission) -> Self {
        Self {
            subject,
            permission,
            resource: Resource::Global,
        }
    }
    pub fn resource(mut self, resource: Resource<'a>) -> Self {
        self.resource = resource;
        self
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PermissionError {
    Forbidden,
}

pub(crate) struct PermissionService {
    is_account_peer: Box<dyn Fn(&str) -> bool + Send + Sync>,
}

impl PermissionService {
    pub fn new(query: impl Fn(&str) -> bool + Send + Sync + 'static) -> Self {
        Self {
            is_account_peer: Box::new(query),
        }
    }

    pub fn check(&self, request: PermissionRequest<'_>) -> bool {
        let allowed = self.allows(&request);
        if !allowed {
            tracing::warn!(permission = ?request.permission, error_code = "forbidden", "permission.denied");
        }
        allowed
    }

    pub fn require(&self, request: PermissionRequest<'_>) -> Result<(), PermissionError> {
        self.check(request)
            .then_some(())
            .ok_or(PermissionError::Forbidden)
    }
}
