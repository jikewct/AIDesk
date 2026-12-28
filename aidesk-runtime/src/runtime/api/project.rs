//! 本地执行和远端转发共用同一套项目与会话操作类型。
use super::{ApiError, RuntimeApi};
use crate::permission_service::{PermissionRequest, Resource, Subject};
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
        // 远端调用不会经过本机 JSON 分发，必须根据已反序列化的操作重新确定方法和资源。
        let (method, resource) = self.method_and_resource();
        let action = super::methods::ipc_permission(method)
            .ok_or_else(|| ApiError::new("method_not_found", "Unknown project method"))?;
        runtime_api
            .permission_service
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

    fn method_and_resource(&self) -> (&'static str, Resource<'_>) {
        use Operation::*;
        match self {
            Open { path } => ("project.open", Resource::File(path.as_ref())),
            List {} => ("project.list", Resource::Global),
            Get { project_id } => ("project.get", Resource::Project(project_id)),
            Rename { project_id, .. } => ("project.rename", Resource::Project(project_id)),
            Remove { project_id } => ("project.remove", Resource::Project(project_id)),
            CreateSession { project_id, .. } => {
                ("project.session.create", Resource::Project(project_id))
            }
            ListSessions { project_id } => ("project.session.list", Resource::Project(project_id)),
            GetSession { session_id, .. } => ("project.session.get", Resource::Session(session_id)),
            RenameSession { session_id, .. } => {
                ("project.session.rename", Resource::Session(session_id))
            }
            RemoveSession { session_id, .. } => {
                ("project.session.remove", Resource::Session(session_id))
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::api::methods::IPC_METHODS;

    #[test]
    fn project_wire_methods_match_the_authorized_operations() {
        // 覆盖每个公布的项目方法，防止序列化名称和执行端权限查询使用不同的键。
        for &method in IPC_METHODS
            .iter()
            .filter(|name| name.starts_with("project."))
        {
            let params = match method {
                "project.open" => json!({"path":"/demo"}),
                "project.list" => json!({}),
                "project.rename" => json!({"project_id":"p","name":"demo"}),
                "project.get"
                | "project.remove"
                | "project.session.create"
                | "project.session.list" => json!({"project_id":"p"}),
                "project.session.get" | "project.session.remove" => {
                    json!({"project_id":"p","session_id":"s"})
                }
                "project.session.rename" => {
                    json!({"project_id":"p","session_id":"s","title":"demo"})
                }
                _ => panic!("missing project method fixture: {method}"),
            };
            let operation: Operation =
                serde_json::from_value(json!({"method":method,"params":params})).unwrap();
            assert_eq!(operation.method_and_resource().0, method);
        }
    }
}
