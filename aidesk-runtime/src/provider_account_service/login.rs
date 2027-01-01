use super::*;
use std::fs;
impl ProviderAccountService {
    pub fn login_get(&self, id: &str) -> Result<Value> {
        self.with_state(|s| s.logins.iter().find(|l| l.login_id == id).map(|l| json!(l)).ok_or_else(|| error("account_not_found")))
    }
    pub fn login_cancel(&self, id: &str) -> Result<Value> {
        self.login_get(id)?;
        if let Some(r) = self.running.lock().map_err(|_| error("account_unavailable"))?.as_ref() {
            if r.id == id {
                r.cancel.cancel();
            }
        }
        self.login_get(id)
    }
    pub fn login_confirm(&self, id: &str) -> Result<Value> {
        let value = self.login_get(id)?;
        if value["state"] == "completed" {
            return Ok(value);
        }
        if value["state"] != "waiting_confirmation" {
            return Err(error("busy"));
        }
        let mut running = self.running.lock().map_err(|_| error("account_unavailable"))?;
        let r = running.as_mut().filter(|r| r.id == id).ok_or_else(|| error("account_not_found"))?;
        if let Some(tx) = r.confirm.take() {
            tx.send(()).map_err(|_| error("account_unavailable"))?;
        }
        Ok(value)
    }
    pub fn login_start(
        self: &Arc<Self>,
        exe: PathBuf,
        operation_id: String,
        account_id: Option<String>,
        device_code: bool,
        auto_add: bool,
    ) -> Result<Value> {
        if auto_add && (device_code || account_id.is_some()) {
            return Err(error("invalid_params"));
        }
        if uuid::Uuid::parse_str(&operation_id).is_err() {
            return Err(error("invalid_params"));
        }
        let reauthenticate = account_id.is_some();
        let previous = self.with_state(|s| Ok(s.logins.iter().find(|l| l.operation_id == operation_id).cloned()))?;
        if let Some(l) = previous {
            if l.reauthenticate != reauthenticate
                || l.device_code != device_code
                || l.auto_add != auto_add
                || account_id.as_ref().is_some_and(|id| id != &l.account_id)
            {
                return Err(error("conflict"));
            }
            return Ok(json!(l));
        }
        let mut running = self.running.lock().map_err(|_| error("account_unavailable"))?;
        if running.is_some() || self.shutdown.is_cancelled() {
            return Err(error("busy"));
        }
        let account_id = account_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let guard = self.lock(&account_id)?.try_write_owned().map_err(|_| error("busy"))?;
        self.with_state(|s| {
            s.logins.retain(|l| l.expires_at.saturating_add(86_400_000) > now());
            if s.logins.len() >= 256 || s.accounts.iter().filter(|a| a.state != "deleted").count() >= 128 && !reauthenticate {
                return Err(error("busy"));
            }
            if reauthenticate {
                let a = s.accounts.iter().find(|a| a.id == account_id).ok_or_else(|| error("account_not_found"))?;
                if !matches!(a.state.as_str(), "ready" | "signed_out" | "pending") {
                    return Err(error("account_unavailable"));
                }
            }
            Ok(())
        })?;
        self.create_home(&account_id)?;
        let login_id = uuid::Uuid::new_v4().to_string();
        let stage = self.staging(&account_id, &login_id, true)?;
        self.write_config(&stage)?;
        let login = Login {
            login_id: login_id.clone(),
            operation_id,
            account_id: account_id.clone(),
            reauthenticate,
            device_code,
            auto_add,
            state: "starting".into(),
            auth_url: None,
            user_code: None,
            identity: None,
            error_code: None,
            expires_at: now() + 600_000,
        };
        self.with_state(|s| {
            // 再次检查幂等键，避免两个并发重试创建重复账户。
            if s.logins.iter().any(|l| l.operation_id == login.operation_id) {
                return Err(error("conflict"));
            }
            if !reauthenticate {
                s.accounts.push(Account {
                    id: account_id.clone(),
                    provider: "codex".into(),
                    display_name: "Codex".into(),
                    email: None,
                    provider_account_id: None,
                    workspace_account_id: None,
                    auth_generation: 0,
                    state: "pending".into(),
                    created_at: now(),
                    updated_at: now(),
                    last_authenticated_at: None,
                    plan: None,
                    rate_limits: None,
                    usage_read_at: None,
                });
            }
            s.logins.push(login.clone());
            Ok(())
        })?;
        let cancel = self.shutdown.child_token();
        let (confirm_tx, confirm_rx) = tokio::sync::oneshot::channel();
        *running = Some(RunningLogin { id: login_id.clone(), cancel: cancel.clone(), confirm: Some(confirm_tx) });
        let service = self.clone();
        let mut tasks = self.tasks.lock().map_err(|_| error("account_unavailable"))?;
        while tasks.try_join_next().is_some() {}
        let initial = json!(login);
        tasks.spawn(async move {
            let _guard = guard;
            let result = service.run_login(&exe, &login, &stage, cancel, confirm_rx).await;
            let terminal = match &result {
                Ok(()) => "completed",
                Err(e) if e.code == "account_login_cancelled" => "cancelled",
                _ => "failed",
            };
            let _ = service.with_state(|s| {
                let l = s.logins.iter_mut().find(|l| l.login_id == login.login_id).unwrap();
                l.state = terminal.into();
                l.auth_url = None;
                l.user_code = None;
                l.error_code = result.as_ref().err().map(|e| e.code.into());
                Ok(())
            });
            let _ = service.cleanup_staging(&login.account_id, &login.login_id);
            if let Ok(mut running) = service.running.lock() {
                *running = None;
            }
        });
        drop(running);
        Ok(initial)
    }
    async fn run_login(
        &self,
        exe: &Path,
        login: &Login,
        stage: &Path,
        cancel: CancellationToken,
        confirm: tokio::sync::oneshot::Receiver<()>,
    ) -> Result<()> {
        let (tx, mut rx) = tokio::sync::mpsc::channel(32);
        let cli = aidesk_agent::login::login(exe, stage, login.device_code, cancel.clone(), tx);
        tokio::pin!(cli);
        loop {
            tokio::select! {
                result=&mut cli=>{result.map_err(|e|ServiceError::new(e.0,"Codex login failed"))?;break;},
                Some(prompt)=rx.recv()=>{
                    self.with_state(|s| {
                        let l=s.logins.iter_mut().find(|l|l.login_id==login.login_id).unwrap();
                        l.state="waiting_authorization".into();
                        if prompt.auth_url.is_some(){l.auth_url=prompt.auth_url;}
                        if prompt.user_code.is_some(){l.user_code=prompt.user_code;}
                        Ok(())
                    })?;
                },
            }
        }
        self.set_login_state(&login.login_id, "verifying", None)?;
        let temporary = aidesk_agent::Pool::default();
        let runtime = AccountRuntime { home: Some(stage.into()), generation: 0 };
        let verification = tokio::select! {
            _=cancel.cancelled()=>Err(error("account_login_cancelled")),
            result=tokio::time::timeout(std::time::Duration::from_secs(45),temporary.identity(exe,&runtime))=>match result {Ok(value)=>value.map_err(ServiceError::from),Err(_)=>Err(error("account_login_timeout"))},
        };
        temporary.drain().await;
        let response = verification?;
        let email = response["account"]["email"]
            .as_str()
            .filter(|s| s.len() <= 512 && !s.chars().any(char::is_control))
            .ok_or_else(|| error("provider_auth_required"))?;
        let identity = self.read_identity(stage, email)?;
        if login.reauthenticate {
            self.with_state(|s| {
                let a = s.accounts.iter().find(|a| a.id == login.account_id).unwrap();
                if a.provider_account_id.is_some() {
                    require_identity(a, &identity)?;
                }
                Ok(())
            })?;
        }
        // 仅本机新建账户的浏览器登录可在身份验证通过后自动发布。
        if login.auto_add {
            self.set_login_state(&login.login_id, "verifying", Some(identity.clone()))?;
        } else {
            self.set_login_state(&login.login_id, "waiting_confirmation", Some(identity.clone()))?;
            let remaining = login.expires_at.saturating_sub(now());
            tokio::select! {
                _=cancel.cancelled()=>return Err(error("account_login_cancelled")),
                _=tokio::time::sleep(std::time::Duration::from_millis(remaining))=>return Err(error("account_login_timeout")),
                confirmed=confirm=>confirmed.map_err(|_|error("account_login_cancelled"))?,
            }
        }
        if cancel.is_cancelled() {
            return Err(error("account_login_cancelled"));
        }
        let home = self.home(&login.account_id)?;
        self.pool.retire_account(&home).await?;
        if cancel.is_cancelled() {
            return Err(error("account_login_cancelled"));
        }
        let backup = home.join("auth.previous");
        if fs::symlink_metadata(&backup).is_ok() {
            self.check_file(&backup)?;
            fs::remove_file(&backup).map_err(|_| error("account_unavailable"))?;
        }
        let auth = home.join("auth.json");
        if fs::symlink_metadata(&auth).is_ok() {
            self.check_file(&auth)?;
            self.write_private(&backup, &fs::read(&auth).map_err(|_| error("account_unavailable"))?)?;
        }
        // 发布意图先落盘；任何后续错误都保持不可执行，下一次 Host 启动回滚。
        self.with_state(|s| {
            s.accounts.iter_mut().find(|a| a.id == login.account_id).unwrap().state = "publishing".into();
            Ok(())
        })?;
        self.write_private(&auth, &fs::read(stage.join("auth.json")).map_err(|_| error("account_unavailable"))?)?;
        self.with_state(|s| {
            let a = s.accounts.iter_mut().find(|a| a.id == login.account_id).unwrap();
            a.email = Some(identity.email.clone());
            a.provider_account_id = Some(identity.provider_account_id.clone());
            a.workspace_account_id = identity.workspace_account_id.clone();
            if !login.reauthenticate {
                a.display_name = identity.email.clone();
            }
            a.state = "ready".into();
            a.auth_generation += 1;
            a.updated_at = now();
            a.last_authenticated_at = Some(now());
            Ok(())
        })?;
        if backup.exists() {
            fs::remove_file(backup).map_err(|_| error("account_unavailable"))?;
        }
        Ok(())
    }
    fn set_login_state(&self, id: &str, state: &str, identity: Option<Identity>) -> Result<()> {
        self.with_state(|s| {
            let l = s.logins.iter_mut().find(|l| l.login_id == id).unwrap();
            l.state = state.into();
            if identity.is_some() {
                l.identity = identity;
            }
            Ok(())
        })
    }
}
