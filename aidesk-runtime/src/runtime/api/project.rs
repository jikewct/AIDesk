//! 本地执行和远端转发共用同一套项目与会话操作类型。
use super::{ApiError, RuntimeApi};
use crate::permission_service::{Permission, PermissionRequest, Resource, Subject};
use crate::project_service::ProjectService;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Deserialize, Serialize)]
#[serde(tag = "method", content = "params", deny_unknown_fields)]
pub(crate) enum Operation {
    #[serde(rename = "project.open")]
    Open { path: String },
    #[serde(rename = "project.list")]
    List {},
    #[serde(rename = "project.get")]
    Get { project_id: String },
    #[serde(rename = "project.rename")]
    Rename { project_id: String, name: String },
    #[serde(rename = "project.remove")]
    Remove { project_id: String },
    #[serde(rename = "project.session.create")]
    CreateSession {
        project_id: String,
        title: Option<String>,
    },
    #[serde(rename = "project.session.list")]
    ListSessions { project_id: String },
    #[serde(rename = "project.session.get")]
    GetSession {
        project_id: String,
        session_id: String,
    },
    #[serde(rename = "project.session.rename")]
    RenameSession {
        project_id: String,
        session_id: String,
        title: String,
    },
    #[serde(rename = "project.session.remove")]
    RemoveSession {
        project_id: String,
        session_id: String,
    },
}

impl Operation {
    /// 本地与远端请求在此汇合。按操作确定权限和资源，授权通过后再进入阻塞线程访问存储。
    pub(crate) async fn authorize_and_execute_project_operation(
        self,
        runtime_api: &RuntimeApi,
        subject: Subject<'_>,
    ) -> Result<Value, ApiError> {
        use Operation::*;
        let (action, resource) = match &self {
            Open { path } => (Permission::ProjectCreate, Resource::File(path.as_ref())),
            List {} => (Permission::ProjectRead, Resource::Global),
            Get { project_id } => (Permission::ProjectRead, Resource::Project(project_id)),
            Rename { project_id, .. } => (Permission::ProjectUpdate, Resource::Project(project_id)),
            Remove { project_id } => (Permission::ProjectDelete, Resource::Project(project_id)),
            CreateSession { project_id, .. } => {
                (Permission::SessionCreate, Resource::Project(project_id))
            }
            ListSessions { project_id } => (Permission::SessionRead, Resource::Project(project_id)),
            GetSession { session_id, .. } => {
                (Permission::SessionRead, Resource::Session(session_id))
            }
            RenameSession { session_id, .. } => {
                (Permission::SessionUpdate, Resource::Session(session_id))
            }
            RemoveSession { session_id, .. } => {
                (Permission::SessionDelete, Resource::Session(session_id))
            }
        };
        runtime_api.permission_service
            .require(PermissionRequest::new(&subject, action).resource(resource))?;
        let project_service = runtime_api.project_service.clone();
        let span = tracing::Span::current();
        tokio::task::spawn_blocking(move || {
            span.in_scope(|| self.execute_project_storage_operation(&project_service))
        })
        .await
        .map_err(|_| {
            ApiError::new(
                "project_store_error",
                "Cannot read or write the project index",
            )
        })?
    }
    /// 调用目标设备的项目服务，删除成功时按协议返回空值。
    fn execute_project_storage_operation(
        self,
        project_service: &ProjectService,
    ) -> Result<Value, ApiError> {
        use Operation::*;
        Ok(match self {
            Open { path } => json!(project_service.open(path)?),
            List {} => json!(project_service.list()?),
            Get { project_id } => json!(project_service.get(project_id)?),
            Rename { project_id, name } => json!(project_service.rename(project_id, name)?),
            Remove { project_id } => {
                project_service.remove(project_id)?;
                Value::Null
            }
            CreateSession { project_id, title } => {
                json!(project_service.create_session(project_id, title)?)
            }
            ListSessions { project_id } => json!(project_service.list_sessions(project_id)?),
            GetSession {
                project_id,
                session_id,
            } => json!(project_service.get_session(project_id, session_id)?),
            RenameSession {
                project_id,
                session_id,
                title,
            } => json!(project_service.rename_session(project_id, session_id, title)?),
            RemoveSession {
                project_id,
                session_id,
            } => {
                project_service.remove_session(project_id, session_id)?;
                Value::Null
            }
        })
    }
}
