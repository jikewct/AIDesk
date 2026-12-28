use crate::remote_service::{DeviceLookup, DeviceResolver};
use crate::{RemoteService, RuntimeClient};
impl DeviceResolver for RuntimeClient {
    fn lookup<'a>(&'a self, code: &'a str) -> DeviceLookup<'a> {
        Box::pin(self.device(code))
    }
}
impl RuntimeClient {
    pub fn remote(&self) -> RemoteService<'_> {
        RemoteService {
            resolver: self,
            key: &self.identity().key_path,
            request: self.create_rc_node_request_callback(),
        }
    }
}
