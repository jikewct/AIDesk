use super::ConfigSource::{self, *};
use aidesk_rc::embedded::{RelayEvent, RelayOptions, RelayUrl};
use anyhow::{Result, anyhow, ensure};
use std::ffi::OsString;

const DEFAULT_RELAY: &str =
    "https://47.122.109.66:7843/?rc-cert=438cuf4ppB1EkzSvQ2S6NgL4ietKacHa1o8LWMRqzAdW";

fn select(cli: Option<String>, env: Option<OsString>) -> Result<(RelayUrl, ConfigSource)> {
    let (raw, source) = match (cli, env) {
        (Some(value), _) => (value, Cli),
        (_, Some(value)) => (
            value
                .into_string()
                .map_err(|_| anyhow!("invalid AIDESK_RELAY_URL"))?,
            Env,
        ),
        _ => (DEFAULT_RELAY.to_owned(), Builtin),
    };
    let url: RelayUrl = raw.parse().map_err(|_| anyhow!("invalid relay URL"))?;
    ensure!(
        raw.starts_with("https://")
            && !raw.contains([',', '\\'])
            && !raw.contains(char::is_whitespace)
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none()
            && url.port() != Some(0),
        "expected an HTTPS relay URL without credentials or fragment"
    );
    if url.query().is_some() {
        ensure!(
            url.query_pairs().count() == 1 && rc_relay::tls::pin_of(&url).is_some(),
            "expected a valid rc-cert fingerprint"
        );
    }
    Ok((url, source))
}

pub(super) fn resolve_relay_config(
    data_dir: &std::path::Path,
    cli: Option<String>,
) -> Result<(RelayOptions, ConfigSource)> {
    let (url, source) = select(cli, std::env::var_os("AIDESK_RELAY_URL"))?;
    let notify: fn(RelayEvent<'_>) = match source {
        Cli => |e| report(e, Cli),
        Env => |e| report(e, Env),
        _ => |e| report(e, Builtin),
    };
    let relay = RelayOptions::load(&data_dir.join("device.key"), url, source != Builtin, notify)?;
    let source = if relay.saved() { Local } else { source };
    Ok((relay, source))
}

/// Rebuild from the origin and one verified Base58 pin. Never echo arbitrary URL components.
pub(super) fn display_url(url: &RelayUrl) -> String {
    let mut out = url.origin().ascii_serialization();
    if rc_relay::tls::pin_of(url).is_some()
        && let Some((_, pin)) = url
            .query_pairs()
            .find(|(key, _)| key == rc_relay::tls::PIN_KEY)
    {
        out.push_str("/?rc-cert=");
        out.push_str(&pin);
    }
    out
}

fn report(event: RelayEvent<'_>, source: ConfigSource) {
    match event {
        RelayEvent::Configured {
            urls,
            saved,
            public,
        } => {
            let source = match if saved { Local } else { source } {
                Cli => "cli",
                Env => "env",
                Local => "local",
                Builtin => "builtin",
            };
            for url in urls.iter().flatten() {
                let relay = display_url(url);
                tracing::info!(%relay, source, public_fallback=public, "relay.configured");
            }
        }
        RelayEvent::Home(urls) => {
            let relays = urls.iter().map(display_url).collect::<Vec<_>>().join(",");
            tracing::info!(%relays, "relay.home_changed");
        }
        RelayEvent::Fallback(enabled) => tracing::info!(enabled, "relay.public_fallback"),
        RelayEvent::GuestSync(url, success, reason) => {
            let relay = display_url(url);
            if success {
                tracing::info!(%relay, success, "relay.guest_sync");
            } else {
                tracing::warn!(%relay, success, reason, "relay.guest_sync");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_only_valid_pins() {
        let pin = DEFAULT_RELAY.split_once('=').unwrap().1;
        let url = format!(
            "https://user:secret@47.122.109.66:7843/private?token=secret&rc-cert={pin}#secret"
        );
        assert_eq!(display_url(&url.parse().unwrap()), DEFAULT_RELAY);
        assert_eq!(
            display_url(
                &"https://example.org/?rc-cert=bad&token=secret"
                    .parse()
                    .unwrap()
            ),
            "https://example.org"
        );
    }

    #[test]
    fn relay_priority_and_builtin_pin() {
        let builtin = select(None, None).unwrap();
        assert!(builtin.1 == Builtin);
        assert!(rc_relay::tls::pin_of(&builtin.0).is_some());
        let env = Some(OsString::from("https://127.0.0.1:8801"));
        let custom = select(None, env.clone()).unwrap();
        assert!(custom.1 == Env);
        assert_eq!(custom.0.port(), Some(8801));
        let cli = select(Some("https://127.0.0.1:8802".into()), env).unwrap();
        assert!(cli.1 == Cli);
        assert_eq!(cli.0.port(), Some(8802));
    }

    #[test]
    fn bad_explicit_relay_does_not_silently_fall_back() {
        for raw in [
            "",
            "invalid",
            "http://host",
            "https://user:pass@host",
            "https://host/?rc-cert=bad",
            "https://host/?token=secret",
            "https://host/#fragment",
        ] {
            assert!(select(Some(raw.into()), None).is_err());
            assert!(select(None, Some(raw.into())).is_err());
        }
    }
}
