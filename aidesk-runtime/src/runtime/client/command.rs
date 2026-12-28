use crate::RuntimeClient;
#[cfg(feature = "desktop")]
use aidesk_rc::EmbeddedView;
use aidesk_rc::{CopyOptions, ExecOptions, GuiRequest, ShotOptions};
use anyhow::Result;

impl RuntimeClient {
    /// 在 Tokio 运行时外执行命令，由 rc 管理运行时和标准输入输出，并返回远端退出码。
    pub fn exec(&self, endpoint_id: &str, command: &str, options: ExecOptions) -> Result<i32> {
        let endpoint_id = endpoint_id.parse::<aidesk_rc::embedded::EndpointId>()?;
        aidesk_rc::embedded::exec(
            &self.identity().key_path,
            self.create_rc_node_request_callback(),
            &endpoint_id.to_string(),
            command,
            options,
        )
    }

    /// 从终端主线程进入交互会话，调用前须退出 Tokio 运行时。
    pub fn shell(&self, endpoint_id: &str) -> Result<i32> {
        let endpoint_id = endpoint_id.parse::<aidesk_rc::embedded::EndpointId>()?;
        aidesk_rc::embedded::shell(
            &self.identity().key_path,
            self.create_rc_node_request_callback(),
            &endpoint_id.to_string(),
        )
    }

    /// 传入已区分本地和远端的源、目标路径，由 rc 处理文件传输及过滤规则。
    pub fn copy(&self, from: &str, to: &str, options: CopyOptions) -> Result<()> {
        aidesk_rc::embedded::copy(
            &self.identity().key_path,
            self.create_rc_node_request_callback(),
            from,
            to,
            options,
        )
    }

    /// 校验端点，将窗口过滤条件和等待时间传给 rc，按调用方选择的格式输出。
    pub fn windows(
        &self,
        endpoint_id: &str,
        filter: Option<&str>,
        wait: f64,
        json: bool,
    ) -> Result<()> {
        let endpoint_id = endpoint_id.parse::<aidesk_rc::embedded::EndpointId>()?;
        aidesk_rc::embedded::windows(
            &self.identity().key_path,
            self.create_rc_node_request_callback(),
            &endpoint_id.to_string(),
            filter,
            wait,
            json,
        )
    }

    /// 将采集范围、编码参数和输出路径交给 rc 截图客户端。
    pub fn shot(&self, endpoint_id: &str, options: ShotOptions) -> Result<()> {
        let endpoint_id = endpoint_id.parse::<aidesk_rc::embedded::EndpointId>()?;
        aidesk_rc::embedded::shot(
            &self.identity().key_path,
            self.create_rc_node_request_callback(),
            &endpoint_id.to_string(),
            options.out,
            options.hwnd,
            options.monitor,
            options.region.as_deref(),
            options.max_width,
            options.vdisplay,
            options.format.as_deref(),
            options.quality,
            options.json,
        )
    }

    /// 把结构化界面操作交给 rc 的 GUI 通道，节点回调用来查询连接信息。
    pub fn ui(&self, endpoint_id: &str, action: GuiRequest, json: bool) -> Result<()> {
        let endpoint_id = endpoint_id.parse::<aidesk_rc::embedded::EndpointId>()?;
        aidesk_rc::embedded::ui(
            &self.identity().key_path,
            self.create_rc_node_request_callback(),
            &endpoint_id.to_string(),
            action,
            json,
        )
    }

    #[cfg(feature = "desktop")]
    /// 启动 Viewer 前核对本机密钥路径，避免窗口连接到其他身份的节点。
    pub fn view(&self, command: EmbeddedView) -> Result<()> {
        anyhow::ensure!(
            command.key()? == self.identity().key_path,
            "viewer key does not match the local node identity"
        );
        command.run(self.create_rc_node_request_callback())
    }
}
