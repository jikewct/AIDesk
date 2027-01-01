mod accounts;
pub mod history;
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

pub struct SessionSummary {
    pub session: AiSession,
    pub provider: Option<String>,
    pub created: Option<u64>,
    pub seq: u64,
    pub last: serde_json::Value,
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
    StorageError::new("project_store_error", "Cannot read or write the project index")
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
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}
// 只传递错误类型，实际路径由桌面端从当前项目读取。
fn directory_error(error: std::io::Error) -> StorageError {
    use std::io::ErrorKind;
    match error.kind() {
        ErrorKind::NotFound => StorageError::new("project_dir_missing", "Project directory not found"),
        ErrorKind::NotADirectory => StorageError::new("project_not_directory", "Project path is not a directory"),
        ErrorKind::PermissionDenied => StorageError::new("project_access_denied", "Project directory access denied"),
        _ => unavailable(),
    }
}

fn directory(path: &str) -> Result<String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return Err(invalid());
    }
    let real = fs::canonicalize(path).map_err(directory_error)?;
    fs::read_dir(&real).map_err(directory_error)?;
    real.into_os_string().into_string().map_err(|_| unavailable())
}

fn project(row: &Row<'_>) -> rusqlite::Result<Project> {
    Ok(Project { id: row.get(0)?, name: row.get(1)?, path: row.get(2)?, last_opened_at: row.get(3)? })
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
    db.query_row("SELECT id,name,path,last_opened_at FROM projects WHERE id=? AND hidden=0", [id], project).optional()?.ok_or_else(missing)
}

