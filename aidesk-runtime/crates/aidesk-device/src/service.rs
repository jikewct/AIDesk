use crate::{
    AuthClient, Device, DeviceIdentity, Error, IdentityError, LocalDeviceInfo, Session,
    SessionStore, StorageError, User,
    client::{now, valid_token, validate_id},
    default_data_dir,
    types::DeviceMetadata,
};
use std::{path::PathBuf, sync::Arc, time::Duration};

#[derive(Debug, thiserror::Error)]
pub enum HostDeviceCodeError {
    #[error("timed out obtaining Host device_code")]
    Timeout,
    #[error("obtain Host device_code")]
    Registration(#[from] Error),
}

/// Login can succeed even if binding needs a manual retry.
pub struct LoginResult {
    pub user: User,
    pub binding: Result<Device, Error>,
}

pub struct DeviceService {
    auth_client: AuthClient,
    session_store: Arc<dyn SessionStore>,
    session: Option<Session>,
    identity: DeviceIdentity,
    key_path: PathBuf,
    local_device: Option<Device>,
}

impl DeviceService {
    /// 从默认数据目录加载或创建设备身份。
    pub async fn initialize_from_default_data_dir(
        auth_client: AuthClient,
        session_store: Arc<dyn SessionStore>,
    ) -> Result<Self, Error> {
        Self::initialize_from_data_dir(auth_client, session_store, default_data_dir()?).await
    }

    /// 在阻塞线程中加载或创建 device.key，不访问账号服务器，也不恢复登录会话。
    pub async fn initialize_from_data_dir(
        auth_client: AuthClient,
        session_store: Arc<dyn SessionStore>,
        data_dir: impl Into<PathBuf>,
    ) -> Result<Self, Error> {
        let key_path =
            std::path::absolute(data_dir.into().join("device.key")).map_err(IdentityError::from)?;
        let path = key_path.clone();
        let identity = tokio::task::spawn_blocking(move || DeviceIdentity::load_or_create(path))
            .await
            .map_err(|_| IdentityError::InitializationFailed)??;
        Ok(Self {
            auth_client,
            session_store,
            session: None,
            identity,
            key_path,
            local_device: None,
        })
    }

    /// Return public identity details for the local node.
    pub fn local_device_info(&self) -> LocalDeviceInfo {
        LocalDeviceInfo {
            endpoint_id: self.identity.endpoint_id(),
            key_path: self.key_path.clone(),
        }
    }

    /// Return the active user without making a request.
    pub fn current_user(&self) -> Option<&User> {
        self.session.as_ref().map(|s| &s.user)
    }

    /// Return the server scope used for credentials.
    pub fn server_origin(&self) -> &str {
        self.auth_client.server_origin()
    }

    /// Return the last confirmed local device, if enrolled.
    pub fn local_device(&self) -> Option<&Device> {
        self.local_device.as_ref()
    }

    fn metadata() -> DeviceMetadata {
        DeviceMetadata {
            name: match std::env::consts::OS {
                "macos" => "Mac",
                "windows" => "Windows PC",
                "linux" => "Linux PC",
                _ => "AIDesk Device",
            }
            .into(),
            platform: std::env::consts::OS.into(),
            runtime_version: env!("CARGO_PKG_VERSION").into(),
        }
    }

    /// Host 启动时必须取得设备码。仅网络错误和 HTTP 5xx 重试一次，两次尝试共用期限。
    pub async fn get_host_device_code(&mut self) -> Result<String, HostDeviceCodeError> {
        let registration = async {
            match self.get_device_code().await {
                Err(Error::Transport(_) | Error::Api { status: 500..=599, .. }) => {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    self.get_device_code().await
                }
                result => result,
            }
        };
        tokio::time::timeout(Duration::from_secs(10), registration)
            .await
            .map_err(|_| HostDeviceCodeError::Timeout)?
            .map_err(HostDeviceCodeError::Registration)
    }

    /// Obtain a stable device code once per process, without signing in.
    pub async fn get_device_code(&mut self) -> Result<String, Error> {
        if let Some(device) = &self.local_device {
            return Ok(device.device_code.clone());
        }
        let mut device = self
            .auth_client
            .enroll_device(&self.identity, &Self::metadata(), None)
            .await?;
        device.is_current = true;
        let code = device.device_code.clone();
        self.local_device = Some(device);
        Ok(code)
    }

