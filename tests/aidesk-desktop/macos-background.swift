import AppKit
import Darwin

// 在 Electron 启动前观察系统级激活事件，覆盖 JS 主进程与窗口创建前的时间段。
let bundlePath = URL(fileURLWithPath: CommandLine.arguments[1])
    .resolvingSymlinksInPath().standardizedFileURL.path
var activations = 0
func isTestApplication(_ application: NSRunningApplication?) -> Bool {
    guard let path = application?.bundleURL?
        .resolvingSymlinksInPath().standardizedFileURL.path else { return false }
    return path == bundlePath || path.hasPrefix(bundlePath + "/")
}
func record(_ application: NSRunningApplication?) {
    if isTestApplication(application) {
        activations += 1
    }
}
let workspace = NSWorkspace.shared
let observer = workspace.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { notification in
    record(notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
}
record(workspace.frontmostApplication)
print("ready")
fflush(stdout)

// 只输出测试进程的激活次数，不读取或记录用户当前应用的信息。
DispatchQueue.global().async {
    while let command = readLine() {
        if command.hasPrefix("verify:"), let pid = Int32(command.dropFirst(7)) {
            DispatchQueue.main.async {
                let application = NSRunningApplication(processIdentifier: pid)
                print(isTestApplication(application) ? "verified" : "untracked")
                fflush(stdout)
            }
        } else {
            break
        }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(200)) {
        workspace.notificationCenter.removeObserver(observer)
        print("activations=\(activations)")
        fflush(stdout)
        exit(0)
    }
}
RunLoop.main.run()
