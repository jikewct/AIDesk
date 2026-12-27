mod storage;
pub mod transcript;
use aidesk_types::{AiConfig, SessionContext};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, StorageError>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub last_opened_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct AiSession {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub updated_at: u64,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
}

#[derive(Debug)]
pub struct StorageError {
    pub code: &'static str,
    pub message: &'static str,
}
impl StorageError {
    fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }
}
fn storage_error() -> StorageError {
    StorageError::new(
        "project_store_error",
        "Cannot read or write the project index",
    )
}
fn missing() -> StorageError {
    StorageError::new("not_found", "Project or AI session not found")
}
fn unavailable() -> StorageError {
    StorageError::new("path_unavailable", "Project directory is unavailable")
}
fn invalid() -> StorageError {
    StorageError::new("invalid_params", "Invalid project parameters")
}
fn id() -> Result<String> {
    let mut buf = [0; 16];
    getrandom::fill(&mut buf).map_err(|_| storage_error())?;
    let bytes = u128::from_be_bytes(buf);
    Ok(format!("{bytes:032x}"))
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn directory(path: &str) -> Result<String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(invalid());
    }
    let real = fs::canonicalize(path).map_err(|_| unavailable())?;
    fs::read_dir(&real).map_err(|_| unavailable())?;
    real.into_os_string()
        .into_string()
        .map_err(|_| unavailable())
}

fn project(row: &Row<'_>) -> rusqlite::Result<Project> {
    Ok(Project {
        id: row.get(0)?,
        name: row.get(1)?,
        path: row.get(2)?,
        last_opened_at: row.get(3)?,
    })
}
fn session(row: &Row<'_>) -> rusqlite::Result<AiSession> {
    Ok(AiSession {
        id: row.get(0)?,
        project_id: row.get(1)?,
        title: row.get(2)?,
        updated_at: row.get(3)?,
        model: row.get(4)?,
        reasoning_effort: row.get(5)?,
    })
}

fn get_project(db: &Connection, id: &str) -> Result<Project> {
    db.query_row(
        "SELECT id,name,path,last_opened_at FROM projects WHERE id=? AND hidden=0",
        [id],
        project,
    )
    .optional()?
    .ok_or_else(missing)
}