    /// 只使用已注册的本机设备码上报。404 后清除缓存，由调度层负责重新注册。
    pub async fn heartbeat(&mut self) -> Result<Device, Error> {
        let device = self.local_device.as_ref().ok_or(Error::DeviceNotRegistered)?;
        let start = std::time::Instant::now();
        // 已登录时读取凭据失败不能发送匿名心跳，否则服务器会误清登录关联。
        let stored = match self.load_stored_session().await {
            Err(error) if self.session.is_some() => return Err(error),
            result => result.ok().flatten(),
        };
        let session = stored
            .filter(|s| valid_token(&s.access_token) && now().is_ok_and(|t| t < s.expires_at));
        let mut result = self.auth_client.report_presence(&device.device_code, &self.identity, session.as_ref()).await;
        match &mut result {
            Ok(reply) => {
                reply.device.is_current = true;
                self.local_device = Some(reply.device.clone());
                if let (Some(stored), Some(seconds)) = (session, reply.session_expires_in) {
                    self.sync_heartbeat_expiry(stored, seconds).await?;
                }
            }
            Err(Error::Api { status: 404, .. }) => self.local_device = None,
            _ => {}
        }
        tracing::debug!(
            success = result.is_ok(),
            duration_ms = start.elapsed().as_millis() as u64,
            "device.heartbeat_request"
        );
        result.map(|reply| reply.device)
    }

    async fn sync_heartbeat_expiry(&mut self, mut stored: Session, seconds: u32) -> Result<(), Error> {
        let expires_at = now()? + u64::from(seconds);
        // 忽略秒级取整和网络延迟，避免每次心跳重写凭据。
        if expires_at <= stored.expires_at.saturating_add(2) {
            return Ok(());
        }
        // 心跳期间可能已退出或更换账号。响应丢失时，下次心跳仍会返回剩余有效期。
        let Some(current) = self.load_stored_session().await? else { return Ok(()) };
        if current.access_token != stored.access_token || current.expires_at != stored.expires_at {
            return Ok(());
        }
        stored.expires_at = expires_at;
        self.save_stored_session(stored).await?;
        if let Some(active) = self.session.as_mut().filter(|s| s.access_token == current.access_token) {
            active.expires_at = expires_at;
        }
        Ok(())
    }

    async fn load_stored_session(&self) -> Result<Option<Session>, Error> {
        let session_store = self.session_store.clone();
        let scope = self.auth_client.server_origin().to_owned();
        tokio::task::spawn_blocking(move || session_store.load(&scope))
            .await
            .map_err(|_| StorageError::Unavailable)?
            .map_err(Into::into)
    }

    async fn save_stored_session(&self, session: Session) -> Result<(), Error> {
        let session_store = self.session_store.clone();
        let scope = self.auth_client.server_origin().to_owned();
        tokio::task::spawn_blocking(move || session_store.save(&scope, &session))
            .await
            .map_err(|_| StorageError::Unavailable)?
            .map_err(Into::into)
    }

    async fn clear_stored_session(&mut self) -> Result<(), Error> {
        self.session = None;
        let session_store = self.session_store.clone();
        let scope = self.auth_client.server_origin().to_owned();
        tokio::task::spawn_blocking(move || session_store.clear(&scope))
            .await
            .map_err(|_| StorageError::Unavailable)?
            .map_err(Into::into)
    }

    async fn checked<T>(&mut self, result: Result<T, Error>) -> Result<T, Error> {
        if result.as_ref().is_err_and(|e| e.is_unauthorized()) {
            self.clear_stored_session().await?;
        }
        result
    }

    fn session(&self) -> Result<Session, Error> {
        self.session.clone().ok_or(Error::NotAuthenticated)
    }

    /// Create an account without signing in.
    pub async fn register(&self, username: &str, password: &str) -> Result<User, Error> {
        self.auth_client.register_account(username, password).await
    }

    /// Explicitly validate stored credentials without binding the device.
    pub async fn restore_session(&mut self) -> Result<Option<&User>, Error> {
        self.validate_session(true).await
    }

    /// Only verify with the server when credentials change.
    pub async fn sync_session(&mut self) -> Result<Option<&User>, Error> {
        self.validate_session(false).await
    }

