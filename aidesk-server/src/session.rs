use crate::error::ApiError;
use anyhow::{Result, ensure};
use sqlx::{MySql, Transaction};

#[derive(Clone, Copy, clap::Args)]
pub struct SessionPolicy {
    #[arg(long, env = "AIDESK_SESSION_TTL_SECONDS", default_value_t = 2_592_000)]
    pub session_ttl_seconds: u32,
    #[arg(long, env = "AIDESK_ADMIN_SESSION_TTL_SECONDS", default_value_t = 604_800)]
    pub admin_session_ttl_seconds: u32,
    #[arg(long, env = "AIDESK_SESSION_RENEW_INTERVAL_SECONDS", default_value_t = 86_400)]
    pub session_renew_interval_seconds: u32,
}

impl SessionPolicy {
    pub(crate) fn validate(self) -> Result<()> {
        for ttl in [self.session_ttl_seconds, self.admin_session_ttl_seconds] {
            ensure!((60..=2_592_000).contains(&ttl), "session lifetime must be 60-2592000 seconds");
        }
        ensure!(self.session_renew_interval_seconds > 0, "session renewal interval must be positive");
        Ok(())
    }

    // 设备已在同一事务中锁定并验签。网页会话单独校验管理员角色。
    pub(crate) async fn renew(self, tx: &mut Transaction<'_, MySql>, hash: &[u8], device_id: Option<u64>) -> Result<Option<u32>, ApiError> {
        let ttl = if device_id.is_some() { self.session_ttl_seconds } else { self.admin_session_ttl_seconds };
        // 兼容已配置短有效期的部署，至少预留一半时间重试。
        let interval = self.session_renew_interval_seconds.min(ttl / 2);
        let remaining: Option<i64> = sqlx::query_scalar(
            "SELECT TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(6), s.expires_at)
             FROM sessions s JOIN users u ON u.id=s.user_id
             WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(6)
             AND u.status='active' AND ((? IS NULL AND u.role='admin') OR EXISTS
               (SELECT 1 FROM user_devices b WHERE b.device_id=? AND b.user_id=s.user_id))
             FOR UPDATE",
        )
        .bind(hash)
        .bind(device_id)
        .bind(device_id)
        .fetch_optional(&mut **tx)
        .await?;
        let Some(remaining) = remaining else { return Ok(None) };
        if remaining > i64::from(ttl - interval) * 1_000_000 {
            return Ok(Some((remaining / 1_000_000) as u32));
        }
        let updated = sqlx::query(
            "UPDATE sessions SET expires_at=TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(6))
             WHERE token_hash=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(6)",
        )
        .bind(ttl)
        .bind(hash)
        .execute(&mut **tx)
        .await?;
        Ok((updated.rows_affected() == 1).then_some(ttl))
    }
}
