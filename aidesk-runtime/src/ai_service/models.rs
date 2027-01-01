use super::*;
use aidesk_types::ModelList;
use std::{path::PathBuf, time::Instant};

type CacheKey = (Provider, Peer, PathBuf, provider::AccountRuntime);

// A Host runs under one OS identity. Remote launchers have separate credentials.
#[derive(Default)]
pub(super) struct Cache(Mutex<HashMap<CacheKey, (Instant, ModelList)>>);
impl Cache {
    fn get(&self, kind: Provider, remote: &Peer, path: PathBuf, account: provider::AccountRuntime) -> Result<Option<ModelList>> {
        let mut cache = self.0.lock().map_err(|_| failed())?;
        cache.retain(|_, (time, _)| time.elapsed() < Duration::from_secs(300));
        Ok(cache.get(&(kind, remote.clone(), path, account)).map(|(_, list)| list.clone()))
    }
    pub async fn list(
        &self,
        service: &AIService,
        kind: Provider,
        remote: Peer,
        refresh: bool,
        selection: Option<aidesk_types::AccountSelection>,
    ) -> Result<ModelList> {
        let account = service.acquire_account(kind, &remote, selection)?;
        let path = service.launchers.resolve(kind, service.access(&remote))?;
        if !refresh && let Some(mut list) = self.get(kind, &remote, path.clone(), account.runtime.clone())? {
            list.cached = true;
            return Ok(list);
        }
        let _permit = service.permits.try_acquire().map_err(|_| busy())?;
        let query = service.pool.models(kind, &path, &remote, &account.runtime);
        let (models, source) = tokio::select! {
            _=service.shutdown.cancelled()=>return Err(busy()),
            result=tokio::time::timeout(Duration::from_secs(10),query)=>result.map_err(|_|failed())??,
        };
        let list = ModelList { provider: kind, models, source: source.into(), cached: false };
        self.0.lock().map_err(|_| failed())?.insert((kind, remote, path, account.runtime.clone()), (Instant::now(), list.clone()));
        Ok(list)
    }
}
impl AIService {
    pub(crate) fn merge(
        &self,
        ctx: Option<&SessionContext>,
        kind: Option<Provider>,
        remote: &Peer,
        selection: Option<aidesk_types::AccountSelection>,
        model: Option<Option<String>>,
        effort: Option<Option<String>>,
    ) -> Result<AiConfig> {
        let previous = ctx.and_then(|c| c.model.as_ref());
        let model = model.unwrap_or_else(|| previous.cloned());
        let changed = model.as_ref() != previous;
        let mut reasoning_effort = effort.clone().unwrap_or_else(|| ctx.and_then(|c| c.reasoning_effort.clone()));
        validate_config(model.as_deref(), reasoning_effort.as_deref())?;
        if let Some(e) = &reasoning_effort {
            let list = kind
                .and_then(|k| self.launchers.resolve(k, self.access(remote)).ok().map(|path| (k, path)))
                .map(|(k, path)| {
                    self.acquire_account(k, remote, selection.clone().or_else(|| ctx.and_then(|c| c.account.clone())))
                        .and_then(|a| self.models.get(k, remote, path, a.runtime))
                })
                .transpose()?
                .flatten();
            let known = list.as_ref().and_then(|list| list.models.iter().find(|m| model.as_ref().map_or(m.is_default, |id| &m.id == id)));
            let compatible = known.map(|m| m.reasoning_efforts.contains(e));
            if changed && effort.is_none() && compatible != Some(true) {
                reasoning_effort = None;
            } else if compatible == Some(false) && list.as_ref().is_some_and(|l| l.source == "provider") {
                return Err(invalid());
            }
        }
        Ok(AiConfig { model, reasoning_effort })
    }
}