    async fn validate_session(&mut self, force: bool) -> Result<Option<&User>, Error> {
        let stored = self.load_stored_session().await?;
        let Some(mut session) = stored else {
            self.session = None;
            return Ok(None);
        };
        if !valid_token(&session.access_token) || session.expires_at <= now()? {
            self.clear_stored_session().await?;
            return Ok(None);
        }
        if self
            .session
            .as_ref()
            .is_some_and(|s| s.access_token == session.access_token)
        {
            if !force {
                return Ok(self.current_user());
            }
        } else {
            // 凭据变化时不能沿用旧账号。同一凭据核验超时则保留已知身份。
            self.session = None;
        }
        match self.auth_client.me(&session).await {
            Ok(user) => {
                validate_id(&user.id)?;
                session.user = user;
                self.session = Some(session);
                Ok(self.current_user())
            }
            Err(error) if error.is_unauthorized() => {
                self.clear_stored_session().await?;
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    /// Persist the login, then try to bind this device exactly once.
    pub async fn login(&mut self, username: &str, password: &str) -> Result<LoginResult, Error> {
        if self.sync_session().await?.is_some() {
            return Err(Error::AlreadyAuthenticated);
        }
        let session = self.auth_client.login(username, password).await?;
        validate_id(&session.user.id)?;
        if let Err(error) = self.save_stored_session(session.clone()).await {
            let _ = self.auth_client.logout(&session).await;
            return Err(error);
        }
        let user = session.user.clone();
        self.session = Some(session);
        let binding = self.bind_device().await;
        match binding {
            Err(error) if self.session.is_none() => Err(error),
            binding => Ok(LoginResult { user, binding }),
        }
    }

    /// Revoke the session, keeping device identity and presence intact.
    pub async fn logout(&mut self) -> Result<(), Error> {
        let stored = match self.load_stored_session().await {
            Ok(session) => session,
            Err(Error::Storage(StorageError::InvalidData)) => None,
            Err(error) => return Err(error),
        };
        // 本机退出不等待账号服务器，网络不可用也不能恢复旧凭据。
        self.clear_stored_session().await?;
        if let Some(session) = stored.filter(|s| valid_token(&s.access_token)) {
            let client = self.auth_client.clone();
            tokio::spawn(async move {
                if let Err(error) = client.logout(&session).await
                    && !error.is_unauthorized()
                {
                    tracing::warn!("account.logout_unconfirmed");
                }
            });
        }
        Ok(())
    }

    /// Bind explicitly using the account token and proof of key ownership.
    pub async fn bind_device(&mut self) -> Result<Device, Error> {
        let session = self.session()?;
        let code = self.get_device_code().await?;
        let mut metadata = Self::metadata();
        if let Some(device) = &self.local_device {
            metadata.name.clone_from(&device.name);
        }
        let result = self
            .auth_client
            .enroll_device(&self.identity, &metadata, Some(&session))
            .await;
        let mut device = self.checked(result).await?;
        device.is_current = true;
        if device.device_code != code {
            self.local_device = None;
            return Err(Error::Protocol("bound device code mismatch"));
        }
        if let Some(local) = &mut self.local_device {
            local.name.clone_from(&device.name);
        }
        Ok(device)
    }

    /// Fetch all pages of the current account's devices without caching them.
    pub async fn list_devices(&mut self) -> Result<Vec<Device>, Error> {
        let session = self.session()?;
        let result = self.auth_client.list_devices(&session).await;
        let mut devices = self.checked(result).await?;
        let endpoint = self.identity.endpoint_id();
        for device in &mut devices {
            device.is_current = device.endpoint_id == endpoint;
        }
        Ok(devices)
    }

    /// Look up a device in the signed-in account.
    pub async fn device(&mut self, code: &str) -> Result<Device, Error> {
        let result = self.auth_client.device(&self.session()?, code).await;
        let mut device = self.checked(result).await?;
        device.is_current = device.endpoint_id == self.identity.endpoint_id();
        Ok(device)
    }

    /// Rename an account device.
    pub async fn rename_device(&mut self, code: &str, name: &str) -> Result<Device, Error> {
        let result = self
            .auth_client
            .rename_device(&self.session()?, code, name)
            .await;
        let mut device = self.checked(result).await?;
        device.is_current = device.endpoint_id == self.identity.endpoint_id();
        if let Some(local) = self.local_device.as_mut().filter(|d| d.device_code == code) {
            local.name.clone_from(&device.name);
        }
        Ok(device)
    }

    /// Remove an account binding without changing device identity.
    pub async fn unbind_device(&mut self, code: &str) -> Result<(), Error> {
        let result = self.auth_client.unbind_device(&self.session()?, code).await;
        self.checked(result).await
    }
}
