use super::*;
use std::{fs, io::Write};
impl ProviderAccountService {
    pub(super) fn directory(&self, path: &Path, create: bool) -> Result<()> {
        if create {
            aidesk_device::prepare_private_directory(path).map_err(|_| error("account_unavailable"))?;
        }
        let m = fs::symlink_metadata(path).map_err(|_| error("account_unavailable"))?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes() & 0x400 != 0 {
                return Err(error("account_unavailable"));
            }
        }
        if !m.is_dir() || m.is_symlink() {
            return Err(error("account_unavailable"));
        }
        Ok(())
    }
    pub(super) fn base(&self, create: bool) -> Result<PathBuf> {
        // 数据目录可经系统别名访问；从可信父目录规范化后逐层拒绝链接。
        let parent = fs::canonicalize(self.root.parent().ok_or_else(|| error("account_unavailable"))?).map_err(|_| error("account_unavailable"))?;
        let root = parent.join("provider-accounts");
        self.directory(&root, create)?;
        let codex = root.join("codex");
        self.directory(&codex, create)?;
        Ok(codex)
    }
    pub(super) fn account_dir(&self, id: &str, create: bool) -> Result<PathBuf> {
        if uuid::Uuid::parse_str(id).is_err() {
            return Err(error("invalid_params"));
        }
        let dir = self.base(create)?.join(id);
        self.directory(&dir, create)?;
        let marker = dir.join(".aidesk-managed-account");
        if create && !marker.exists() {
            self.write_private(&marker, &serde_json::to_vec(&json!({"version":1,"provider":"codex","account_id":id})).unwrap())?;
        }
        self.check_file(&marker)?;
        let value: Value =
            serde_json::from_slice(&fs::read(&marker).map_err(|_| error("account_unavailable"))?).map_err(|_| error("account_unavailable"))?;
        if value != json!({"version":1,"provider":"codex","account_id":id}) {
            return Err(error("account_unavailable"));
        }
        Ok(dir)
    }
    pub(super) fn home(&self, id: &str) -> Result<PathBuf> {
        let home = self.account_dir(id, false)?.join("home");
        self.directory(&home, false)?;
        Ok(home)
    }
    pub(super) fn staging(&self, id: &str, login: &str, create: bool) -> Result<PathBuf> {
        if uuid::Uuid::parse_str(login).is_err() {
            return Err(error("invalid_params"));
        }
        let root = self.account_dir(id, false)?.join("login-staging");
        self.directory(&root, create)?;
        let path = root.join(login);
        self.directory(&path, create)?;
        Ok(path)
    }
    pub(super) fn check_file(&self, path: &Path) -> Result<()> {
        let m = fs::symlink_metadata(path).map_err(|_| error("account_unavailable"))?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes() & 0x400 != 0 {
                return Err(error("account_unavailable"));
            }
        }
        if !m.is_file() || m.is_symlink() || m.len() > 4 * 1024 * 1024 {
            return Err(error("account_unavailable"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if m.permissions().mode() & 0o077 != 0 {
                return Err(error("account_unavailable"));
            }
        }
        Ok(())
    }
    pub(super) fn write_private(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        if fs::symlink_metadata(path).is_ok() {
            self.check_file(path)?;
        }
        let mut temp = aidesk_device::private_temp_file(path.parent().unwrap()).map_err(|_| error("account_unavailable"))?;
        temp.write_all(bytes).map_err(|_| error("account_unavailable"))?;
        temp.as_file().sync_all().map_err(|_| error("account_unavailable"))?;
        temp.persist(path).map_err(|_| error("account_unavailable"))?;
        Ok(())
    }
    pub(super) fn create_home(&self, id: &str) -> Result<PathBuf> {
        let home = self.account_dir(id, true)?.join("home");
        self.directory(&home, true)?;
        self.write_config(&home)?;
        Ok(home)
    }
    pub(super) fn write_config(&self, home: &Path) -> Result<()> {
        self.write_private(
            &home.join("config.toml"),
            b"cli_auth_credentials_store = \"file\"\nmodel_provider = \"openai\"\nforced_login_method = \"chatgpt\"\n",
        )
    }
    pub(super) fn read_identity(&self, home: &Path, email: &str) -> Result<Identity> {
        self.check_file(&home.join("auth.json"))?;
        let auth: Value = serde_json::from_slice(&fs::read(home.join("auth.json")).map_err(|_| error("account_unavailable"))?)
            .map_err(|_| error("provider_auth_required"))?;
        let id = auth["tokens"]["account_id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
            .ok_or_else(|| error("provider_auth_required"))?;
        if email.is_empty() || auth["tokens"]["access_token"].as_str().is_none_or(str::is_empty) {
            return Err(error("provider_auth_required"));
        }
        Ok(Identity { email: email.into(), provider_account_id: id.into(), workspace_account_id: Some(id.into()) })
    }
    pub(super) fn remove_credentials(&self, home: &Path) -> Result<()> {
        for leaf in ["auth.json", "auth.previous"] {
            let path = home.join(leaf);
            match fs::symlink_metadata(&path) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(error("account_unavailable")),
                Ok(_) => {
                    self.check_file(&path)?;
                    fs::remove_file(path).map_err(|_| error("account_unavailable"))?;
                }
            }
        }
        Ok(())
    }
    pub(super) fn cleanup_staging(&self, id: &str, login: &str) -> Result<()> {
        let home = self.staging(id, login, false)?;
        // 暂存目录仅含 CLI 登录及探测状态，逐层拒绝链接后再递归清理。
        pub(super) fn validate(path: &Path) -> std::io::Result<()> {
            let m = fs::symlink_metadata(path)?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if m.file_attributes() & 0x400 != 0 {
                    return Err(std::io::ErrorKind::PermissionDenied.into());
                }
            }
            if m.is_symlink() {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
            if m.is_dir() {
                for item in fs::read_dir(path)? {
                    validate(&item?.path())?;
                }
            }
            Ok(())
        }
        validate(&home).map_err(|_| error("account_unavailable"))?;
        fs::remove_dir_all(home).map_err(|_| error("account_unavailable"))
    }
    pub(super) fn cleanup_account_staging(&self, id: &str) -> Result<()> {
        let root = self.account_dir(id, false)?.join("login-staging");
        match fs::symlink_metadata(&root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(error("account_unavailable")),
            Ok(_) => self.directory(&root, false)?,
        }
        for entry in fs::read_dir(&root).map_err(|_| error("account_unavailable"))? {
            let entry = entry.map_err(|_| error("account_unavailable"))?;
            let name = entry.file_name().into_string().map_err(|_| error("account_unavailable"))?;
            self.cleanup_staging(id, &name)?;
        }
        Ok(())
    }
    pub(super) fn recover(&self, state: &mut State) -> Result<()> {
        for account in &mut state.accounts {
            match account.state.as_str() {
                "publishing" => {
                    // 保留旧代次，回滚未决发布；新建账户回到未登录。
                    let home = self.home(&account.id)?;
                    let backup = home.join("auth.previous");
                    if fs::symlink_metadata(&backup).is_ok() {
                        self.check_file(&backup)?;
                        self.write_private(&home.join("auth.json"), &fs::read(&backup).map_err(|_| error("account_unavailable"))?)?;
                        fs::remove_file(backup).map_err(|_| error("account_unavailable"))?;
                        account.state = "ready".into();
                    } else {
                        self.remove_credentials(&home)?;
                        account.state = "signed_out".into();
                    }
                }
                "deleting" | "logging_out" => {
                    self.cleanup_account_staging(&account.id)?;
                    self.remove_credentials(&self.home(&account.id)?)?;
                    account.state = if account.state == "deleting" { "deleted" } else { "signed_out" }.into();
                    account.auth_generation += 1;
                }
                _ => {}
            }
        }
        for login in &mut state.logins {
            if !matches!(login.state.as_str(), "completed" | "failed" | "cancelled" | "interrupted") {
                login.state = "interrupted".into();
                login.error_code = Some("account_login_interrupted".into());
            }
            login.auth_url = None;
            login.user_code = None;
            // 上次进程已经退出；不打开浏览器，也不把遗留暂存凭据作为正式身份。
            if let Ok(path) = self.staging(&login.account_id, &login.login_id, false) {
                if path.exists() {
                    self.cleanup_staging(&login.account_id, &login.login_id)?;
                }
            }
        }
        if let AccountSelection::Managed { account_id } = &state.default_account {
            if !state.accounts.iter().any(|a| &a.id == account_id && a.state != "deleted") {
                state.default_account = AccountSelection::System;
            }
        }
        Ok(())
    }
}
