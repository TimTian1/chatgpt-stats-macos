import SwiftUI
import ServiceManagement

private typealias SetupState<Value> = SwiftUI.State<Value>

struct BridgeSetupView: View {
    var onReveal: () -> Void
    var onChrome: () -> Void
    var onRepair: () -> String

    @SetupState private var loginEnabled = SMAppService.mainApp.status == .enabled
    @SetupState private var message = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            HStack(alignment: .center, spacing: 16) {
                Image(systemName: "link.circle.fill")
                    .font(.system(size: 41, weight: .medium))
                    .foregroundStyle(.blue.gradient)
                VStack(alignment: .leading, spacing: 5) {
                    Text("浏览器连接").font(.title2.weight(.semibold))
                    Text("Chrome 同步历史，Mac 在本机汇总统计。")
                        .foregroundStyle(.secondary)
                }
            }
            VStack(alignment: .leading, spacing: 16) {
                step("1", title: "加载配套扩展", detail: "在 Chrome 打开开发者模式，点「加载已解压的扩展程序」。",
                     action: "Chrome 扩展设置", onAction: onChrome)
                Divider()
                step("2", title: "选择扩展文件夹", detail: "选择 Finder 中的 Chrome Companion 文件夹。",
                     action: "在 Finder 中显示", onAction: onReveal)
                Divider()
                step("3", title: "保持 ChatGPT 网页登录", detail: "使用和桌面客户端相同的账号与工作区。首次安装后刷新网页一次。")
            }
            .padding(17)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
            HStack(alignment: .top, spacing: 10) {
                Toggle("登录 macOS 时打开菜单栏", isOn: Binding(
                    get: { loginEnabled }, set: { enabled in updateLogin(enabled) }
                ))
                Spacer()
                Button("重新连接") { message = onRepair() }
            }
            if !message.isEmpty {
                Text(message).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(26)
        .frame(width: 540)
    }

    private func step(_ number: String, title: String, detail: String,
                      action: String? = nil, onAction: (() -> Void)? = nil) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Text(number).font(.subheadline.weight(.semibold).monospacedDigit())
                .foregroundStyle(.blue)
                .frame(width: 26, height: 26)
                .background(.blue.opacity(0.10), in: Circle())
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.callout.weight(.semibold))
                Text(detail).font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 10)
            if let action, let onAction {
                Button(action, action: onAction).controlSize(.small)
            }
        }
    }

    private func updateLogin(_ enabled: Bool) {
        do {
            if enabled && SMAppService.mainApp.status != .enabled {
                try SMAppService.mainApp.register()
                loginEnabled = SMAppService.mainApp.status == .enabled
                message = loginEnabled ? "登录项已开启。" : "请在系统设置中批准登录项。"
            } else if !enabled && SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
                loginEnabled = false
                message = "已关闭登录项。"
            }
        } catch {
            message = "macOS 无法更新登录项。可在「系统设置 → 通用 → 登录项」中检查。"
        }
    }
}
