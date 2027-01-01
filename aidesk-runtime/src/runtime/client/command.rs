use crate::RuntimeClient;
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
    /// Desktop 和 CLI 在解析端点、处理父进程生命周期后共用此入口。
    pub fn prepare_viewer(&self, options: aidesk_rc::ViewerOptions) -> Result<aidesk_rc::Viewer> {
        aidesk_rc::Viewer::before_run(options, &self.identity().key_path, self.create_rc_node_request_callback())
    }

    #[cfg(feature = "desktop")]
    pub fn view(&self, options: aidesk_rc::ViewerOptions, managed: bool) -> Result<()> {
        let viewer = self.prepare_viewer(options)?;
        // 只有托管窗口独占 stdin。父进程退出时通知当前 Viewer，交给正常清理路径回收连接。
        let (stop_tx, stop) = tokio::sync::watch::channel(false);
        if managed {
            std::thread::Builder::new().name("viewer-parent".into()).spawn(move || {
                use std::io::Read;
                let _ = std::io::stdin().read(&mut [0]);
                stop_tx.send_replace(true);
            })?;
        }
        viewer.run(aidesk_rc::ViewerDesktop {
            stop,
            viewer_command: aidesk_rc::desktop_bridge::viewer_command,
            open_terminal: aidesk_rc::desktop_bridge::open_terminal,
        })
    }
}

#[cfg(all(test, feature = "desktop"))]
mod viewer_node_tests;
