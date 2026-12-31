fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    // 远程桌面、连接确认和解锁窗口都从当前可执行文件读取编号为 1 的图标。
    const APP_ICON: &str = "../aidesk-desktop/assets/AIDesk.ico";
    println!("cargo:rerun-if-changed={APP_ICON}");
    let mut resources = winresource::WindowsResource::new();
    resources.set_icon_with_id(APP_ICON, "1");
    resources.compile_for("aidesk-runtime").expect("编译 AIDesk Windows 图标资源失败");
}