pub struct ProjectStore {
    path: PathBuf,
    db: Mutex<Option<Connection>>,
}
impl ProjectStore {
    pub fn new(path: PathBuf) -> Self {
        Self { path, db: Mutex::new(None) }
    }
    fn with_db<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let started = std::time::Instant::now();
        let result = (|| {
            let mut state = self.db.lock().map_err(|_| storage_error())?;
            if state.is_none() {
                *state = Some(storage::connect(&self.path)?);
            }
            f(state.as_mut().ok_or_else(storage_error)?)
        })();
        let duration_ms = started.elapsed().as_millis() as u64;
        if let Err(error) = &result {
            tracing::warn!(error_code = error.code, duration_ms, "storage.operation_failed");
        } else if duration_ms >= 250 {
            tracing::warn!(duration_ms, "storage.slow_operation");
        }
        result
    }
    pub fn open(&self, path: String) -> Result<Project> {
        let path = directory(&path)?;
        self.with_db(|db| {
            let name = Path::new(&path).file_name().and_then(|n| n.to_str()).unwrap_or(&path);
            // Preserve the display name and ID on reopen. Order also breaks ties within a second.
            let item = db.query_row(
                "INSERT INTO projects(id,name,path,last_opened_at,open_order)
                 VALUES(?,?,?,?,(SELECT coalesce(max(open_order),0)+1 FROM projects))
                 ON CONFLICT(path) DO UPDATE SET hidden=0,
                     last_opened_at=excluded.last_opened_at,open_order=excluded.open_order
                 RETURNING id,name,path,last_opened_at",
                params![id(), name, path, now()],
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
            Ok(stmt.query_map([], project)?.collect::<rusqlite::Result<Vec<_>>>()?)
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
            if db.execute("UPDATE projects SET hidden=1 WHERE id=? AND hidden=0", [project_id])? == 0 {
                return Err(missing());
            }
            Ok(())
        })
    }
    pub fn create_session(&self, project_id: String, title: String) -> Result<AiSession> {
        self.create_configured(project_id, title, None, None, None, None)
    }
    pub fn create_configured(
        &self,
        project_id: String,
        title: String,
        provider: Option<&str>,
        model: Option<String>,
        reasoning_effort: Option<String>,
        account: Option<&aidesk_types::AccountSelection>,
    ) -> Result<AiSession> {
        self.with_db(|db| {
            let p = get_project(db, &project_id)?;
            if directory(&p.path)? != p.path {
                return Err(unavailable());
            }
            let item = AiSession { id: id(), project_id, title, updated_at: now(), model, reasoning_effort };
            let tx = db.transaction()?;
            tx.execute(
                "INSERT INTO ai_sessions(id,project_id,title,updated_at,provider,model,reasoning_effort,account,activity_order)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,(SELECT coalesce(max(activity_order),0)+1
                                     FROM ai_sessions WHERE project_id=?2))",
                params![
                    item.id,
                    item.project_id,
                    item.title,
                    item.updated_at,
                    provider,
                    item.model,
                    item.reasoning_effort,
                    account.map(|a| serde_json::to_string(a)).transpose().map_err(|_| storage_error())?
                ],
            )?;
            tx.execute("INSERT INTO ai_created VALUES(?,?)", params![item.id, now() * 1000])?;
            let transcript = storage::create_transcript(&p.path, &item.id)?;
            if let Err(e) = tx.commit() {
                // This file was just created exclusively and has never been handed to a writer.
                let _ = fs::remove_file(transcript);
                return Err(e.into());
            }
            Ok(item)
        })
    }
    /// Keyset pagination reads only summaries, never message bodies.
    pub fn summaries(
        &self,
        project: Option<&str>,
        keyword: Option<&str>,
        state: Option<&str>,
        before: Option<(u64, &str)>,
        limit: u64,
    ) -> Result<Vec<SessionSummary>> {
        self.with_db(|db| {
            if let Some(p) = project {
                get_project(db, p)?;
            }
            let mut stmt = db.prepare(
                "SELECT s.id,s.project_id,s.title,s.updated_at,s.model,s.reasoning_effort,
                s.provider,c.created,coalesce(j.seq,0),t.body
                FROM ai_sessions s JOIN projects p ON p.id=s.project_id
                LEFT JOIN ai_created c ON c.sid=s.id
                LEFT JOIN ai_checkpoint j ON j.sid=s.id
                LEFT JOIN ai_turn t ON t.sid=s.id AND t.no=(SELECT max(no) FROM ai_turn WHERE sid=s.id)
                WHERE p.hidden=0 AND s.hidden=0 AND (?1 IS NULL OR p.id=?1)
                AND (?2 IS NULL OR instr(s.title,?2)>0)
                AND (?3 IS NULL OR coalesce(json_extract(t.body,'$.state'),'idle')=?3)
                AND (?4 IS NULL OR s.updated_at<?4 OR (s.updated_at=?4 AND s.id>?5))
                ORDER BY s.updated_at DESC,s.id LIMIT ?6",
            )?;
            let rows = stmt.query_map(params![project, keyword, state, before.map(|x| x.0), before.map(|x| x.1), limit], |row| {
                Ok((session(row)?, row.get(6)?, row.get(7)?, row.get(8)?, row.get::<_, Option<String>>(9)?))
            })?;
            rows.map(|row| {
                let (session, provider, created, seq, last) = row?;
                let last = last.map(|body| serde_json::from_str(&body)).transpose().map_err(|_| storage_error())?.unwrap_or_default();
                Ok(SessionSummary { session, provider, created, seq, last })
            })
            .collect()
        })
    }
    pub fn lookup(&self, id: &str) -> Result<(AiSession, Option<String>, Option<u64>)> {
        self.with_db(|db| {
            db.query_row(
                "SELECT s.id,s.project_id,s.title,s.updated_at,s.model,s.reasoning_effort,
                        s.provider,c.created
                 FROM ai_sessions s JOIN projects p ON p.id=s.project_id
                 LEFT JOIN ai_created c ON c.sid=s.id
                 WHERE p.hidden=0 AND s.hidden=0 AND s.id=?",
                [id],
                |row| Ok((session(row)?, row.get(6)?, row.get(7)?)),
            )
            .optional()?
            .ok_or_else(missing)
        })
    }
    pub fn update_configured(
        &self,
        id: &str,
        title: Option<String>,
        config: &AiConfig,
        account: Option<&aidesk_types::AccountSelection>,
    ) -> Result<()> {
        self.with_db(|db|{
            let updated = db.execute(
                "UPDATE ai_sessions SET title=coalesce(?1,title),model=?2,reasoning_effort=?3,updated_at=?4,account=coalesce(?6,account)
                 WHERE id=?5 AND hidden=0 AND (?6 IS NULL OR resume_id IS NULL OR account=?6) AND project_id IN (SELECT id FROM projects WHERE hidden=0)",
                params![title, config.model, config.reasoning_effort, now(), id, account.map(|a|serde_json::to_string(a)).transpose().map_err(|_|storage_error())?],
            )?;
            if updated != 1 {return Err(missing())}
            Ok(())
        })
    }
    pub fn list_sessions(&self, project_id: String) -> Result<Vec<AiSession>> {
        self.with_db(|db| {
            get_project(db, &project_id)?;
            let mut stmt = db.prepare(
                "SELECT id,project_id,title,updated_at,model,reasoning_effort FROM ai_sessions
                 WHERE project_id=? AND hidden=0 ORDER BY activity_order DESC",
            )?;
            Ok(stmt.query_map([project_id], session)?.collect::<rusqlite::Result<Vec<_>>>()?)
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
    pub fn rename_session(&self, project_id: String, session_id: String, title: String) -> Result<AiSession> {
        self.with_db(|db| {
            get_project(db, &project_id)?;
            let item = db
                .query_row(
                    "UPDATE ai_sessions SET title=?1,updated_at=?2,
                 activity_order=(SELECT coalesce(max(activity_order),0)+1
                                 FROM ai_sessions WHERE project_id=?3)
                 WHERE project_id=?3 AND id=?4 AND hidden=0 RETURNING id,project_id,title,updated_at,model,reasoning_effort",
                    params![title, now(), project_id, session_id],
                    session,
                )
                .optional()?
                .ok_or_else(missing)?;
            Ok(item)
        })
    }
    pub fn remove_session(&self, project_id: String, session_id: String) -> Result<()> {
        self.with_db(|db| {
            get_project(db, &project_id)?;
            if db.execute("UPDATE ai_sessions SET hidden=1 WHERE project_id=? AND id=? AND hidden=0", params![project_id, session_id])? == 0 {
                return Err(missing());
            }
            Ok(())
        })
    }
    pub fn context(&self, p: &str, s: &str) -> Result<SessionContext> {
        let ctx = self.with_db(|db| {
            db.query_row(
                "SELECT p.path,s.provider,s.resume_id,s.model,s.reasoning_effort,s.account FROM ai_sessions s
                 JOIN projects p ON p.id=s.project_id
                 WHERE p.id=? AND s.id=? AND p.hidden=0 AND s.hidden=0",
                params![p, s],
                |r| {
                    Ok(SessionContext {
                        account: r
                            .get::<_, Option<String>>(5)?
                            .map(|s| serde_json::from_str(&s))
                            .transpose()
                            .map_err(|_| rusqlite::Error::InvalidQuery)?,
                        root: r.get(0)?,
                        provider: r.get(1)?,
                        resume: r.get(2)?,
                        model: r.get(3)?,
                        reasoning_effort: r.get(4)?,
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
                return Err(StorageError::new("resume_unavailable", "Native session identity changed"));
            }
            Ok(())
        })
    }
}
