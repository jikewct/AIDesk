use std::path::PathBuf;

#[cfg(feature = "desktop")]
pub use remote_control::embedded::EmbeddedView;
pub use remote_control::embedded::{
    CpCliOpts as CopyOptions, ExecCliOpts as ExecOptions, GuiReq as GuiRequest, ShellKind,
};

pub struct ShotOptions {
    pub out: Option<PathBuf>,
    pub hwnd: u64,
    pub monitor: Option<u8>,
    pub region: Option<String>,
    pub max_width: u32,
    pub vdisplay: bool,
    pub format: Option<String>,
    pub quality: u8,
    pub json: bool,
}

impl crate::RcService {
    /// 直接从持有节点的源 Host 发起上传，复用现有连接池、授权和中继回退。
    pub async fn upload_with_progress(
        &self,
        target: crate::embedded::EndpointId,
        local: PathBuf,
        remote: String,
        options: CopyOptions,
        cancel: impl Future<Output = ()>,
        progress: impl FnMut(Option<(String, u64)>, u64, &'static str),
    ) -> anyhow::Result<Option<(u64, u64)>> {
        self.node.upload_with_progress(target, local, remote, options, cancel, progress).await
    }
}
