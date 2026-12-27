//! The same typed request is used for local dispatch and remote forwarding.
use super::ApiError;
use crate::project_service::ProjectService;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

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
    pub(crate) async fn execute(self, projects: &Arc<ProjectService>) -> Result<Value, ApiError> {
        let projects = projects.clone();
        let span = tracing::Span::current();
        tokio::task::spawn_blocking(move || span.in_scope(|| self.apply(&projects)))
            .await
            .map_err(|_| {
                ApiError::new(
                    "project_store_error",
                    "Cannot read or write the project index",
                )
            })?
    }
    fn apply(self, service: &ProjectService) -> Result<Value, ApiError> {
        use Operation::*;
        Ok(match self {
            Open { path } => json!(service.open(path)?),
            List {} => json!(service.list()?),
            Get { project_id } => json!(service.get(project_id)?),
            Rename { project_id, name } => json!(service.rename(project_id, name)?),
            Remove { project_id } => {
                service.remove(project_id)?;
                Value::Null
            }
            CreateSession { project_id, title } => {
                json!(service.create_session(project_id, title)?)
            }
            ListSessions { project_id } => json!(service.list_sessions(project_id)?),
            GetSession {
                project_id,
                session_id,
            } => json!(service.get_session(project_id, session_id)?),
            RenameSession {
                project_id,
                session_id,
                title,
            } => json!(service.rename_session(project_id, session_id, title)?),
            RemoveSession {
                project_id,
                session_id,
            } => {
                service.remove_session(project_id, session_id)?;
                Value::Null
            }
        })
    }
}
