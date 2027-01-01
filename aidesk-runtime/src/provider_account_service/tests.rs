use super::*;
use std::fs;
fn service(dir: &Path) -> Arc<ProviderAccountService> {
    Arc::new(ProviderAccountService::new(
        dir.into(),
        Arc::new(aidesk_storage::ProjectStore::new(dir.join("projects.db"))),
        Arc::new(aidesk_agent::Pool::default()),
    ))
}
fn ready(service: &ProviderAccountService) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let home = service.create_home(&id).unwrap();
    service.write_private(&home.join("auth.json"), br#"{"tokens":{"account_id":"provider","access_token":"fixture"}}"#).unwrap();
    service
        .with_state(|s| {
            s.accounts.push(Account {
                id: id.clone(),
                provider: "codex".into(),
                display_name: "Fixture".into(),
                email: Some("test@example.org".into()),
                provider_account_id: Some("provider".into()),
                workspace_account_id: Some("provider".into()),
                auth_generation: 1,
                state: "ready".into(),
                created_at: now(),
                updated_at: now(),
                last_authenticated_at: Some(now()),
                plan: None,
                rate_limits: None,
                usage_read_at: None,
            });
            Ok(())
        })
        .unwrap();
    id
}
#[tokio::test]
async fn lease_blocks_logout_and_deleted_session_reference_never_falls_back() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    let id = ready(&service);
    let stage = service.staging(&id, &uuid::Uuid::new_v4().to_string(), true).unwrap();
    service.write_private(&stage.join("auth.json"), b"stale-login-credential").unwrap();
    let selection = AccountSelection::Managed { account_id: id.clone() };
    service.set_default(selection.clone()).unwrap();
    let lease = service.acquire(None).unwrap();
    assert_eq!(service.clear(&id, true).await.unwrap_err().code, "busy");
    drop(lease);
    service.clear(&id, true).await.unwrap();
    assert_eq!(service.acquire(Some(selection)).err().unwrap().code, "account_deleted");
    assert_eq!(service.acquire(None).unwrap().selection, AccountSelection::System);
    assert!(!service.home(&id).unwrap().join("auth.json").exists());
    assert!(!stage.exists());
}
#[test]
fn interrupted_publication_restores_old_credentials_and_generation() {
    let dir = tempfile::tempdir().unwrap();
    let first = service(dir.path());
    let id = ready(&first);
    let home = first.home(&id).unwrap();
    let original = fs::read(home.join("auth.json")).unwrap();
    first.write_private(&home.join("auth.previous"), &original).unwrap();
    first
        .with_state(|s| {
            s.accounts[0].state = "publishing".into();
            Ok(())
        })
        .unwrap();
    first.write_private(&home.join("auth.json"), br#"{"tokens":{"account_id":"wrong","access_token":"changed"}}"#).unwrap();
    drop(first);
    let recovered = service(dir.path());
    let lease = recovered.acquire(Some(AccountSelection::Managed { account_id: id })).unwrap();
    assert_eq!(lease.runtime.generation, 1);
    assert_eq!(fs::read(home.join("auth.json")).unwrap(), original);
    assert!(!home.join("auth.previous").exists());
}
#[cfg(unix)]
#[tokio::test]
async fn links_and_bad_ownership_cannot_redirect_credential_deletion() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    let id = ready(&service);
    let outside = dir.path().join("outside");
    fs::write(&outside, b"keep").unwrap();
    let home = service.home(&id).unwrap();
    fs::remove_file(home.join("auth.json")).unwrap();
    symlink(&outside, home.join("auth.json")).unwrap();
    assert_eq!(service.clear(&id, true).await.unwrap_err().code, "account_unavailable");
    assert_eq!(fs::read(&outside).unwrap(), b"keep");
    fs::remove_file(home.join("auth.json")).unwrap();
    let marker = home.parent().unwrap().join(".aidesk-managed-account");
    fs::write(marker, b"{}").unwrap();
    assert!(service.home(&id).is_err());
    assert!(service.home("../outside").is_err());
}
#[test]
fn account_binding_survives_default_changes_and_database_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let store = aidesk_storage::ProjectStore::new(dir.path().join("projects.db"));
    let project = store.open(dir.path().to_str().unwrap().into()).unwrap();
    let a = AccountSelection::Managed { account_id: uuid::Uuid::new_v4().to_string() };
    let session = store.create_configured(project.id.clone(), "Chat".into(), Some("codex"), None, None, Some(&a)).unwrap();
    store.bind(&session.id, "native-thread").unwrap();
    assert!(store.set_session_account(&session.id, &AccountSelection::System).is_err());
    drop(store);
    let reopened = aidesk_storage::ProjectStore::new(dir.path().join("projects.db"));
    assert_eq!(reopened.context(&project.id, &session.id).unwrap().account, Some(a));
}

#[test]
fn version_two_migration_preserves_native_identity_and_assigns_system_account() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("projects.db");
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(include_str!("../../crates/aidesk-storage/src/schema.sql")).unwrap();
    db.execute("INSERT INTO projects VALUES('p','Project',?1,1,0,1)", [fs::canonicalize(dir.path()).unwrap().to_str().unwrap()]).unwrap();
    db.execute_batch("INSERT INTO ai_sessions VALUES('s','p','Chat',1,0,'codex','native',NULL,NULL,1)").unwrap();
    drop(db);
    let store = aidesk_storage::ProjectStore::new(path);
    let ctx = store.context("p", "s").unwrap();
    assert_eq!(ctx.resume.as_deref(), Some("native"));
    assert_eq!(ctx.account, Some(AccountSelection::System));
    assert!(store.account_state().unwrap().is_none());
}

#[test]
fn another_user_in_the_same_workspace_is_not_the_same_login_identity() {
    let dir = tempfile::tempdir().unwrap();
    let service = service(dir.path());
    let id = ready(&service);
    let account = service.with_state(|s| Ok(s.accounts.iter().find(|a| a.id == id).unwrap().clone())).unwrap();
    let mut identity =
        Identity { email: "other@example.org".into(), provider_account_id: "provider".into(), workspace_account_id: Some("provider".into()) };
    assert_eq!(require_identity(&account, &identity).unwrap_err().code, "account_identity_mismatch");
    identity.email = "TEST@example.org".into();
    assert!(require_identity(&account, &identity).is_ok());
}
