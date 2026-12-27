//! Host-only subscriber. The worker owns all rotation and retention I/O.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};
use time::{Date, OffsetDateTime};
use tracing_appender::non_blocking::{NonBlockingBuilder, WorkerGuard};
use tracing_subscriber::{EnvFilter, filter::filter_fn, prelude::*};

const SEGMENT: u64 = 25 * 1024 * 1024;
const BUDGET: u64 = 200 * 1024 * 1024;

pub fn init(data: &Path) -> Option<WorkerGuard> {
    let writer = match LogFiles::new(data.join("logs")) {
        Ok(writer) => Some(writer),
        Err(_) => {
            eprintln!("Runtime file logging unavailable; using stderr");
            None
        }
    };
    let console = writer.is_none() || std::env::var("AIDESK_LOG_STDERR").as_deref() == Ok("1");
    let (file, guard) = writer
        .map(|w| {
            let (sink, guard) = NonBlockingBuilder::default()
                .buffered_lines_limit(4096)
                .lossy(true)
                .finish(w);
            (
                tracing_subscriber::fmt::layer().json().with_writer(sink),
                guard,
            )
        })
        .unzip();
    let stderr = console.then(|| {
        tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_writer(io::stderr)
    });
    // RUST_LOG must never enable raw HTTP, QUIC or third-party diagnostic payloads.
    let allowed = filter_fn(|meta| {
        matches!(
            meta.target().split("::").next(),
            Some("aidesk_runtime" | "aidesk_agent" | "aidesk_storage" | "aidesk_device")
        )
    });
    let level = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let subscriber = tracing_subscriber::registry()
        .with(allowed)
        .with(level)
        .with(file)
        .with(stderr);
    if subscriber.try_init().is_err() {
        eprintln!("Runtime tracing subscriber already installed");
        return None;
    }
    guard
}

struct LogFiles {
    dir: PathBuf,
    day: Date,
    file: File,
    size: u64,
}

impl LogFiles {
    fn new(dir: PathBuf) -> io::Result<Self> {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.recursive(true).create(&dir)?;
        Self::open(dir, OffsetDateTime::now_utc())
    }

    fn open(dir: PathBuf, now: OffsetDateTime) -> io::Result<Self> {
        if !fs::symlink_metadata(&dir)?.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let day = now.date();
        prune(&dir, day, BUDGET - SEGMENT)?;
        let mut opts = OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(dir.join(format!(
            "runtime.{day}.{}.jsonl",
            now.unix_timestamp_nanos()
        )))?;
        Ok(Self {
            dir,
            day,
            file,
            size: 0,
        })
    }
}

impl Write for LogFiles {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let now = OffsetDateTime::now_utc();
        if now.date() != self.day || self.size + bytes.len() as u64 > SEGMENT {
            *self = Self::open(self.dir.clone(), now)?;
        }
        self.file.write_all(bytes)?;
        self.size += bytes.len() as u64;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

// Only remove our own regular files. Reserve a full segment before accepting writes.
fn prune(dir: &Path, today: Date, budget: u64) -> io::Result<()> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some((date, stamp)) = name
            .to_str()
            .and_then(|n| n.strip_prefix("runtime."))
            .and_then(|n| n.strip_suffix(".jsonl"))
            .and_then(|n| n.split_once('.'))
        else {
            continue;
        };
        let Ok(ns) = stamp.parse::<i128>() else {
            continue;
        };
        let Ok(time) = OffsetDateTime::from_unix_timestamp_nanos(ns) else {
            continue;
        };
        if time.date().to_string() != date || !entry.file_type()?.is_file() {
            continue;
        }
        files.push((time, entry.path(), entry.metadata()?.len()));
    }
    files.sort_unstable_by_key(|f| std::cmp::Reverse(f.0));
    let mut remaining = budget;
    for (time, path, size) in files {
        if (today - time.date()).whole_days() >= 7 || size > remaining {
            fs::remove_file(path)?;
        } else {
            remaining -= size;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_by_utc_day_and_size_and_prunes_only_managed_logs() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let now = OffsetDateTime::now_utc();
        let mut writer = LogFiles::open(dir.into(), now - time::Duration::days(8))?;
        writer.write_all(b"fresh\n")?;
        assert_eq!(writer.day, now.date());
        writer.size = SEGMENT;
        writer.write_all(b"next\n")?;
        drop(writer);
        let unrelated = dir.join("runtime.2000-01-01.notes.jsonl");
        fs::write(&unrelated, b"unrelated")?;
        assert_eq!(fs::read_dir(dir)?.count(), 3);
        prune(dir, now.date(), 5)?;
        assert_eq!(fs::read_dir(dir)?.count(), 2);
        assert_eq!(fs::read(unrelated)?, b"unrelated");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn refuses_linked_logs_and_uses_private_permissions() -> io::Result<()> {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = tempfile::tempdir()?;
        let logs = root.path().join("logs");
        let writer = LogFiles::new(logs.clone())?;
        assert_eq!(writer.file.metadata()?.permissions().mode() & 0o077, 0);
        assert_eq!(logs.metadata()?.permissions().mode() & 0o077, 0);
        let link = root.path().join("alias");
        symlink(&logs, &link)?;
        assert!(LogFiles::new(link).is_err());
        Ok(())
    }
}
