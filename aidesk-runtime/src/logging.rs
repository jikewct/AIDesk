//! Host-only subscriber. The worker owns all rotation and retention I/O.
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
};
use time::{Date, OffsetDateTime};
use tracing_appender::non_blocking::{NonBlockingBuilder, WorkerGuard};
use tracing_subscriber::{EnvFilter, filter::filter_fn, prelude::*};

use crate::config::{ARCHIVES, RETENTION_DAYS, SEGMENT};

fn local_time(utc: OffsetDateTime) -> OffsetDateTime {
    utc.to_offset(time::UtcOffset::local_offset_at(utc).unwrap_or(time::UtcOffset::UTC))
}

fn local_now() -> OffsetDateTime {
    local_time(OffsetDateTime::now_utc())
}

struct LocalClock;
impl tracing_subscriber::fmt::time::FormatTime for LocalClock {
    fn format_time(&self, w: &mut tracing_subscriber::fmt::format::Writer<'_>) -> std::fmt::Result {
        let format = time::macros::format_description!(
            "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3][offset_hour sign:mandatory]:[offset_minute]"
        );
        w.write_str(&local_now().format(format).map_err(|_| std::fmt::Error)?)
    }
}

// tracing's primitive fields cannot represent nested objects. Use the same safe
// log snapshot for this named event and delegate normal span formatting.
struct HostJson {
    config: serde_json::Value,
    standard:
        tracing_subscriber::fmt::format::Format<tracing_subscriber::fmt::format::Json, LocalClock>,
}
impl<S, N> tracing_subscriber::fmt::FormatEvent<S, N> for HostJson
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
    N: for<'a> tracing_subscriber::fmt::FormatFields<'a> + 'static,
{
    fn format_event(
        &self,
        ctx: &tracing_subscriber::fmt::FmtContext<'_, S, N>,
        mut writer: tracing_subscriber::fmt::format::Writer<'_>,
        event: &tracing::Event<'_>,
    ) -> std::fmt::Result {
        let meta = event.metadata();
        if meta.name() != "config.loaded" {
            return self.standard.format_event(ctx, writer, event);
        }
        use tracing_subscriber::fmt::time::FormatTime;
        let mut timestamp = String::new();
        LocalClock.format_time(&mut tracing_subscriber::fmt::format::Writer::new(
            &mut timestamp,
        ))?;
        let line = serde_json::json!({
            "timestamp": timestamp, "level": meta.level().as_str(), "target": meta.target(), "fields": self.config,
        });
        writeln!(writer, "{line}")
    }
}

