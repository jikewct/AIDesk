use super::*;
use aidesk_types::{ProviderUsage, UsageLimit, UsageWindow};
use std::path::Path;

impl Pool {
    // 与模型探测复用同一个按调用方隔离的进程，不创建会话、不发送提示词。
    pub async fn usage(&self, kind: Provider, path: &Path, remote: &Peer, account: &provider::AccountRuntime) -> Result<ProviderUsage> {
        match kind {
            Provider::Codex => {
                let io = self.get(path, remote, None, account).await?;
                let identity = io.call("account/read", json!({"refreshToken":false})).await?;
                if identity["account"].is_null() {
                    return Err(error("provider_auth_required"));
                }
                let data = io.call("account/rateLimits/read", Value::Null).await?;
                Ok(codex_usage(&identity["account"], &data))
            }
            Provider::ClaudeCode => Err(error("usage_unsupported")),
        }
    }
}

fn masked_email(email: &str) -> Option<String> {
    let (user, domain) = email.split_once('@')?;
    if domain.is_empty() || !domain.bytes().all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b)) {
        return None;
    }
    Some(format!("{}***@{domain}", user.chars().next()?))
}

fn limit(id: &str, data: &Value) -> UsageLimit {
    let windows = ["primary", "secondary"]
        .into_iter()
        .filter_map(|key| {
            let w = &data[key];
            Some(UsageWindow {
                used_percent: w["usedPercent"].as_u64()?,
                duration_minutes: w["windowDurationMins"].as_u64().filter(|n| *n > 0),
                resets_at: w["resetsAt"].as_u64().filter(|n| *n > 0).and_then(|n| n.checked_mul(1000)),
            })
        })
        .collect();
    UsageLimit { id: id.into(), model: data["normalModelSlug"].as_str().map(str::to_owned), windows }
}

fn codex_usage(account: &Value, data: &Value) -> ProviderUsage {
    let mut limits = Vec::new();
    if let Some(map) = data["rateLimitsByLimitId"].as_object() {
        limits.extend(map.iter().filter(|(_, v)| v.is_object()).map(|(id, v)| limit(id, v)));
    }
    let default = &data["rateLimits"];
    let id = default["limitId"].as_str().unwrap_or("codex");
    if default.is_object() && !limits.iter().any(|l| l.id == id) {
        limits.push(limit(id, default));
    }
    limits.sort_by_key(|l| l.id != "codex");
    ProviderUsage {
        provider: Provider::Codex,
        account: account["email"].as_str().and_then(masked_email),
        plan: account["planType"].as_str().or_else(|| default["planType"].as_str()).map(str::to_owned),
        limits,
        ordinary_usage_allowed: data["ordinaryUsageAllowed"].as_bool(),
    }
}

#[test]
fn usage_keeps_distinct_limits_and_redacts_identity() {
    let u = codex_usage(
        &json!({"email":"tester@example.org","token":"secret"}),
        &json!({
            "rateLimitsByLimitId":{"alpha":{"normalModelSlug":"other","primary":{"usedPercent":12}},"codex":{"secondary":{"usedPercent":100}}},
            "rateLimits":{"primary":{"usedPercent":99}},"accountId":"secret"
        }),
    );
    assert_eq!(u.limits.len(), 2);
    assert_eq!(u.limits[0].windows[0].used_percent, 100);
    assert_eq!(u.limits[1].model.as_deref(), Some("other"));
    assert!(u.ordinary_usage_allowed.is_none());
    let text = json!(u).to_string();
    assert!(!text.contains("tester") && !text.contains("secret"));
    for (info, code) in [("usageLimitExceeded", "usage_limit_exceeded"), ("rateLimitExceeded", "rate_limited")] {
        assert_eq!(provider::map_error(&json!({"codexErrorInfo":info}), false).0, code);
    }
}