pub struct ProjectStore {
    path: PathBuf,
    db: Mutex<Option<Connection>>,
}
impl ProjectStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            db: Mutex::new(None),
        }
    }
    fn with_db<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut state = self.db.lock().map_err(|_| storage_error())?;
        if state.is_none() {
            *state = Some(storage::connect(&self.path)?);
        }
        f(state.as_mut().ok_or_else(storage_error)?)
    }
    pub fn open(&self, path: String) -> Result<Project> {
        let path = directory(&path)?;
        self.with_db(|db| {
            let name = Path::new(&path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&path);
            // Preserve the display name and ID on reopen. Order also breaks ties within a second.
            let item = db.query_row(
                "INSERT INTO projects(id,name,path,last_opened_at,open_order)
                 VALUES(?,?,?,?,(SELECT coalesce(max(open_order),0)+1 FROM projects))
                 ON CONFLICT(path) DO UPDATE SET hidden=0,
                     last_opened_at=excluded.last_opened_at,open_order=excluded.open_order
                 RETURNING id,name,path,last_opened_at",
                params![id()?, name, path, now()],
                project,
            )?;
            Ok(item)
        })
    }
    pub fn list(&self) -> Result<Vec<Project>> {
        self.with_db(|db| {
            let mut stmt = db.prepare(
                "SELECT id,name,path,last_opened_at FROM projects
                 WHERE hidden=0 ORDER BY open_order DESC",
            )?;
            Ok(stmt
                .query_map([], project)?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
    pub fn get(&self, project_id: String) -> Result<Project> {
        self.with_db(|db| get_project(db, &project_id))
    }
    pub fn rename(&self, project_id: String, name: String) -> Result<Project> {
        self.with_db(|db| {
            let item = db
                .query_row(
                    "UPDATE projects SET name=? WHERE id=? AND hidden=0
                 RETURNING id,name,path,last_opened_at",
                    params![name, project_id],
                    project,
                )
                .optional()?
                .ok_or_else(missing)?;
            Ok(item)
        })
    }
    pub fn remove(&self, project_id: String) -> Result<()> {
        self.with_db(|db| {
            if db.execute(
                "UPDATE projects SET hidden=1 WHERE id=? AND hidden=0",
                [project_id],
            )? == 0
            {
                return Err(missing());
            }
            Ok(())
        })
    }
    pub fn create_session(&self, project_id: String, title: String) -> Result<AiSession> {
        self.with_db(|db| {
            let p = get_project(db, &project_id)?;
            if directory(&p.path)? != p.path {
                return Err(unavailable());
            }
            let item = AiSession {
                id: id()?,
                project_id,
                title,
                updated_at: now(),
                model: None,
                reasoning_effort: None,
            };
            let tx = db.transaction()?;
            tx.execute(
                "INSERT INTO ai_sessions(id,project_id,title,updated_at,activity_order)
                 VALUES(?1,?2,?3,?4,(SELECT coalesce(max(activity_order),0)+1
                                     FROM ai_sessions WHERE project_id=?2))",
                params![item.id, item.project_id, item.title, item.updated_at],
            )?;
            let transcript = storage::create_transcript(&p.path, &item.id)?;
            if let Err(e) = tx.commit() {
                // This file was just created exclusively and has never been handed to a writer.
                let _ = fs::remove_file(transcript);
                return Err(e.into());
            }
            Ok(item)
        })
    }
    pub fn list_sessions(&self, project_id: String) -> Result<Vec<AiSession>> {
        self.with_db(|db| {
            get_project(db, &project_id)?;
            let mut stmt = db.prepare(
                "SELECT id,project_id,title,updated_at,model,reasoning_effort FROM ai_sessions
                 WHERE project_id=? AND hidden=0 ORDER BY activity_order DESC",
            )?;
            Ok(stmt
                .query_map([project_id], session)?
                .collect::<rusqlite::Result<Vec<_>>>()?)
        })
    }
    pub fn get_session(&self, project_id: String, session_id: String) -> Result<AiSession> {
        self.with_db(|db| {
            get_project(db, &project_id)?;
            let item = db
                .query_row(
                    "SELECT id,project_id,title,updated_at,model,reasoning_effort FROM ai_sessions
                 WHERE project_id=? AND id=? AND hidden=0",
                    params![project_id, session_id],
                    session,
                )
                .optional()?
                .ok_or_else(missing)?;
            Ok(item)
        })
    }
    pub fn rename_session(
        &self,
        project_id: String,
        session_id: String,
        title: String,
    ) -> Result<AiSession> {
        self.with_db(|db| {
            get_project(db, &project_id)?;
            let item = db.query_row(
                "UPDATE ai_sessions SET title=?1,updated_at=?2,
                 activity_order=(SELECT coalesce(max(activity_order),0)+1
                                 FROM ai_sessions WHERE project_id=?3)
                 WHERE project_id=?3 AND id=?4 AND hidden=0 RETURNING id,project_id,title,updated_at,model,reasoning_effort",
                params![title, now(), project_id, session_id],
                session,
            ).optional()?.ok_or_else(missing)?;
            Ok(item)
        })
    }
    pub fn remove_session(&self, project_id: String, session_id: String) -> Result<()> {
        self.with_db(|db| {
            get_project(db, &project_id)?;
            if db.execute(
                "UPDATE ai_sessions SET hidden=1 WHERE project_id=? AND id=? AND hidden=0",
                params![project_id, session_id],
            )? == 0
            {
                return Err(missing());
            }
            Ok(())
        })
    }
    pub fn context(&self, p: &str, s: &str) -> Result<SessionContext> {
        let ctx =
            self.with_db(|db| {
                db.query_row(
                "SELECT p.path,s.provider,s.resume_id,s.model,s.reasoning_effort FROM ai_sessions s
                 JOIN projects p ON p.id=s.project_id
                 WHERE p.id=? AND s.id=? AND p.hidden=0 AND s.hidden=0",
                params![p, s],
                |r| {
                    Ok(SessionContext {
                        root: r.get(0)?,
                        provider: r.get(1)?,
                        resume: r.get(2)?, model:r.get(3)?, reasoning_effort:r.get(4)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(missing)
            })?;
        if directory(&ctx.root)? != ctx.root {
            return Err(unavailable());
        }
        Ok(ctx)
    }

    pub fn configure_session(&self, p: &str, s: &str, config: &AiConfig) -> Result<()> {
        self.with_db(|db| {
            get_project(db, p)?;
            if db.execute(
                "UPDATE ai_sessions SET model=?,reasoning_effort=? WHERE project_id=? AND id=? AND hidden=0",
                params![config.model, config.reasoning_effort, p, s],
            )? != 1 {
                return Err(missing());
            }
            Ok(())
        })
    }

    pub fn claim_provider(&self, p: &str, s: &str, provider: &str) -> Result<()> {
        self.with_db(|db| {
            get_project(db, p)?;
            if db.execute(
                "UPDATE ai_sessions SET provider=?1 WHERE project_id=?2 AND id=?3
                AND hidden=0 AND (provider IS NULL OR provider=?1)",
                params![provider, p, s],
            )? != 1
            {
                return Err(missing());
            }
            Ok(())
        })
    }
    pub fn touch_session(&self, s: &str) -> Result<()> {
        self.with_db(|db| {
            db.execute(
                "UPDATE ai_sessions SET updated_at=?1,
                activity_order=(SELECT coalesce(max(activity_order),0)+1 FROM ai_sessions
                    WHERE project_id=(SELECT project_id FROM ai_sessions WHERE id=?2))
                WHERE id=?2",
                params![now(), s],
            )?;
            Ok(())
        })
    }

    pub fn bind(&self, session: &str, resume: &str) -> Result<()> {
        self.with_db(|db| {
            if db.execute(
                "UPDATE ai_sessions SET resume_id=?1 WHERE id=?2
                AND (resume_id IS NULL OR resume_id=?1)",
                params![resume, session],
            )? != 1
            {
                return Err(StorageError::new(
                    "resume_unavailable",
                    "Native session identity changed",
                ));
            }
            Ok(())
        })
    }
}
