//! Runtime 注入账户解析，不让业务服务互相依赖。
use crate::{ServiceError, ai_service::Accounts, provider_account_service::ProviderAccountService};
use aidesk_agent::provider::AccountLease;
use aidesk_types::AccountSelection;
impl Accounts for ProviderAccountService {
    fn acquire(&self, account: Option<AccountSelection>) -> Result<AccountLease, ServiceError> {
        self.acquire(account)
    }
}
