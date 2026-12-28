use aidesk_rc::{NodeIdentity, RcService};
use anyhow::{Result, ensure};
use std::{fs, sync::Arc, time::Duration};
use tokio::time::timeout;

#[tokio::test]
async fn service_rejects_missing_corrupt_and_mismatched_identity_without_replacing_key()
-> Result<()> {
    let dir = tempfile::tempdir()?;
    let secret = rc_ident::SecretKey::generate();
    let mut identity = NodeIdentity {
        key_path: dir.path().join("device.key"),
        endpoint_id: secret.public().to_string(),
    };
    ensure!(RcService::start_with_authorization(&identity, None, Arc::new(|_, _| false)).await.is_err());
    ensure!(!identity.key_path.exists());
    fs::write(&identity.key_path, b"broken")?;
    ensure!(RcService::start_with_authorization(&identity, None, Arc::new(|_, _| false)).await.is_err());
    ensure!(fs::read(&identity.key_path)? == b"broken");
    fs::write(&identity.key_path, secret.to_bytes())?;
    identity.endpoint_id = rc_ident::SecretKey::generate().public().to_string();
    ensure!(RcService::start_with_authorization(&identity, None, Arc::new(|_, _| false)).await.is_err());
    ensure!(fs::read(&identity.key_path)? == secret.to_bytes());
    Ok(())
}

#[tokio::test]
async fn service_uses_supplied_identity_rejects_duplicates_and_restarts() -> Result<()> {
    let dir = tempfile::tempdir()?;
    fs::write(
        dir.path().join("settings.txt"),
        "public_relays=0\nlan_visible=0\n",
    )?;
    let secret = rc_ident::SecretKey::generate();
    let identity = NodeIdentity {
        key_path: dir.path().join("device.key"),
        endpoint_id: secret.public().to_string(),
    };
    fs::write(&identity.key_path, secret.to_bytes())?;
    let key = fs::read(&identity.key_path)?;
    let rc = timeout(Duration::from_secs(15), RcService::start_with_authorization(&identity, None, Arc::new(|_, _| false))).await??;
    let checks = async {
        ensure!(rc.endpoint_id() == identity.endpoint_id && !rc.is_closed());
        ensure!(
            !dir.path().join("node-ipc.json").exists(),
            "RcService must not start Runtime IPC"
        );
        match timeout(Duration::from_secs(15), RcService::start_with_authorization(&identity, None, Arc::new(|_, _| false))).await? {
            Ok(duplicate) => {
                duplicate.stop().await;
                anyhow::bail!("duplicate identity was accepted");
            }
            Err(error) => ensure!(format!("{error:#}").contains("another remote-control process")),
        }
        ensure!(
            !rc.is_closed(),
            "duplicate startup disrupted the first node"
        );
        Ok::<_, anyhow::Error>(())
    }
    .await;
    timeout(Duration::from_secs(5), rc.stop()).await?;
    checks?;
    ensure!(rc.is_closed());

    let restarted = timeout(Duration::from_secs(15), RcService::start_with_authorization(&identity, None, Arc::new(|_, _| false))).await??;
    let id = restarted.endpoint_id();
    timeout(Duration::from_secs(5), restarted.stop()).await?;
    ensure!(id == identity.endpoint_id && restarted.is_closed());
    ensure!(fs::read(&identity.key_path)? == key);
    Ok(())
}

#[tokio::test]
async fn per_run_relay_survives_settings_edits_without_replacing_saved_group() -> Result<()> {
    use aidesk_rc::embedded::RelayOptions;
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("settings.txt");
    fs::write(
        &path,
        "relay=https://127.0.0.1:8801/\nrelay_primary=1\npublic_relays=0\n",
    )?;
    let secret = rc_ident::SecretKey::generate();
    let identity = NodeIdentity {
        key_path: dir.path().join("device.key"),
        endpoint_id: secret.public().to_string(),
    };
    fs::write(&identity.key_path, secret.to_bytes())?;
    for override_saved in [true, false] {
        let relay = RelayOptions::load(
            &identity.key_path,
            "https://127.0.0.1:8802/".parse()?,
            override_saved,
            |_| {},
        )?;
        assert_eq!(relay.saved(), !override_saved);
        assert!(!relay.public() && relay.public_configured);
        assert_eq!(
            relay.groups()[0][0].port(),
            Some(if override_saved { 8802 } else { 8801 })
        );
        let service = RcService::start_with_authorization(&identity, Some(relay), Arc::new(|_, _| false)).await?;
        let result = service.request_handler()("set-name\trelay-test")?;
        service.stop().await;
        ensure!(result.starts_with("ok"));
        let settings = fs::read_to_string(&path)?;
        ensure!(settings.contains("name=relay-test") && settings.contains("relay_primary=1"));
        ensure!(settings.contains("127.0.0.1:8801") && !settings.contains("8802"));
    }
    Ok(())
}
