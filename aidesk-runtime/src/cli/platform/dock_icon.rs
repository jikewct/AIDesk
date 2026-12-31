use objc2::{AnyThread, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSImage};
use objc2_foundation::NSData;

const APP_ICON: &[u8] = include_bytes!("../../../../aidesk-desktop/assets/AIDesk.icns");

/// Viewer、分屏窗口和大厅由独立的 Runtime 进程启动，无法继承 Electron 的 Dock 图标。
/// 交给主队列，在原生窗口事件循环启动后设置，不提前初始化 AppKit 或改变激活策略。
pub(super) fn schedule_install() {
    dispatch2::DispatchQueue::main().exec_async(|| {
        let Some(mtm) = MainThreadMarker::new() else { return };
        let Some(icon) = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(APP_ICON)) else {
            tracing::warn!("无法加载 AIDesk Dock 图标");
            return;
        };
        let app = NSApplication::sharedApplication(mtm);
        // SAFETY: 在主线程传入已解码的非空 NSImage。
        unsafe { app.setApplicationIconImage(Some(&icon)) };
    });
}