pub fn initialize_runtime_logging(
    data: &Path,
    stderr: bool,
    filter: &str,
    mut config: serde_json::Value,
) -> Option<WorkerGuard> {
    config["message"] = "config.loaded".into();
    let writer = match LogFiles::new(data.join("logs")) {
        Ok(writer) => Some(writer),
        Err(_) => {
            eprintln!("Runtime file logging unavailable; using stderr");
            None
        }
    };
    let console = writer.is_none() || stderr;
    let (file, guard) = writer
        .map(|w| {
            let (sink, guard) = NonBlockingBuilder::default()
                .buffered_lines_limit(4096)
                .lossy(true)
                .finish(w);
            (
                tracing_subscriber::fmt::layer()
                    .json()
                    .event_format(HostJson {
                        config,
                        standard: tracing_subscriber::fmt::format()
                            .json()
                            .with_timer(LocalClock),
                    })
                    .with_writer(sink),
                guard,
            )
        })
        .unzip();
    let stderr = console.then(|| {
        tracing_subscriber::fmt::layer()
            .with_timer(LocalClock)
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
    let level = EnvFilter::new(filter);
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
        Self::open(dir, local_now().date(), 0)
    }

    fn open(dir: PathBuf, day: Date, incoming: u64) -> io::Result<Self> {
        if !fs::symlink_metadata(&dir)?.is_dir() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        prune_legacy(&dir, day)?;
        let path = dir.join("runtime.log");
        let current = regular_file(&path)?;
        let size = current.as_ref().map_or(0, fs::Metadata::len);
        let previous_day = current
            .as_ref()
            .map(modified_day)
            .transpose()?
            .unwrap_or(day);
        let rotate = size > 0 && (previous_day != day || size + incoming > SEGMENT);
        // Move oldest first so that .1 always contains the previous active file.
        for i in (1..=ARCHIVES).rev() {
            let archive = dir.join(format!("runtime.log.{i}"));
            if let Some(meta) = regular_file(&archive)? {
                if (day - modified_day(&meta)?).whole_days() >= RETENTION_DAYS
                    || (rotate && i == ARCHIVES)
                {
                    fs::remove_file(archive)?;
                } else if rotate {
                    fs::rename(archive, dir.join(format!("runtime.log.{}", i + 1)))?;
                }
            }
        }
        if rotate {
            if (day - previous_day).whole_days() >= RETENTION_DAYS {
                fs::remove_file(&path)?;
            } else {
                fs::rename(&path, dir.join("runtime.log.1"))?;
            }
        }
        let mut opts = OpenOptions::new();
        opts.append(true).create_new(rotate || current.is_none());
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let file = opts.open(path)?;
        Ok(Self {
            dir,
            day,
            file,
            size: if rotate { 0 } else { size },
        })
    }
}

fn modified_day(meta: &fs::Metadata) -> io::Result<Date> {
    Ok(local_time(meta.modified()?.into()).date())
}

fn regular_file(path: &Path) -> io::Result<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta)),
        Ok(_) => Err(io::ErrorKind::InvalidInput.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

impl Write for LogFiles {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let now = local_now();
        if now.date() != self.day || self.size + bytes.len() as u64 > SEGMENT {
            *self = Self::open(self.dir.clone(), now.date(), bytes.len() as u64)?;
        }
        self.file.write_all(bytes)?;
        self.size += bytes.len() as u64;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

// Retain old timestamped segments until their original seven-day expiry.
fn prune_legacy(dir: &Path, today: Date) -> io::Result<()> {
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
        // Older versions named segments by UTC date.
        let local = local_time(time);
        if (local.date().to_string() != date && time.date().to_string() != date)
            || !entry.file_type()?.is_file()
        {
            continue;
        }
        if (today - local.date()).whole_days() >= RETENTION_DAYS {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_by_local_day_and_size_and_prunes_only_managed_logs() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let today = local_now().date();
        let path = dir.join("runtime.log");
        let old = local_now() - time::Duration::days(8);
        let legacy = dir.join(format!(
            "runtime.{}.{}.jsonl",
            old.date(),
            old.unix_timestamp_nanos()
        ));
        fs::write(&legacy, b"expired")?;
        let unrelated = dir.join("runtime.2000-01-01.notes.jsonl");
        fs::write(&unrelated, b"unrelated")?;
        LogFiles::new(dir.into())?.write_all(b"one\n")?;
        LogFiles::new(dir.into())?.write_all(b"two\n")?;
        assert_eq!(fs::read(&path)?, b"one\ntwo\n");
        assert!(!legacy.exists());
        OpenOptions::new()
            .write(true)
            .open(&path)?
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(86400))?;
        let mut writer = LogFiles::new(dir.into())?;
        assert_eq!(writer.day, today);
        assert_eq!(fs::read(dir.join("runtime.log.1"))?, b"one\ntwo\n");
        for n in 0..10 {
            writer.write_all(&[n])?;
            writer.file.set_len(SEGMENT)?;
            writer.size = SEGMENT;
        }
        writer.write_all(b"latest")?;
        assert_eq!(fs::read(path)?, b"latest");
        for i in 1..=ARCHIVES {
            use std::io::Read;
            let mut first = [0];
            File::open(dir.join(format!("runtime.log.{i}")))?.read_exact(&mut first)?;
            assert_eq!(first[0], 10 - i as u8);
        }
        assert!(!dir.join("runtime.log.8").exists());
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
        drop(writer);
        fs::remove_file(logs.join("runtime.log"))?;
        symlink(root.path().join("other"), logs.join("runtime.log"))?;
        assert!(LogFiles::new(logs.clone()).is_err());
        assert!(!root.path().join("other").exists());
        let link = root.path().join("alias");
        symlink(&logs, &link)?;
        assert!(LogFiles::new(link).is_err());
        Ok(())
    }
}
