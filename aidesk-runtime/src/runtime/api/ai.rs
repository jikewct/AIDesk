//! 将 AI 协议请求映射到项目资源和智能体操作。
use super::{ApiError, RuntimeApi, history::*};
use crate::ai_service::{self, Operation as Op, Peer};
use aidesk_types::Provider;
use serde_json::{Value as V, json};
use std::sync::Arc;
use tokio::sync::watch;
pub(super) type Result<T> = std::result::Result<T, ApiError>;
pub(crate) const METHODS: &[&str] = &[
    "ai.provider.list",
    "ai.provider.get",
    "ai.model.list",
    "ai.model.get",
    "ai.session.create",
    "ai.session.get",
    "ai.session.list",
    "ai.session.update",
    "ai.session.remove",
    "ai.session.history",
    "ai.session.item.get",
    "ai.session.send",
    "ai.session.cancel",
    "ai.session.subscribe",
    "ai.session.unsubscribe",
];
pub(super) fn invalid() -> ApiError {
    ai_service::error("invalid_params")
}
pub(super) fn missing() -> ApiError {
    ApiError::new("not_found", "AI resource not found")
}
pub(super) fn string(v: &V) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(invalid)
}
fn opt(p: &V, k: &str) -> Result<Option<String>> {
    p.get(k).map(|v| string(v).map(str::to_owned)).transpose()
}
pub(super) fn num(p: &V, k: &str, default: u64, min: u64, max: u64) -> Result<u64> {
    p.get(k).map_or(Ok(default), |v| {
        v.as_u64()
            .filter(|x| (min..=max).contains(x))
            .ok_or_else(invalid)
    })
}
pub(super) fn flag(p: &V, k: &str) -> Result<bool> {
    p.get(k)
        .map_or(Ok(false), |x| x.as_bool().ok_or_else(invalid))
}
fn fields(v: &V, allowed: &str) -> Result<()> {
    if v.as_object()
        .is_some_and(|o| o.keys().all(|k| allowed.split_whitespace().any(|a| a == k)))
    {
        Ok(())
    } else {
        Err(invalid())
    }
}
fn config(p: &V, k: &str) -> Result<Option<Option<String>>> {
    p.get(k)
        .map(|v| {
            if v.is_null() {
                Ok(None)
            } else {
                Ok(Some(string(v)?.to_owned()))
            }
        })
        .transpose()
}
fn provider(v: &V) -> Result<Provider> {
    serde_json::from_value(v.clone()).map_err(|_| invalid())
}
fn unsupported() -> ApiError {
    ApiError::new("unsupported_method", "Unsupported AI method")
}
type Feed = (V, Option<watch::Receiver<()>>);
impl RuntimeApi {
    /// 逐次检查方法、调用方和资源权限，再分别处理提供方、模型和会话请求。
    pub(crate) async fn handle_ai_request(
        self: &Arc<Self>,
        m: String,
        p: V,
        peer: Peer,
        previous: Option<String>,
    ) -> Result<Feed> {
        if !METHODS.contains(&m.as_str()) {
            return Err(unsupported());
        }
        use crate::permission_service::{Permission, PermissionRequest, Resource, Subject};
        let action = match m.as_str() {
            "ai.session.create" => Permission::SessionCreate,
            "ai.session.update" => Permission::SessionUpdate,
            "ai.session.remove" => Permission::SessionDelete,
            "ai.session.get" | "ai.session.list" => Permission::SessionRead,
            "ai.session.send" => Permission::AiExecute,
            "ai.session.cancel" => Permission::AiCancel,
            _ => Permission::AiHistory,
        };
        let resource = p["session_id"]
            .as_str()
            .map(Resource::Session)
            .or_else(|| p["project_id"].as_str().map(Resource::Project))
            .unwrap_or(Resource::Global);
        self.permission_service.require(
            PermissionRequest::new(&Subject::from_peer(peer.as_deref()), action).resource(resource),
        )?;
        if m.starts_with("ai.provider.") {
            let get = m.ends_with("get");
            fields(&p, if get { "provider refresh" } else { "refresh" })?;
            flag(&p, "refresh")?;
            let mut list = json!(self.ai_service.providers(&peer).await);
            for x in list.as_array_mut().ok_or_else(invalid)? {
                x["id"] = x["provider"].clone();
                x["name"] = json!(if x["id"] == "codex" {
                    "Codex"
                } else {
                    "Claude Code"
                });
                x["available"] = x["installed"].clone();
            }
            return Ok((
                if get {
                    let kind = string(&p["provider"])?;
                    list.as_array()
                        .unwrap()
                        .iter()
                        .find(|x| x["id"] == kind)
                        .cloned()
                        .ok_or_else(missing)?
                } else {
                    json!({"providers":list})
                },
                None,
            ));
        }
        if m.starts_with("ai.model.") {
            let get = m.ends_with("get");
            fields(
                &p,
                if get {
                    "provider model refresh"
                } else {
                    "provider refresh"
                },
            )?;
            let mut list = json!(
                self.ai_service
                    .models(provider(&p["provider"])?, peer, flag(&p, "refresh")?)
                    .await?
            );
            let mut default = V::Null;
            for model in list["models"].as_array_mut().ok_or_else(invalid)? {
                if model["is_default"] == true {
                    default = model["id"].clone()
                }
                let efforts = &model["reasoning_efforts"];
                let supported = efforts.as_array().is_some_and(|a| !a.is_empty());
                model["settings"] = if supported {
                    json!({"reasoning_effort":{"type":"enum","values":efforts,"default":model["default_reasoning_effort"]}})
                } else {
                    json!({})
                };
                model["capabilities"] = json!({"reasoning":supported});
            }
            list["default_model"] = default;
            if get {
                let id = string(&p["model"])?;
                let model = list["models"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|x| x["id"] == id)
                    .ok_or_else(missing)?;
                return Ok((
                    json!({"provider":p["provider"],"model":model,"source":list["source"],"cached":list["cached"]}),
                    None,
                ));
            }
            return Ok((list, None));
        }
        let api = self.clone();
        let span = tracing::Span::current();
        tokio::task::spawn_blocking(move || {
            span.in_scope(|| api.handle_ai_session_request(&m, &p, peer, previous))
        })
        .await
        .map_err(|_| ai_service::error("provider_error"))?
    }
    fn summary(&self, s: &str, status: V) -> Result<V> {
        let (row, kind, created) = self.project_service.lookup(s)?;
        Ok(Self::session_json(row, kind, created, status))
    }
    fn session_json(
        row: aidesk_storage::AiSession,
        kind: Option<String>,
        created: Option<u64>,
        status: V,
    ) -> V {
        json!({
        "session_id":row.id,"project_id":row.project_id,"provider":kind,"title":row.title,
        "created_at":created,"updated_at":row.updated_at*1000,
        "config":{"model":row.model,"reasoning_effort":row.reasoning_effort},
        "last_seq":status["last_seq"],"state":status["state"],"last_turn_id":status["last_turn_id"],
        "active_turn_id":status["active_turn_id"],"error_code":status["error_code"]
        })
    }
    fn list_ai(&self, p: &V, peer: &Peer) -> Result<V> {
        fields(p, "project_id state keyword limit before watch")?;
        let project = opt(p, "project_id")?;
        let keyword = opt(p, "keyword")?;
        let state = opt(p, "state")?;
        let limit = num(p, "limit", 30, 1, 100)? as usize;
        let before = opt(p, "before")?;
        if flag(p, "watch")? && before.is_some() {
            return Err(invalid());
        }
        let prefix = format!(
            "l.{}.",
            hash((
                &self.device_manager.identity().endpoint_id,
                peer,
                &project,
                &keyword,
                &state
            ))
        );
        if state.as_deref().is_some_and(|s| {
            !matches!(
                s,
                "idle"
                    | "running"
                    | "starting"
                    | "cancelling"
                    | "completed"
                    | "failed"
                    | "cancelled"
                    | "interrupted"
                    | "waiting_approval"
                    | "waiting_input"
            )
        }) {
            return Err(invalid());
        }
        let boundary = before
            .as_ref()
            .map(|v| -> Result<_> {
                let (time, id) = v
                    .strip_prefix(&prefix)
                    .and_then(|v| v.split_once('.'))
                    .ok_or_else(bad_cursor)?;
                if id.is_empty() {
                    return Err(bad_cursor());
                }
                Ok((
                    time.parse::<u64>()
                        .ok()
                        .filter(|n| *n <= i64::MAX as u64)
                        .ok_or_else(bad_cursor)?,
                    id,
                ))
            })
            .transpose()?;
        let mut sessions = vec![];
        for summary in self.project_service.summaries(
            project.as_deref(),
            keyword.as_deref(),
            state.as_deref(),
            boundary,
            limit as u64 + 1,
        )? {
            let last = summary.last;
            let state = last["state"].as_str().unwrap_or("idle");
            let status = json!({"last_seq":summary.seq,"state":state,"last_turn_id":last["turn_id"],"error_code":last["error_code"],"active_turn_id":matches!(state,"starting"|"running"|"cancelling").then_some(&last["turn_id"])});
            sessions.push(Self::session_json(
                summary.session,
                summary.provider,
                summary.created,
                status,
            ))
        }
        let more = sessions.len() > limit;
        sessions.truncate(limit);
        let cursor = more.then(|| {
            let last = &sessions[limit - 1];
            let time = last["updated_at"].as_u64().unwrap() / 1000;
            format!("{prefix}{time}.{}", last["session_id"].as_str().unwrap())
        });
        Ok(json!({"sessions":sessions,"page":{"has_before":more,"before_cursor":cursor}}))
    }
    /// 列表和创建按项目处理，已有会话先核对所属项目，再执行配置、轮次或历史操作。
    fn handle_ai_session_request(
        self: &Arc<Self>,
        m: &str,
        p: &V,
        peer: Peer,
        previous: Option<String>,
    ) -> Result<Feed> {
        let action = m.strip_prefix("ai.session.").ok_or_else(unsupported)?;
        if action == "list" {
            return Ok((self.list_ai(p, &peer)?, None));
        }
        if action == "create" {
            fields(p, "project_id title provider config")?;
            let kind = provider(p.get("provider").unwrap_or(&json!("codex")))?;
            let c = &p["config"];
            if p.get("config").is_some() {
                fields(c, "model reasoning_effort")?
            }
            let config = self.ai_service.merge(
                None,
                Some(kind),
                &peer,
                opt(c, "model")?.map(Some),
                opt(c, "reasoning_effort")?.map(Some),
            )?;
            let row = self.project_service.create_configured(
                string(&p["project_id"])?.into(),
                opt(p, "title")?,
                kind.name(),
                config,
            )?;
            tracing::info!(session_id = %crate::log_id(&row.id), provider = kind.name(), "session.created");
            return Ok((
                self.summary(&row.id, json!({"last_seq":0,"state":"idle"}))?,
                None,
            ));
        }
        let extra = match action {
            "get" | "remove" => "",
            "update" => "patch",
            "send" => "input turn_id options provider",
            "cancel" => "turn_id",
            "history" => {
                "limit before after around_turn around_item turn_id turn_no items_before items_after item_limit"
            }
            "item.get" => "item_id offset limit include_detail revision",
            "subscribe" => "initial_turns resume_cursor force_reset",
            _ => return Err(unsupported()),
        };
        fields(p, &format!("project_id session_id {extra}"))?;
        let s = string(&p["session_id"])?;
        let project = self.project_service.lookup(s)?.0.project_id;
        if p.get("project_id").is_some_and(|x| x != &project) {
            return Err(missing());
        }
        let project_id = project.clone();
        let session_id = s.to_owned();
        match action {
            "remove" => {
                self.project_service.remove_session(project_id, session_id)?;
                return Ok((json!({"removed":true}), None));
            }
            "update" => {
                let patch = &p["patch"];
                fields(patch, "title config")?;
                let title = opt(patch, "title")?;
                let c = &patch["config"];
                if patch.get("config").is_some() {
                    fields(c, "model reasoning_effort")?;
                    if c == &json!({}) {
                        return Err(invalid());
                    }
                } else if title.is_none() {
                    return Err(invalid());
                }
                self.ai_service.handle(
                    &Op::Configure {
                        project_id,
                        session_id,
                        title,
                        model: config(c, "model")?,
                        reasoning_effort: config(c, "reasoning_effort")?,
                    },
                    peer.clone(),
                    false,
                )?;
            }
            "send" | "cancel" => {
                let turn_id = string(&p["turn_id"])?.parse().map_err(|_| invalid())?;
                let op = if action == "cancel" {
                    Op::Cancel {
                        project_id,
                        session_id,
                        turn_id,
                    }
                } else {
                    fields(&p["input"], "text")?;
                    let c = &p["options"];
                    if p.get("options").is_some() {
                        fields(c, "model reasoning_effort")?
                    }
                    Op::Send {
                        project_id,
                        session_id,
                        turn_id,
                        text: string(&p["input"]["text"])?.into(),
                        provider: p.get("provider").map(provider).transpose()?,
                        model: opt(c, "model")?,
                        reasoning_effort: opt(c, "reasoning_effort")?,
                    }
                };
                let (result, _) = self.ai_service.handle(&op, peer, false)?;
                let mut turn = self
                    .project_service
                    .history()
                    .read(s, |v| v.turn(v.number(&turn_id.to_string())?))?;
                turn["provider"] = result["provider"].clone();
                turn["state"] = result["state"].clone();
                return Ok((turn, None));
            }
            _ => {}
        }
        let scope = hash((&self.device_manager.identity().endpoint_id, &peer, s));
        for _ in 0..32 {
            let (status, rx) = self.ai_service.handle(
                &Op::Status {
                    project_id: project.clone(),
                    session_id: s.into(),
                },
                peer.clone(),
                true,
            )?;
            let session = self.summary(s, status)?;
            if matches!(action, "get" | "update") {
                return Ok((session, None));
            }
            let answer = self.project_service.history().read(s, |v| {
                if v.seq != session["last_seq"] {
                    return Ok(None);
                }
                Ok(Some(self.window(
                    action,
                    p,
                    v,
                    &scope,
                    &session,
                    previous.as_deref(),
                )))
            })?;
            if let Some(result) = answer {
                return Ok((result?, rx));
            }
        }
        Err(ai_service::error("busy"))
    }
    fn window(
        &self,
        action: &str,
        p: &V,
        v: &aidesk_storage::history::View,
        scope: &str,
        session: &V,
        previous: Option<&str>,
    ) -> Result<V> {
        if action == "item.get" {
            return detail(v, p);
        }
        let domain = format!("s.{scope}.");
        let cursor = format!(
            "{domain}{}.{}.{}",
            v.generation,
            v.seq,
            hash(session.to_string())
        );
        self.cursors.remember(&cursor, session);
        if action == "history" {
            return history(v, p, scope, &cursor);
        }
        let limit = num(p, "initial_turns", 10, 1, 50)?;
        let force = flag(p, "force_reset")?;
        let resume = opt(p, "resume_cursor")?;
        if force && resume.is_some() {
            return Err(invalid());
        }
        let mut reason = if force {
            Some("client_requested")
        } else {
            None
        };
        if let Some(old) = previous.or(resume.as_deref()) {
            let mut parts = old.strip_prefix(&domain).ok_or_else(bad_cursor)?.split('.');
            let generation = parts.next().ok_or_else(bad_cursor)?;
            let seq = parts
                .next()
                .and_then(|s| s.parse::<u64>().ok())
                .ok_or_else(bad_cursor)?;
            if (generation != "empty" && uuid::Uuid::parse_str(generation).is_err())
                || parts
                    .next()
                    .is_none_or(|x| x.len() != 16 || u64::from_str_radix(x, 16).is_err())
                || parts.next().is_some()
            {
                return Err(bad_cursor());
            }
            if previous.is_some() && old == cursor {
                return Ok(V::Null);
            }
            let saved = self.cursors.get(old);
            let entries = if seq < v.seq { v.changes(seq)? } else { vec![] };
            if generation != v.generation {
                reason = Some("generation_changed")
            } else if seq > v.seq {
                reason = Some("cursor_ahead")
            } else if v.seq - seq != entries.len() as u64 {
                reason = Some("replay_unavailable")
            } else if saved.is_none() {
                reason = Some("cursor_expired")
            } else if previous.is_none() {
                return Ok(
                    json!({"mode":"resume","cursor":old,"session":saved,"current_requests":[]}),
                );
            } else {
                let mut changes = vec![];
                for mut entry in entries {
                    changes.append(entry["changes"].as_array_mut().ok_or_else(invalid)?)
                }
                changes.push(json!({"op":"session.updated","fields":session}));
                let data = json!({"changes":changes});
                if data.to_string().len() < 3_900_000 {
                    return Ok(
                        json!({"kind":"batch","from_cursor":old,"cursor":cursor,"data":data}),
                    );
                }
                reason = Some("cursor_expired")
            }
        }
        let mut snapshot = history(
            v,
            &json!({"session_id":p["session_id"],"limit":limit}),
            scope,
            &cursor,
        )?;
        snapshot["session"] = session.clone();
        snapshot["current_requests"] = json!([]);
        if previous.is_some() {
            return Ok(
                json!({"kind":"reset","cursor":cursor,"data":{"reason":reason,"snapshot":snapshot}}),
            );
        }
        let mut result = json!({"mode":"snapshot","snapshot":snapshot,"cursor":cursor});
        if let Some(r) = reason {
            result["mode"] = json!("reset");
            result["reason"] = json!(r)
        }
        Ok(result)
    }
}
