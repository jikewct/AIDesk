use crate::RcService;
use anyhow::{Result, ensure};
use std::{future::Future, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    time::timeout,
};
pub trait AiIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AiIo for T {}
pub type AiStream = Box<dyn AiIo>;
// Legacy payloads are JSON. A leading NUL selects the framed AI protocol.
const STREAM: u8 = 0;

const REQUEST: usize = 64 * 1024;
const RESPONSE: usize = 4 * 1024 * 1024;
const WAIT: Duration = Duration::from_secs(20);

impl RcService {
    pub fn is_account_peer(&self, peer: &str) -> bool {
        peer.parse().is_ok_and(|id| self.node.is_account_peer(&id))
    }

    pub async fn open_ai_stream(&self, target: &str) -> Result<AiStream> {
        self.open_remote_ai_stream(target).await
    }

    /// 向目标节点发起应用连接，用首字节标识后续为 AI 双向流。
    pub async fn open_remote_ai_stream(&self, target: &str) -> Result<AiStream> {
        timeout(WAIT, async {
            let conn = self.node.dial_application(target.parse()?).await?;
            let (mut send, recv) = conn.open_bi().await?;
            send.write_all(&[STREAM]).await?;
            Ok(Box::new(tokio::io::join(recv, send)) as AiStream)
        })
        .await?
    }
    pub fn serve_projects<F, Fut>(&self, handler: F) -> Result<()>
    where
        F: Fn(String, Vec<u8>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<u8>> + Send + 'static,
    {
        self.register_project_and_ai_handlers(handler, |_, _| async {})
    }

    pub fn serve_projects_with_ai<F, Fut, S, SF>(&self, handler: F, stream: S) -> Result<()>
    where
        S: Fn(String, AiStream) -> SF + Send + Sync + 'static,
        SF: Future<Output = ()> + Send + 'static,
        F: Fn(String, Vec<u8>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<u8>> + Send + 'static,
    {
        self.register_project_and_ai_handlers(handler, stream)
    }

    /// 注册到节点已有的 QUIC 端点。accept_loop 协商到 aidesk/project/1 后调用此回调。
    pub fn register_project_and_ai_handlers<F, Fut, S, SF>(
        &self,
        project_request_handler: F,
        ai_stream_handler: S,
    ) -> Result<()>
    where
        S: Fn(String, AiStream) -> SF + Send + Sync + 'static,
        SF: Future<Output = ()> + Send + 'static,
        F: Fn(String, Vec<u8>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<u8>> + Send + 'static,
    {
        let project_request_handler = Arc::new(project_request_handler);
        let ai_stream_handler = Arc::new(ai_stream_handler);
        self.node.set_application_handler(Arc::new(move |conn| {
            tokio::spawn(handle_application_quic_connection(
                conn,
                project_request_handler.clone(),
                ai_stream_handler.clone(),
            ));
        }))
    }

    pub async fn request_project(&self, target: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        self.send_remote_project_request(target, bytes).await
    }

    /// 一条项目连接只发送一次请求，结束发送后读取目标端的应答。
    pub async fn send_remote_project_request(&self, target: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        ensure!(bytes.len() <= REQUEST, "project request too large");
        timeout(Duration::from_secs(35), async {
            let conn = self.node.dial_application(target.parse()?).await?;
            let (mut send, mut recv) = conn.open_bi().await?;
            send.write_all(bytes).await?;
            send.finish()?;
            Ok(recv.read_to_end(RESPONSE).await?)
        })
        .await?
    }
}

/// 每条连接只接收一个双向流。对端身份来自 QUIC 握手，业务授权由 Host 回调完成。
async fn handle_application_quic_connection<F, Fut, S, SF>(
    conn: iroh::endpoint::Connection,
    project_request_handler: Arc<F>,
    ai_stream_handler: Arc<S>,
) where
    S: Fn(String, AiStream) -> SF + Send + Sync + 'static,
    SF: Future<Output = ()> + Send + 'static,
    F: Fn(String, Vec<u8>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Vec<u8>> + Send + 'static,
{
    let peer = conn.remote_id().to_string();
    let Ok(Ok((mut send, mut recv))) = timeout(WAIT, conn.accept_bi()).await else {
        return;
    };
    let mut prefix = [0u8; 1];
    let Ok(Ok(_)) = timeout(WAIT, recv.read_exact(&mut prefix)).await else {
        return;
    };
    // 首字节为零时消费标记，把后续帧交给 Host 注册的 handle_remote_ai_stream。
    if prefix[0] == STREAM {
        ai_stream_handler(peer, Box::new(tokio::io::join(recv, send))).await;
        return;
    }
    let Ok(Ok(mut bytes)) = timeout(WAIT, recv.read_to_end(REQUEST - 1)).await else {
        return;
    };
    // 项目请求的首字节属于 JSON，补回后交给 handle_remote_project_request，只写回一次响应。
    bytes.insert(0, prefix[0]);
    let response = project_request_handler(peer, bytes).await;
    if response.len() > RESPONSE {
        return;
    }
    let _ = timeout(WAIT, async {
        send.write_all(&response).await?;
        send.finish()?;
        let _ = send.stopped().await;
        Ok::<_, anyhow::Error>(())
    })
    .await;
}
