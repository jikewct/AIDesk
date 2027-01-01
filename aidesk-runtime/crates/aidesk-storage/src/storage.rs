use super::{AiSession, Project, Result, storage_error};
use crate::StorageError;
use rusqlite::{Connection, OpenFlags, params};
use serde::Deserialize;
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

impl From<rusqlite::Error> for StorageError {
    fn from(_: rusqlite::Error) -> Self {
        storage_error()
    }
}

pub(super) fn connect(path: &Path) -> Result<Connection> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {
            let tmp = aidesk_device::private_temp_file(path.parent().ok_or_else(storage_error)?)
                .map_err(|_| storage_error())?;
            tmp.persist_noclobber(path).map_err(|_| storage_error())?;
        }
        _ => return Err(storage_error()),
    }
    // SQLite NOFOLLOW also rejects symlinked ancestors (e.g. /var on macOS).
    // Resolve the directory only, keeping the database leaf protected.
    #[cfg(unix)]
    let db_path = fs::canonicalize(path.parent().ok_or_else(storage_error)?)
        .map_err(|_| storage_error())?
        .join(path.file_name().ok_or_else(storage_error)?);
    #[cfg(not(unix))]
    let db_path = path;
    let mut db = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.pragma_update(None, "foreign_keys", true)?;
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    match version {
        0 => {
            let tx = db.transaction()?;
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema)", [], |r| {
                r.get::<_, bool>(0)
            })? {
                return Err(storage_error());
            }
            tx.execute_batch(include_str!("schema.sql"))?;
            import_legacy(&tx, &path.with_extension("json"))?;
            tx.commit()?;
        }
        1 => {
            let tx = db.transaction()?;
            tx.execute_batch(
                "ALTER TABLE ai_sessions ADD COLUMN model TEXT;
                ALTER TABLE ai_sessions ADD COLUMN reasoning_effort TEXT;
                PRAGMA user_version = 2;",
            )?;
            tx.commit()?;
        }
        2 | 3 => {}
        _ => return Err(storage_error()),
    }
    let current: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if current < 3 {
        let tx = db.transaction()?;
        tx.execute_batch(
            "ALTER TABLE ai_sessions ADD COLUMN account TEXT;
            UPDATE ai_sessions SET account='{\"kind\":\"system\"}' WHERE provider IS NOT NULL;
            CREATE TABLE provider_account_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
            PRAGMA user_version=3;",
        )?;
        tx.commit()?;
    }
    db.execute_batch(include_str!("history.sql"))?;
    tracing::info!(
        previous_version = version,
        schema_version = 3,
        migrated = version < 3,
        "storage.opened"
    );
    Ok(db)
}

#[derive(Deserialize)]
struct LegacyIndex {
    schema_version: u32,
    projects: Vec<LegacyProject>,
    sessions: Vec<LegacySession>,
}
#[derive(Deserialize)]
struct LegacyProject {
    item: Project,
    hidden: bool,
}
#[derive(Deserialize)]
struct LegacySession {
    item: AiSession,
    hidden: bool,
    provider: Option<String>,
    resume_id: Option<String>,
}

// The old index contained no messages. Importing it must work even with offline roots.
fn import_legacy(db: &Connection, path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        _ => return Err(storage_error()),
    }
    let old: LegacyIndex = serde_json::from_slice(&fs::read(path).map_err(|_| storage_error())?)
        .map_err(|_| storage_error())?;
    if old.schema_version != 1 {
        return Err(storage_error());
    }
    for (i, entry) in old.projects.into_iter().rev().enumerate() {
        let p = entry.item;
        if !Path::new(&p.path).is_absolute() {
            return Err(storage_error());
        }
        db.execute(
            "INSERT INTO projects(id,name,path,last_opened_at,hidden,open_order)
             VALUES(?,?,?,?,?,?)",
            params![
                p.id,
                p.name,
                p.path,
                p.last_opened_at,
                entry.hidden,
                i as i64
            ],
        )?;
    }
    for (i, entry) in old.sessions.into_iter().rev().enumerate() {
        let s = entry.item;
        db.execute(
            "INSERT INTO ai_sessions(id,project_id,title,updated_at,hidden,
                                     provider,resume_id,activity_order)
             VALUES(?,?,?,?,?,?,?,?)",
            params![
                s.id,
                s.project_id,
                s.title,
                s.updated_at,
                entry.hidden,
                entry.provider,
                entry.resume_id,
                i as i64
            ],
        )?;
    }
    Ok(())
}

// A new transcript is an empty JSON Lines stream. Only Host-generated IDs reach here.
pub(super) fn create_transcript(root: &str, id: &str) -> Result<PathBuf> {
    let write_failed = || StorageError::new("transcript_create_failed", "Cannot create session transcript");
    let mut dir = PathBuf::from(root);
    for part in [".ai", "sessions"] {
        dir.push(part);
        let builder = &mut fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if let Err(e) = builder.create(&dir)
            && e.kind() != ErrorKind::AlreadyExists
        {
            return Err(write_failed());
        }
        let meta = fs::symlink_metadata(&dir).map_err(|_| write_failed())?;
        if !meta.is_dir() || fs::canonicalize(&dir).map_err(|_| write_failed())? != dir {
            return Err(StorageError::new("transcript_dir_invalid", "Expected real directories at .ai and .ai/sessions"));
        }
    }
    let path = dir.join(format!("{id}.jsonl"));
    let file = aidesk_device::private_temp_file(&dir).map_err(|_| write_failed())?;
    file.persist_noclobber(&path).map_err(|_| write_failed())?;
    Ok(path)
}
